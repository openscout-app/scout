import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { scoutExtensionRoots } from "./scout-extensions.js";
import {
  DEFAULT_SANDBOX_LIMITS,
  DEFAULT_SANDBOX_RETURN_BYTES,
  sliceError,
  timeoutError,
  type SandboxFailureReason,
  type SandboxFunction,
  type SandboxHostMessage,
  type SandboxLimits,
  type SandboxRun,
  type SandboxWorkerMessage,
} from "./task-callback-sandbox-engine.js";

export {
  DEFAULT_SANDBOX_LIMITS,
  DEFAULT_SANDBOX_RETURN_BYTES,
  type SandboxFailureReason,
  type SandboxFunction,
  type SandboxLimits,
  type SandboxRun,
};

export function resolveDefaultSandboxWorkerUrl(env: NodeJS.ProcessEnv = process.env): URL {
  const explicit = env.OPENSCOUT_CALLBACK_SANDBOX_WORKER?.trim();
  if (explicit && existsSync(explicit)) return pathToFileURL(explicit);
  for (const extRoot of scoutExtensionRoots(env)) {
    const extWorker = join(extRoot, "callback-sandbox", "task-callback-sandbox-worker-entry.js");
    if (existsSync(extWorker)) return pathToFileURL(extWorker);
  }
  const candidates = import.meta.url.endsWith(".ts")
    ? ["./task-callback-sandbox-worker-entry.ts", "./task-callback-sandbox-worker-entry.js"]
    : [
        "./task-callback-sandbox-worker-entry.js",
        "./runtime/task-callback-sandbox-worker-entry.js",
        "../runtime/task-callback-sandbox-worker-entry.js",
      ];
  for (const relativePath of candidates) {
    const candidate = new URL(relativePath, import.meta.url);
    try {
      if (existsSync(fileURLToPath(candidate))) return candidate;
    } catch {
      // Ignore non-file URLs and continue to fallback.
    }
  }
  return new URL(candidates[0]!, import.meta.url);
}

/** Time past the budget the worker gets to report its own timeout before it is ended. */
const REPORT_GRACE_MS = 250;

/**
 * Evaluates `code` as an ES module and calls its default export with `data`
 * plus a `scout` object of the given functions. The guest runs in QuickJS on a
 * worker thread of its own; the `scout` functions run here. Resolves when the
 * function's return value settles, the code throws, or a limit runs out. A
 * guest that overruns is ended with `terminate()`, so no callback can hold the
 * runtime's thread or outlive its budget.
 */
export function runSandboxedFunction(input: {
  code: string;
  data: Record<string, unknown>;
  scout: Record<string, SandboxFunction>;
  limits?: Partial<SandboxLimits>;
  /** When true, return the JSON-serialized default export return value (capped by maxReturnBytes). */
  captureReturnValue?: boolean;
  /** Maximum UTF-8 byte length of the serialized return value when captureReturnValue is true. */
  maxReturnBytes?: number;
  /** Tests point this at a fixture; the runtime uses the sibling entry. */
  workerUrl?: URL;
}): Promise<SandboxRun> {
  const limits = { ...DEFAULT_SANDBOX_LIMITS, ...input.limits };
  // The bundled runtime ships the entry as a sibling .js file
  // (packages/cli/scripts/runtime-entrypoints.mjs) or under dist/runtime/.
  const url = input.workerUrl ?? resolveDefaultSandboxWorkerUrl();
  const logs: string[] = [];

  return new Promise<SandboxRun>((resolve) => {
    let finished = false;
    let worker: Worker;
    try {
      worker = new Worker(url);
    } catch (error) {
      resolve({ ok: false, error: `the callback sandbox did not start: ${error instanceof Error ? error.message : String(error)}`, logs });
      return;
    }
    const finish = (run: SandboxRun) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => {});
      resolve(run);
    };
    const fail = (error: string, failureReason?: SandboxFailureReason) =>
      finish({ ok: false, error, ...(failureReason ? { failureReason } : {}), logs: [...logs] });
    const timer = setTimeout(() => fail(timeoutError(limits), "timeout"), limits.timeoutMs + REPORT_GRACE_MS);
    // Throws when the message cannot be cloned to the worker.
    const send = (message: SandboxHostMessage) => {
      if (!finished) worker.postMessage(message);
    };
    const settle = (id: number, name: string, result: { ok: true; value: unknown } | { ok: false; error: string }) => {
      try {
        send({ type: "settled", id, ...result });
      } catch {
        // A host result the worker cannot be sent fails that call only.
        send({ type: "settled", id, ok: false, error: `scout.${name} returned a value the callback cannot receive` });
      }
    };

    worker.on("message", (message: SandboxWorkerMessage) => {
      if (finished) return;
      switch (message.type) {
        case "log":
          if (logs.length < limits.logLines) logs.push(message.line);
          return;
        case "halted":
          fail(message.reason === "slice" ? sliceError(limits) : timeoutError(limits), message.reason);
          return;
        case "done":
          finish(message.run);
          return;
        case "call": {
          const fn = Object.hasOwn(input.scout, message.name) ? input.scout[message.name] : undefined;
          if (!fn) {
            settle(message.id, message.name, { ok: false, error: `scout.${message.name} is not a function` });
            return;
          }
          Promise.resolve()
            .then(() => fn(...message.args))
            .then(
              (value) => settle(message.id, message.name, { ok: true, value }),
              (error: unknown) => settle(message.id, message.name, { ok: false, error: error instanceof Error ? error.message : String(error) }),
            )
            .catch(() => {});
          return;
        }
      }
    });
    worker.on("error", (error) => fail(`the callback sandbox failed: ${error instanceof Error ? error.message : String(error)}`, "sandbox_error"));
    worker.on("exit", () => fail("the callback sandbox exited before the run finished", "sandbox_error"));
    try {
      send({
        type: "run",
        code: input.code,
        data: input.data,
        functions: Object.keys(input.scout),
        limits,
        ...(input.captureReturnValue ? { captureReturnValue: true } : {}),
        ...(input.maxReturnBytes !== undefined ? { maxReturnBytes: input.maxReturnBytes } : {}),
      });
    } catch (error) {
      fail(`the callback sandbox could not be sent its input: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}
