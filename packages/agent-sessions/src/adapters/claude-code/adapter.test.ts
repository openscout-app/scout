import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  OBSERVED_HARNESS_TOPOLOGY_META_KEY,
  type AgentSessionStreamEvent,
} from "../../protocol/primitives.ts";
import { createAdapter } from "./adapter.ts";
import { spawnHarnessProcess } from "../../runtime/process.ts";

const tempPaths = new Set<string>();
const originalHome = process.env.HOME;
const originalPath = process.env.PATH;

afterEach(() => {
  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }

  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }

  for (const path of tempPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  tempPaths.clear();
});

function writeFakeClaudeExecutable(baseDirectory: string, body: string): string {
  const executablePath = join(baseDirectory, "claude");
  writeFileSync(executablePath, body, "utf8");
  chmodSync(executablePath, 0o755);
  return executablePath;
}

function createEventCollector() {
  const events: AgentSessionStreamEvent[] = [];
  const listeners = new Set<() => void>();

  return {
    events,
    push(event: AgentSessionStreamEvent) {
      events.push(event);
      for (const listener of listeners) {
        listener();
      }
    },
    async waitFor(predicate: (events: AgentSessionStreamEvent[]) => boolean, timeoutMs = 5_000): Promise<void> {
      if (predicate(events)) {
        return;
      }

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`Timed out waiting for events after ${timeoutMs}ms.`));
        }, timeoutMs);

        const check = () => {
          if (!predicate(events)) {
            return;
          }
          clearTimeout(timeout);
          listeners.delete(check);
          resolve();
        };

        listeners.add(check);
      });
    },
  };
}

