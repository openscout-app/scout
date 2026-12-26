import { isolateStdioProcessGroup, ownedStdioProcessCleanup } from "../local/owned-stdio-process.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants as osConstants } from "node:os";
import type { Subprocess } from "bun";

const SIGNAL_NAME_BY_NUMBER = new Map<number, NodeJS.Signals>(
  Object.entries(osConstants.signals).map(([name, num]) => [num, name as NodeJS.Signals]),
);

function normalizeBunSignal(signal: NodeJS.Signals | number | null): NodeJS.Signals | null {
  if (signal === null) return null;
  if (typeof signal === "string") return signal;
  return SIGNAL_NAME_BY_NUMBER.get(signal) ?? null;
}

type RuntimeKind = "bun" | "node";

type ProcessEnv = Record<string, string | undefined>;

export interface HarnessProcess {
  readonly runtime: RuntimeKind;
  readonly pid: number | undefined;
  readonly killed: boolean;
  readonly stdin: {
    readonly writable: boolean;
    write(chunk: string): void;
  };
  kill(signal?: number | NodeJS.Signals): void;
  stopOwnedGroup?: () => Promise<void>;
  onError(handler: (error: Error) => void): void;
  onExit(handler: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  readStdoutLines(onLine: (line: string) => void, onEnd?: () => void): void;
  readStderrLines(onLine: (line: string) => void, onEnd?: () => void): void;
  drainStdout(): void;
  drainStderr(): void;
  waitForExit(timeoutMs: number): Promise<boolean>;
}

export interface HarnessSpawnOptions {
  ownedGroup?: boolean;
  cwd?: string;
  env?: ProcessEnv;
  stdin?: "pipe" | "ignore";
  stdout?: "pipe" | "ignore";
  stderr?: "pipe" | "ignore";
}

export async function spawnHarnessProcess(
  command: string,
  args: readonly string[],
  options: HarnessSpawnOptions,
): Promise<HarnessProcess> {
  if (!options.ownedGroup && typeof Bun !== "undefined") {
    return wrapBunProcess(Bun.spawn([command, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdin: options.stdin ?? "pipe",
      stdout: options.stdout ?? "pipe",
      stderr: options.stderr ?? "pipe",
    }));
  }

  const { spawn } = await import("node:child_process");
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    detached: options.ownedGroup && isolateStdioProcessGroup,
    stdio: [
      options.stdin ?? "pipe",
      options.stdout ?? "pipe",
      options.stderr ?? "pipe",
    ],
  }) as ChildProcessWithoutNullStreams;
  const wrapped = wrapNodeProcess(child);
  if (options.ownedGroup) wrapped.stopOwnedGroup = ownedStdioProcessCleanup(child);
  return wrapped;
}

function wrapBunProcess(child: Subprocess<"pipe", "pipe", "pipe">): HarnessProcess {
  return {
    runtime: "bun",
    get pid() {
      return child.pid;
    },
    get killed() {
      return child.killed;
    },
    stdin: {
      get writable() {
        return child.exitCode === null && child.stdin !== null && typeof child.stdin !== "number";
      },
      write(chunk: string) {
        if (child.stdin === null || typeof child.stdin === "number") return;
        child.stdin.write(chunk);
        child.stdin.flush();
      },
    },
    kill(signal?: number | NodeJS.Signals) {
      child.kill(signal);
    },
    onError() {
      // Bun.spawn throws synchronously for launch failures; subprocesses expose
      // exit state through `exited` rather than an EventEmitter error event.
    },
    onExit(handler) {
      child.exited.then(
        (code) => handler(code, normalizeBunSignal(child.signalCode)),
        () => handler(child.exitCode, normalizeBunSignal(child.signalCode)),
      );
    },
    readStdoutLines(onLine, onEnd) {
      readWebStreamLines(child.stdout, onLine, onEnd);
    },
    readStderrLines(onLine, onEnd) {
      readWebStreamLines(child.stderr, onLine, onEnd);
    },
    drainStdout() {
      drainWebStream(child.stdout);
    },
    drainStderr() {
      drainWebStream(child.stderr);
    },
    async waitForExit(timeoutMs) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return true;
      }
      return await exitedWithin(child.exited.then(() => true, () => true), timeoutMs);
    },
  };
}

function wrapNodeProcess(child: ChildProcessWithoutNullStreams): HarnessProcess {
  const errorHandlers = new Set<(error: Error) => void>();
  const dispatchError = (error: Error) => {
    for (const handler of [...errorHandlers]) {
      handler(error);
    }
  };
  child.on("error", dispatchError);
  child.stdin?.on("error", dispatchError);

  return {
    runtime: "node",
    get pid() {
      return child.pid;
    },
    get killed() {
      return child.killed;
    },
    stdin: {
      get writable() {
        return Boolean(child.stdin && child.stdin.writable && !child.stdin.destroyed);
      },
      write(chunk: string) {
        if (!child.stdin) {
          throw new Error("Child process stdin is not piped");
        }
        child.stdin.write(chunk);
      },
    },
    kill(signal?: number | NodeJS.Signals) {
      child.kill(signal);
    },
    onError(handler) {
      errorHandlers.add(handler);
    },
    onExit(handler) {
      if (child.exitCode !== null || child.signalCode !== null) {
        queueMicrotask(() => handler(child.exitCode, child.signalCode));
        return;
      }
      child.once("exit", handler);
    },
    readStdoutLines(onLine, onEnd) {
      readNodeStreamLines(child.stdout, onLine, onEnd);
    },
    readStderrLines(onLine, onEnd) {
      readNodeStreamLines(child.stderr, onLine, onEnd);
    },
    drainStdout() {
      child.stdout.resume();
    },
    drainStderr() {
      child.stderr.resume();
    },
    async waitForExit(timeoutMs) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return true;
      }
      let onExit: (() => void) | undefined;
      try {
        return await exitedWithin(new Promise<boolean>((resolve) => {
          onExit = () => resolve(true);
          child.once("exit", onExit);
        }), timeoutMs);
      } finally {
        // A timed-out wait leaves no exit listener behind on a long-lived child.
        if (onExit) child.off("exit", onExit);
      }
    },
  };
}

/**
 * Whether `exited` settles within `timeoutMs`. The timer is cleared as soon as
 * the race settles, so a process that exits promptly holds no timer for the
 * rest of the delay.
 */
export async function exitedWithin(exited: Promise<boolean>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited,
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readNodeStreamLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  onEnd?: () => void,
): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer = consumeLines(buffer + chunk, onLine);
  });
  stream.once("end", () => {
    flushLine(buffer, onLine);
    onEnd?.();
  });
}

function readWebStreamLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
  onEnd?: () => void,
): void {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer = consumeLines(buffer + decoder.decode(value, { stream: true }), onLine);
      }
      buffer += decoder.decode();
    } catch {
      // Treat stream closure as process shutdown; callers handle exit state.
    } finally {
      flushLine(buffer, onLine);
      onEnd?.();
    }
  })();
}

function drainWebStream(stream: ReadableStream<Uint8Array>): void {
  const reader = stream.getReader();
  void (async () => {
    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      // Ignore stream closure while draining process output.
    }
  })();
}

function consumeLines(buffer: string, onLine: (line: string) => void): string {
  const lines = buffer.split("\n");
  const remainder = lines.pop() ?? "";
  for (const line of lines) {
    onLine(line);
  }
  return remainder;
}

function flushLine(line: string, onLine: (line: string) => void): void {
  if (line.length > 0) {
    onLine(line);
  }
}