describe("ClaudeCodeAdapter", () => {
  test("infers the owning project cwd for a resume id", async () => {
    const resumeId = crypto.randomUUID();
    const projectRoot = join(tmpdir(), `openscoutclaude${crypto.randomUUID().replace(/-/g, "")}`);
    const slug = `-${projectRoot.replace(/^\//u, "").replace(/\//g, "-")}`;
    const sessionDir = join(homedir(), ".claude", "projects", slug);
    const sessionPath = join(sessionDir, `${resumeId}.jsonl`);

    tempPaths.add(projectRoot);
    tempPaths.add(sessionDir);

    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(sessionPath, "", "utf8");

    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Test",
      cwd: "/Users/guest/dev/openscout",
      options: {
        resume: resumeId,
      },
    });
    expect(adapter.session.cwd).toBe(projectRoot);
    expect(adapter.session.providerMeta).toEqual(
      expect.objectContaining({
        resumeSessionPath: sessionPath,
        resumeProjectCwd: projectRoot,
      }),
    );
  });

  test("emits text deltas from stream_event output", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-stream-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";

console.log(JSON.stringify({
  type: "system",
  subtype: "init",
  session_id: "claude-session-test",
  cwd: process.cwd(),
  model: "claude-test",
}));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;

  console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start" } }));
  console.log(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  }));
  console.log(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello " } },
  }));
  console.log(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } },
  }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
  break;
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;

    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Stream Test",
      cwd: tempRoot,
      env: {
        PATH: process.env.PATH,
      },
    });

    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "say hi" });

    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    const textStart = collector.events.find(
      (event) => event.event === "block:start" && event.block.type === "text",
    );
    const deltas = collector.events
      .filter((event) => event.event === "block:delta")
      .map((event) => event.text)
      .join("");
    const turnEnd = collector.events.find((event) => event.event === "turn:end");

    expect(textStart).toBeDefined();
    expect(deltas).toBe("hello world");
    expect(turnEnd).toEqual(expect.objectContaining({ event: "turn:end", status: "completed" }));

    await adapter.shutdown();
  });

  test("starts Claude with the stored token", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-token-"));
    tempPaths.add(tempRoot);
    const seen = join(tempRoot, "seen-token");
    writeFakeClaudeExecutable(tempRoot, `#!/bin/sh
printf %s "$CLAUDE_CODE_OAUTH_TOKEN" > "${seen}.tmp" && mv "${seen}.tmp" "${seen}"
cat > /dev/null
`);
    const secret = join(tempRoot, "secret");
    writeFileSync(secret, "#!/bin/sh\necho fake-adapter-token\n");
    chmodSync(secret, 0o755);

    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      cwd: tempRoot,
      env: {
        PATH: `${tempRoot}:${originalPath ?? ""}`,
        OPENSCOUT_SECRET_BIN: secret,
        CLAUDE_CODE_OAUTH_TOKEN: "",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
        ANTHROPIC_BASE_URL: "",
        ANTHROPIC_UNIX_SOCKET: "",
        CLAUDE_CONFIG_DIR: "",
      },
    });
    await adapter.start();
    while (!existsSync(seen)) await Bun.sleep(5);
    expect(readFileSync(seen, "utf8")).toBe("fake-adapter-token");
    await adapter.shutdown();
  });

  test("answers modern nested AskUserQuestion tool calls", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-question-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = rl[Symbol.asyncIterator]();
await lines.next();
console.log(JSON.stringify({
  type: "assistant",
  message: {
    role: "assistant",
    content: [{
      type: "tool_use",
      id: "question-tool-1",
      name: "AskUserQuestion",
      input: {
        questions: [{
          header: "Proceed",
          question: "Continue?",
          options: [{ label: "Yes", description: "Continue the task." }],
          multiSelect: false,
        }],
      },
    }],
  },
}));
const answerLine = await lines.next();
const answer = JSON.parse(answerLine.value);
const answerContent = answer?.message?.content?.[0];
if (
  answer.type !== "user"
  || answer.message?.role !== "user"
  || answerContent?.type !== "tool_result"
  || answerContent.tool_use_id !== "question-tool-1"
) {
  process.exit(9);
}
console.log(JSON.stringify({
  type: "user",
  message: {
    role: "user",
    content: [{
      type: "tool_result",
      tool_use_id: answerContent.tool_use_id,
      content: answerContent.content,
      is_error: false,
    }],
  },
}));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false }));
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;

    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Question Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "ask me" });
    await collector.waitFor((events) => events.some(
      (event) => event.event === "block:start" && event.block.type === "question",
    ));
    const questionStart = collector.events.find(
      (event) => event.event === "block:start" && event.block.type === "question",
    );
    if (!questionStart || questionStart.event !== "block:start") {
      throw new Error("Expected question block.");
    }

    adapter.answerQuestion({ sessionId: adapter.session.id, blockId: questionStart.block.id, answer: ["Yes"] });
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    expect(collector.events).toContainEqual(expect.objectContaining({
      event: "block:question:answer",
      blockId: questionStart.block.id,
      answer: ["Yes"],
    }));
    expect(collector.events).toContainEqual(expect.objectContaining({
      event: "block:end",
      blockId: questionStart.block.id,
      status: "completed",
    }));

    await adapter.shutdown();
  });

  test("does not invent completion when the transport closes without a result", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-eof-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  console.log(JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
  }));
  rl.close();
  process.exit(0);
  break;
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude EOF Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "start" });
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    expect(collector.events).toContainEqual(expect.objectContaining({
      event: "turn:end",
      status: "stopped",
    }));
    expect(collector.events).not.toContainEqual(expect.objectContaining({
      event: "turn:end",
      status: "completed",
    }));

    await adapter.shutdown();
  });

  test.each(["pipe", "after send"])("stops a turn over the control protocol and keeps the session for the next prompt (duplicate %s)", async (duplicate) => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-interrupt-"));
    tempPaths.add(tempRoot);

    // Exits on SIGINT, as headless Claude Code does, so a signal would close the session.
    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
process.on("SIGINT", () => process.exit(130));
const out = (record) => console.log(JSON.stringify(record));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let prompts = 0;
let interrupts = 0;
for await (const line of rl) {
  if (!line.trim()) continue;
  const record = JSON.parse(line);
  if (record.type === "control_request") {
    if (record.request?.subtype !== "interrupt" || typeof record.request_id !== "string") {
      out({ type: "control_response", response: { subtype: "error", request_id: record.request_id, error: "bad subtype" } });
      continue;
    }
    interrupts += 1;
    out({ type: "control_response", response: { subtype: "success", request_id: record.request_id } });
    out({ type: "result", subtype: "error_during_execution", is_error: true });
    if (${duplicate === "pipe"}) out({ type: "result", subtype: "error_during_execution", is_error: true });
    continue;
  }
  prompts += 1;
  out({ type: "stream_event", event: { type: "message_start" } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: prompts === 1 ? "partial" : "still here:" + interrupts } } });
  if (prompts === 1) {
    out({ type: "tool_use", tool_use_id: "bash-1", tool_name: "Bash", input: { command: "sleep 10" } });
    out({ type: "tool_use", tool_use_id: "ask-1", tool_name: "AskUserQuestion", input: { questions: [{ question: "Proceed?" }] } });
  } else if (prompts === 2) {
    out({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    out({ type: "result", subtype: "success", is_error: false });
  } else {
    out({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "real turn failure" });
  }
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Interrupt Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "long one" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:start" && event.block.type === "question"));
    // Repeated interrupt calls while one is in flight send only a single control_request.
    adapter.interrupt();
    adapter.interrupt();
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    const firstEnd = collector.events.findIndex((event) => event.event === "turn:end");
    expect(collector.events[firstEnd]).toEqual(expect.objectContaining({ status: "stopped" }));
    // Streaming text, tool action, and question blocks all close before turn:end.
    const textBlock = collector.events.find((event) => event.event === "block:start" && event.block.type === "text");
    const actionBlock = collector.events.find((event) => event.event === "block:start" && event.block.type === "action");
    const questionBlock = collector.events.find((event) => event.event === "block:start" && event.block.type === "question");
    for (const blockEvent of [textBlock, actionBlock, questionBlock]) {
      const blockEnd = collector.events.findIndex((event) => event.event === "block:end"
        && blockEvent?.event === "block:start" && event.blockId === blockEvent.block.id);
      expect(blockEnd).toBeGreaterThanOrEqual(0);
      expect(blockEnd).toBeLessThan(firstEnd);
    }

    // Turn 2 completes cleanly and confirms only one control_request reached the child.
    adapter.send({ sessionId: adapter.session.id, text: "are you there" });
    if (duplicate === "after send") {
      // A turn:end waiter can resume between stdout chunks. Force that order
      // without depending on how the OS splits the pipe.
      const stream = adapter as unknown as { handleStdoutLine(line: string): void };
      stream.handleStdoutLine(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true }));
    }
    await collector.waitFor((events) => events.filter((event) => event.event === "turn:end").length >= 2);
    const secondDelta = collector.events.find((event) => event.event === "block:delta" && event.text.includes("still here:"));
    expect(secondDelta).toEqual(expect.objectContaining({ text: "still here:1" }));

    // Turn 3's genuine error_during_execution is never swallowed.
    adapter.send({ sessionId: adapter.session.id, text: "fail genuinely" });
    await collector.waitFor((events) => events.filter((event) => event.event === "turn:end").length >= 3);
    const ends = collector.events.filter((event) => event.event === "turn:end");
    expect(ends.map((event) => event.event === "turn:end" && event.status)).toEqual(["stopped", "completed", "failed"]);

    await adapter.shutdown();
  });

  test("does not report stopped when Claude rejects an interrupt", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-interrupt-reject-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const out = (record) => console.log(JSON.stringify(record));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const record = JSON.parse(line);
  if (record.type === "control_request") {
    out({ type: "control_response", response: { subtype: "error", request_id: record.request_id, error: "busy" } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    out({ type: "result", subtype: "success", is_error: false });
    continue;
  }
  out({ type: "stream_event", event: { type: "message_start" } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "working" } } });
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Interrupt Reject Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    const errors: Error[] = [];
    adapter.on("event", (event) => collector.push(event));
    adapter.on("error", (error) => errors.push(error));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "keep going" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta"));
    adapter.interrupt();
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    const end = collector.events.find((event) => event.event === "turn:end");
    expect(end).toEqual(expect.objectContaining({ status: "completed" }));
    expect(errors.map((error) => error.message)).toContain("busy");

    await adapter.shutdown();
  });

  test("terminates an unresponsive child when interrupt times out", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-interrupt-timeout-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const out = (record) => console.log(JSON.stringify(record));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const record = JSON.parse(line);
  if (record.type === "control_request") {
    // Deliberately ignore the interrupt request.
    continue;
  }
  out({ type: "stream_event", event: { type: "message_start" } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "stuck" } } });
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Interrupt Timeout Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
      options: { interruptTimeoutMs: 120 },
    });
    const collector = createEventCollector();
    const errors: Error[] = [];
    adapter.on("event", (event) => collector.push(event));
    adapter.on("error", (error) => errors.push(error));

    await adapter.start();
    const internal = adapter as unknown as { process: { waitForExit: (ms: number) => Promise<boolean> } | null };
    const child = internal.process;

    adapter.send({ sessionId: adapter.session.id, text: "hang" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta"));
    adapter.interrupt();
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    const end = collector.events.find((event) => event.event === "turn:end");
    expect(end).toEqual(expect.objectContaining({ status: "failed" }));
    expect(errors.some((error) => /did not finish interrupt/i.test(error.message))).toBe(true);
    expect(adapter.session.status).toBe("error");
    expect(await child?.waitForExit(1_000)).toBe(true);

    await adapter.shutdown();
  });

  test("handles unwritable stdin by failing cleanly without leaving the turn stuck open", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-interrupt-unwritable-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const out = (record) => console.log(JSON.stringify(record));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  out({ type: "stream_event", event: { type: "message_start" } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "running" } } });
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Interrupt Unwritable Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    const errors: Error[] = [];
    adapter.on("event", (event) => collector.push(event));
    adapter.on("error", (error) => errors.push(error));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "active" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta"));

    const internal = adapter as unknown as { process: { stdin: { writable: boolean; write: (chunk: string) => void }; kill: () => void; killed: boolean } };
    const originalProcess = internal.process;
    internal.process = {
      ...originalProcess,
      stdin: { writable: false, write: () => undefined },
    };
    expect(() => adapter.interrupt()).not.toThrow();
    const end = collector.events.find((event) => event.event === "turn:end");
    expect(end).toEqual(expect.objectContaining({ status: "failed" }));
    expect(adapter.session.status).toBe("error");
    expect(errors.some((error) => /stdin is not writable/i.test(error.message))).toBe(true);

    await adapter.shutdown();
  });

  test("handles throwing stdin during interrupt without escaping or resurrecting session on late output", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-interrupt-stdin-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const out = (record) => console.log(JSON.stringify(record));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  out({ type: "stream_event", event: { type: "message_start" } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "running" } } });
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Interrupt Stdin Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "active" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta"));

    const internal = adapter as unknown as {
      process: { stdin: { writable: boolean; write: (chunk: string) => void }; kill: () => void; killed: boolean };
      handleHarnessPayload: (payload: unknown) => void;
    };
    const originalProcess = internal.process;
    internal.process = {
      ...originalProcess,
      stdin: {
        writable: true,
        write: () => {
          throw new Error("broken pipe");
        },
      },
    };
    expect(() => adapter.interrupt()).not.toThrow();
    const end = collector.events.find((event) => event.event === "turn:end");
    expect(end).toEqual(expect.objectContaining({ status: "failed" }));
    expect(adapter.session.status).toBe("error");

    // Late harness output after failure must not resurrect session status back to active.
    internal.handleHarnessPayload({ type: "result", subtype: "success", is_error: false });
    expect(adapter.session.status).toBe("error");

    await adapter.shutdown();
  });

  test("queued prompt survives duplicate interrupt result, preserves FIFO after rejection, and drains after top-level error", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-interrupt-queue-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const out = (record) => console.log(JSON.stringify(record));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const received = [];
for await (const line of rl) {
  if (!line.trim()) continue;
  const record = JSON.parse(line);
  if (record.type === "control_request") {
    const last = received[received.length - 1];
    if (last === "A-dup") {
      out({ type: "control_response", response: { subtype: "success", request_id: record.request_id } });
      out({ type: "result", uuid: "res-a-dup", subtype: "error_during_execution", is_error: true });
      out({ type: "result", uuid: "res-a-dup", subtype: "error_during_execution", is_error: true });
    } else if (last === "A-api-err") {
      out({ type: "result", subtype: "success", is_error: true, result: "Invalid API key" });
    } else if (last === "A-reject") {
      out({ type: "control_response", response: { subtype: "error", request_id: record.request_id, error: "cannot stop" } });
      await new Promise((resolve) => setTimeout(resolve, 40));
      out({ type: "result", subtype: "success", is_error: false });
    } else if (last === "A-top-err") {
      out({ type: "error", message: "bad harness error" });
    }
    continue;
  }
  const text = record.message.content;
  received.push(text);
  out({ type: "stream_event", event: { type: "message_start" } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "seen:" + received.join(",") } } });
  if (text === "A-top-err") {
    out({ type: "tool_use", tool_use_id: "bash-err", tool_name: "Bash", input: { command: "echo hi" } });
  }
  if (!text.startsWith("A-")) {
    out({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    out({ type: "result", subtype: "success", is_error: false });
  }
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Interrupt Queue Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();

    // 1. Queued prompt B survives duplicate interrupt result for A.
    adapter.send({ sessionId: adapter.session.id, text: "A-dup" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta" && event.text.includes("A-dup")));
    adapter.interrupt();
    adapter.send({ sessionId: adapter.session.id, text: "B-after-dup" });
    await collector.waitFor((events) => events.filter((event) => event.event === "turn:end").length >= 2);
    expect(collector.events.filter((event) => event.event === "turn:end").map((event) => event.event === "turn:end" && event.status))
      .toEqual(["stopped", "completed"]);

    // 2. Genuine API error during pending interrupt is reported as failed with diagnostic error, never stopped.
    adapter.send({ sessionId: adapter.session.id, text: "A-api-err" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta" && event.text.includes("A-api-err")));
    adapter.interrupt();
    await collector.waitFor((events) => events.filter((event) => event.event === "turn:end").length >= 3);
    expect(collector.events.filter((event) => event.event === "turn:end")[2]).toEqual(expect.objectContaining({ status: "failed" }));
    expect(collector.events.some((event) => event.event === "block:start" && event.block.type === "error" && event.block.message === "Invalid API key")).toBe(true);

    // 3. Rejected interrupt preserves FIFO order: A finishes, then B, then C.
    adapter.send({ sessionId: adapter.session.id, text: "A-reject" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta" && event.text.includes("A-reject")));
    adapter.interrupt();
    adapter.send({ sessionId: adapter.session.id, text: "B-fifo" });
    adapter.send({ sessionId: adapter.session.id, text: "C-fifo" });
    await collector.waitFor((events) => events.filter((event) => event.event === "turn:end").length >= 6);
    const fifoDelta = collector.events.filter((event) => event.event === "block:delta").at(-1);
    expect(fifoDelta?.event === "block:delta" ? fifoDelta.text : "").toContain("A-reject,B-fifo,C-fifo");

    // 4. Top-level harness error closes open action blocks and drains queued prompt B.
    adapter.send({ sessionId: adapter.session.id, text: "A-top-err" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:start" && event.block.type === "action"));
    adapter.interrupt();
    adapter.send({ sessionId: adapter.session.id, text: "B-after-top-err" });
    await collector.waitFor((events) => events.filter((event) => event.event === "turn:end").length >= 8);
    const actionBlock = collector.events.find((event) => event.event === "block:start" && event.block.type === "action");
    expect(collector.events.some((event) => event.event === "block:end" && actionBlock?.event === "block:start" && event.blockId === actionBlock.block.id && event.status === "failed")).toBe(true);
    expect(collector.events.filter((event) => event.event === "turn:end").slice(6).map((event) => event.event === "turn:end" && event.status))
      .toEqual(["failed", "completed"]);

    await adapter.shutdown();
  });

  test("shutdown during active interruption closes open turn and spawnHarnessProcess supports ignored stdin", async () => {
    const ignoredChild = await spawnHarnessProcess("true", [], { ownedGroup: true, stdin: "ignore" });
    expect(ignoredChild.stdin.writable).toBe(false);
    expect(await ignoredChild.waitForExit(1_000)).toBe(true);

    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-interrupt-shutdown-"));
    tempPaths.add(tempRoot);
    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const out = (record) => console.log(JSON.stringify(record));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const record = JSON.parse(line);
  if (record.type === "control_request") continue;
  out({ type: "stream_event", event: { type: "message_start" } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "mid-turn" } } });
}
`);
    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Shutdown Interrupt Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "open" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta"));
    adapter.interrupt();
    await adapter.shutdown();

    const internal = adapter as unknown as { normalizer: { turnOpen: boolean } };
    expect(adapter.session.status).toBe("closed");
    expect(internal.normalizer.turnOpen).toBe(false);
    expect(collector.events.some((event) => event.event === "turn:end" && event.status === "stopped")).toBe(true);
  });

  test("handles Round-3 edge cases: reentrant turn:start interrupt, reentrant shutdown send, errors array, delayed UUID-less dup, and unwritable deferred flush", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-interrupt-r3-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const out = (record) => console.log(JSON.stringify(record));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const stdinOrder = [];
let mode = "";
for await (const line of rl) {
  if (!line.trim()) continue;
  const record = JSON.parse(line);
  stdinOrder.push(record.type === "control_request" ? "interrupt" : "user:" + record.message.content);
  if (record.type === "control_request") {
    if (mode === "immediate-interrupt") {
      out({ type: "control_response", response: { subtype: "success", request_id: record.request_id } });
      out({ type: "result", subtype: "error_during_execution", is_error: true });
    } else if (mode === "immediate-bare-failure") {
      out({ type: "control_response", response: { subtype: "success", request_id: record.request_id } });
      out({ type: "result", subtype: "error_during_execution", is_error: true });
    } else if (mode === "errors-array") {
      out({ type: "control_response", response: { subtype: "success", request_id: record.request_id } });
      out({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Execution failed: quota exhausted"] });
    }
    continue;
  }
  const text = record.message.content;
  mode = text;
  if (text === "fail-immediately-bare") {
    out({ type: "result", subtype: "error_during_execution", is_error: true });
    continue;
  }
  if (text === "record-order") {
    out({ type: "stream_event", event: { type: "message_start" } });
    out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "order:" + stdinOrder.join("|") } } });
    out({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    out({ type: "result", subtype: "success", is_error: false });
    continue;
  }
  out({ type: "stream_event", event: { type: "message_start" } });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "started:" + text } } });
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Interrupt R3 Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    const errors: Error[] = [];
    let interruptOnFirstTurnStart = true;
    adapter.on("event", (event) => {
      collector.push(event);
      if (event.event === "turn:start" && interruptOnFirstTurnStart) {
        interruptOnFirstTurnStart = false;
        adapter.interrupt();
      }
    });
    adapter.on("error", (error) => errors.push(error));

    await adapter.start();

    // 1. Reentrant interrupt() from turn:start writes user prompt BEFORE control_request.
    adapter.send({ sessionId: adapter.session.id, text: "immediate-interrupt" });
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));
    expect(collector.events.find((event) => event.event === "turn:end")).toEqual(expect.objectContaining({ status: "stopped" }));

    // 2. Genuine bare UUID-less execution failure immediately after an interrupted turn is never swallowed.
    adapter.send({ sessionId: adapter.session.id, text: "immediate-bare-failure" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta" && event.text.includes("started:immediate-bare-failure")));
    adapter.interrupt();
    adapter.send({ sessionId: adapter.session.id, text: "fail-immediately-bare" });
    adapter.send({ sessionId: adapter.session.id, text: "record-order" });
    await collector.waitFor((events) => events.filter((event) => event.event === "turn:end").length >= 4);
    expect(collector.events.filter((event) => event.event === "turn:end").map((e) => e.event === "turn:end" && e.status))
      .toEqual(["stopped", "stopped", "failed", "completed"]);
    const orderDelta = collector.events.find((event) => event.event === "block:delta" && event.text.startsWith("order:"));
    expect(orderDelta?.event === "block:delta" ? orderDelta.text : "").toContain("user:immediate-interrupt|interrupt|");

    // 3. Genuine execution failure carrying `errors` array even after ack fails with diagnostic block.
    adapter.send({ sessionId: adapter.session.id, text: "errors-array" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta" && event.text.includes("started:errors-array")));
    adapter.interrupt();
    await collector.waitFor((events) => events.filter((event) => event.event === "turn:end").length >= 5);
    expect(collector.events.filter((event) => event.event === "turn:end")[4]).toEqual(expect.objectContaining({ status: "failed" }));
    expect(collector.events.some((event) => event.event === "block:start" && event.block.type === "error" && event.block.message.includes("quota exhausted"))).toBe(true);

    // 4. Reentrant send() inside shutdown's turn:end never opens a new turn.
    let sendOnShutdownEnd = false;
    adapter.on("event", (event) => {
      if (event.event === "turn:end" && sendOnShutdownEnd) {
        sendOnShutdownEnd = false;
        adapter.send({ sessionId: adapter.session.id, text: "reentrant-during-shutdown" });
      }
    });
    adapter.send({ sessionId: adapter.session.id, text: "hold-for-shutdown" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:delta" && event.text.includes("started:hold-for-shutdown")));
    sendOnShutdownEnd = true;
    await adapter.shutdown();
    const internal = adapter as unknown as { normalizer: { turnOpen: boolean } };
    expect(adapter.session.status).toBe("closed");
    expect(internal.normalizer.turnOpen).toBe(false);

    // 5. Unwritable stdin before deferred flush fails session instead of silently dropping queued prompt.
    const adapter2 = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Deferred Unwritable Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector2 = createEventCollector();
    const errors2: Error[] = [];
    adapter2.on("event", (event) => collector2.push(event));
    adapter2.on("error", (error) => errors2.push(error));
    await adapter2.start();
    adapter2.send({ sessionId: adapter2.session.id, text: "immediate-interrupt" });
    await collector2.waitFor((events) => events.some((event) => event.event === "block:delta"));
    adapter2.interrupt();
    adapter2.send({ sessionId: adapter2.session.id, text: "queued-before-unwritable" });
    const internal2 = adapter2 as unknown as { process: { stdin: { writable: boolean; write: (chunk: string) => void }; kill: () => void; killed: boolean } };
    adapter2.on("event", (event) => {
      if (event.event === "turn:end" && event.status === "stopped") {
        internal2.process = { ...internal2.process, stdin: { writable: false, write: () => undefined } };
      }
    });
    await collector2.waitFor((events) => events.some((event) => event.event === "turn:end"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(adapter2.session.status).toBe("error");
    expect(errors2.some((error) => /stdin became unwritable/i.test(error.message))).toBe(true);
    await adapter2.shutdown();
  });

  test("fails the turn when Claude reports an API error as a successful result", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-auth-"));
    tempPaths.add(tempRoot);

    // The shape Claude Code emits when its login is rejected.
    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const text = "Failed to authenticate. API Error: 401 OAuth access token is invalid.";
  console.log(JSON.stringify({
    type: "assistant",
    error: "authentication_failed",
    message: { role: "assistant", content: [{ type: "text", text }] },
  }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 401, result: text }));
  break;
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Auth Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "start" });
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    expect(collector.events).toContainEqual(expect.objectContaining({ event: "turn:end", status: "failed" }));
    expect(collector.events).toContainEqual(expect.objectContaining({
      event: "block:start",
      block: expect.objectContaining({ type: "error", message: expect.stringContaining("API Error: 401") }),
    }));

    await adapter.shutdown();
  });

  test("classifies a nonzero transport exit as failed after stdout closes", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-exit-error-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  console.log(JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
  }));
  rl.close();
  process.exit(7);
  break;
}
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Exit Error Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));
    adapter.on("error", () => undefined);

    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, text: "start" });
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    expect(collector.events).toContainEqual(expect.objectContaining({
      event: "turn:end",
      status: "failed",
    }));
    expect(collector.events).not.toContainEqual(expect.objectContaining({
      event: "turn:end",
      status: "stopped",
    }));

    await adapter.shutdown();
  });

  test("attaches provider quota observations from rate limit events", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-quota-"));
    tempPaths.add(tempRoot);

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
console.log(JSON.stringify({
  type: "system",
  subtype: "init",
  session_id: "claude-session-quota",
  cwd: process.cwd(),
  model: "claude-test",
}));
console.log(JSON.stringify({
  type: "rate_limit_event",
  timestamp: "2026-06-08T12:00:00.000Z",
  rate_limits: {
    plan_type: "max",
    primary: {
      used_percent: 30,
      window_minutes: 300,
      reset_after_seconds: 900,
    },
    secondary: {
      remaining_percent: 64,
      window_ms: 604800000,
    },
  },
}));
`);

    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;

    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Quota Test",
      cwd: tempRoot,
      env: {
        PATH: process.env.PATH,
      },
    });

    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    await collector.waitFor((events) =>
      events.some((event) => {
        if (event.event !== "session:update") return false;
        const observeQuota = event.session.providerMeta?.observeQuota;
        return event.session.providerMeta?.provider === "anthropic"
          && Boolean(observeQuota && typeof observeQuota === "object" && Array.isArray((observeQuota as { windows?: unknown }).windows));
      })
    );

    expect(adapter.session.providerMeta).toEqual(expect.objectContaining({
      provider: "anthropic",
      observeQuota: expect.objectContaining({
        provider: "anthropic",
        capturedAt: Date.parse("2026-06-08T12:00:00.000Z"),
        planType: "max",
        windows: [
          expect.objectContaining({
            label: "5h",
            windowKind: "primary",
            usedPercent: 30,
          }),
          expect.objectContaining({
            label: "weekly",
            windowKind: "secondary",
            percentRemaining: 64,
          }),
        ],
      }),
    }));

    await adapter.shutdown();
  });

  test("attaches observed Claude agent-team topology to session metadata", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-topology-"));
    const tempHome = mkdtempSync(join(tmpdir(), "openscout-claude-home-"));
    tempPaths.add(tempRoot);
    tempPaths.add(tempHome);

    const teamDir = join(tempHome, ".claude", "teams", "review-team");
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(join(teamDir, "config.json"), JSON.stringify({
      name: "review-team",
      cwd: tempRoot,
      lead: {
        sessionId: "lead-session-topology",
      },
      members: [
        {
          name: "Coverage",
          agentId: "coverage-1",
          agentType: "test-reviewer",
        },
      ],
    }), "utf8");

    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
console.log(JSON.stringify({
  type: "system",
  subtype: "init",
  session_id: "lead-session-topology",
  cwd: ${JSON.stringify(tempRoot)},
  model: "claude-test",
}));
setInterval(() => {}, 60_000);
await new Promise(() => {});
`);

    process.env.HOME = tempHome;
    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;

    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Topology Test",
      cwd: tempRoot,
      env: {
        HOME: tempHome,
        PATH: process.env.PATH,
      },
    });

    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    await collector.waitFor((events) =>
      events.some((event) =>
        event.event === "session:update"
        && Boolean(event.session.providerMeta?.[OBSERVED_HARNESS_TOPOLOGY_META_KEY])
      ));

    const update = [...collector.events].reverse().find((event) =>
      event.event === "session:update"
      && Boolean(event.session.providerMeta?.[OBSERVED_HARNESS_TOPOLOGY_META_KEY])
    );
    const topology = update?.event === "session:update"
      ? update.session.providerMeta?.[OBSERVED_HARNESS_TOPOLOGY_META_KEY]
      : null;

    expect(topology).toEqual(expect.objectContaining({
      ownership: "harness_observed",
      source: "claude-code-agent-teams",
      groups: [expect.objectContaining({ name: "review-team" })],
      agents: expect.arrayContaining([
        expect.objectContaining({ role: "lead", externalSessionId: "lead-session-topology" }),
        expect.objectContaining({ name: "Coverage", type: "test-reviewer" }),
      ]),
    }));

    await adapter.shutdown();
  });
  async function launchRecorded(options: Record<string, unknown>, prompt: { text: string; images?: Array<{ mimeType: string; data: string }> }) {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-args-"));
    tempPaths.add(tempRoot);
    const record = join(tempRoot, "record.json");
    writeFakeClaudeExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
import { writeFileSync } from "node:fs";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), message: JSON.parse(line) }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }));
  rl.close();
}
`);
    process.env.PATH = `${tempRoot}:${originalPath ?? ""}`;
    const adapter = createAdapter({
      sessionId: `claude-test-${crypto.randomUUID()}`,
      name: "Claude Args Test",
      cwd: tempRoot,
      env: { PATH: process.env.PATH },
      options,
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));
    await adapter.start();
    adapter.send({ sessionId: adapter.session.id, ...prompt });
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));
    await adapter.shutdown();
    return JSON.parse(readFileSync(record, "utf8")) as { args: string[]; message: { message: { content: unknown } } };
  }

  test("launches a single-prompt call with no tools, no MCP config of the user's, and no transcript", async () => {
    const { args } = await launchRecorded({ tools: "", strictMcpConfig: true, persistSession: false }, { text: "hi" });
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).not.toContain("--session-id");
  });

  test("forks a resumed session, and names a new transcript only when asked", async () => {
    const resumeId = crypto.randomUUID();
    const forked = await launchRecorded({ resume: resumeId, forkSession: true }, { text: "hi" });
    expect(forked.args.slice(forked.args.indexOf("--resume"), forked.args.indexOf("--resume") + 3))
      .toEqual(["--resume", resumeId, "--fork-session"]);
    expect(forked.args).not.toContain("--no-session-persistence");

    const seedId = crypto.randomUUID();
    const seeded = await launchRecorded({ claudeSessionId: seedId }, { text: "hi" });
    expect(seeded.args.slice(seeded.args.indexOf("--session-id"), seeded.args.indexOf("--session-id") + 2))
      .toEqual(["--session-id", seedId]);
    expect(seeded.args).not.toContain("--fork-session");
  });

  test("sends images with the prompt text", async () => {
    const { message } = await launchRecorded({}, { text: "describe", images: [{ mimeType: "image/jpeg", data: "AAAA" }] });
    expect(message.message.content).toEqual([
      { type: "text", text: "describe" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
    ]);
  });
});
