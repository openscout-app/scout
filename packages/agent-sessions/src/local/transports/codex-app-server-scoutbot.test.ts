import { expect, test } from "bun:test";
import { CodexAppServerClient, type CodexAppServerSessionOptions } from "./codex-app-server.ts";

test("active turn deltas keep their owner when queued invocation updates session options", async () => {
  const a: string[] = [], b: string[] = [];
  const options: CodexAppServerSessionOptions = { agentName: "mock", sessionId: "mock", cwd: "/tmp",
    runtimeDirectory: "/tmp/not-created", logsDirectory: "/tmp/not-created", systemPrompt: "test", onDelta: (s) => a.push(s) };
  // Only in-memory transport methods are replaced: never spawn a process.
  const client = new CodexAppServerClient(options) as any;
  client.transport.ensureOnline = async () => {};
  Object.defineProperty(client.transport, "currentThreadId", { get: () => "thread" });
  let count = 0;
  client.transport.startTurn = async () => ({ turn: { id: `t${++count}` } });
  const first = client.invoke("A");
  client.update({ ...options, onDelta: (s: string) => b.push(s) });
  const second = client.invoke("B");
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const delta = (turnId: string, text: string) => client.handleNotification({ method: "item/agentMessage/delta", params: { turnId, itemId: "i", delta: text } });
  const complete = (id: string) => client.handleNotification({ method: "turn/completed", params: { turn: { id, status: "completed" } } });
  await tick();
  client.handleNotification({ method: "account/rateLimits/updated", params: { rateLimits: { planType: "plus" } } });
  const usage = (turnId: string, inputTokens: number, cumulative: number) => client.handleNotification({
    method: "thread/tokenUsage/updated", params: { turnId, tokenUsage: { last: { inputTokens, reasoningOutputTokens: 2 }, total: { inputTokens: cumulative } } },
  });
  usage("t1", 20, 1020);
  usage("t2", 300, 1320);
  usage("t1", 30, 1050);
  usage("t1", 30, 1050);
  delta("t1", "A"); complete("t1");
  expect(await first).toMatchObject({ output: "A", usage: { inputTokens: 50, reasoningOutputTokens: 2, planType: "plus" } });
  await tick(); delta("t2", "B"); complete("t2");
  expect((await second).output).toBe("B");
  expect(a).toEqual(["A"]); expect(b).toEqual(["B"]);
});

test("pre-aborted lifetime never attempts transport startup", async () => {
  const owner = new AbortController(); owner.abort();
  const client = new CodexAppServerClient({ agentName: "mock", sessionId: "mock", cwd: "/tmp",
    runtimeDirectory: "/tmp/not-created", logsDirectory: "/tmp/not-created", systemPrompt: "test", signal: owner.signal }) as any;
  let started = false;
  client.transport.ensureOnline = async () => { started = true; };
  await expect(client.invoke("test")).rejects.toMatchObject({ name: "AbortError" });
  expect(started).toBe(false);
});


test("unstreamed active turn does not borrow a later callback", async () => {
  const seen: string[] = [];
  const options: CodexAppServerSessionOptions = { agentName: "mock", sessionId: "mock", cwd: "/tmp",
    runtimeDirectory: "/tmp/not-created", logsDirectory: "/tmp/not-created", systemPrompt: "test" };
  const client = new CodexAppServerClient(options) as any;
  client.transport.ensureOnline = async () => {};
  Object.defineProperty(client.transport, "currentThreadId", { get: () => "thread" });
  client.transport.startTurn = async () => ({ turn: { id: "t" } });
  const pending = client.invoke("plain");
  client.update({ ...options, onDelta: (s: string) => seen.push(s) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  client.handleNotification({ method: "item/agentMessage/delta", params: { turnId: "t", itemId: "i", delta: "plain" } });
  client.handleNotification({ method: "turn/completed", params: { turn: { id: "t", status: "completed" } } });
  await pending;
  expect(seen).toEqual([]);
});

test("abort while ensureOnline is pending never starts a turn", async () => {
  const owner = new AbortController();
  const client = new CodexAppServerClient({ agentName: "mock", sessionId: "mock", cwd: "/tmp",
    runtimeDirectory: "/tmp/not-created", logsDirectory: "/tmp/not-created", systemPrompt: "test", signal: owner.signal }) as any;
  let ready!: () => void;
  let started = false;
  client.transport.ensureOnline = () => new Promise<void>((resolve) => { ready = resolve; });
  client.transport.startTurn = async () => { started = true; return { turn: { id: "t" } }; };
  const pending = client.invoke("test");
  await Promise.resolve(); owner.abort(); ready();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(started).toBe(false);
});

test("a spawned dynamic tool serves only its live thread and turn, including across late completion", async () => {
  const seen: unknown[] = [];
  const replies: any[] = [];
  let finish!: (text: string) => void;
  const client = new CodexAppServerClient({
    agentName: "mock", sessionId: "mock", cwd: "/tmp", systemPrompt: "test",
    runtimeDirectory: "/tmp/not-created", logsDirectory: "/tmp/not-created",
    dynamicTools: [{ name: "lookup", description: "Look up a record", inputSchema: { type: "object" },
      execute: async args => {
        seen.push(args);
        return seen.length === 1 ? "record" : new Promise(resolve => { finish = resolve; });
      } }],
  });
  const transport = (client as any).transport;
  transport.connection = { mode: "spawned", isOpen: () => true };
  transport.threadId = "thread";
  transport.writeMessage = (message: unknown) => replies.push(message);
  const params = { threadId: "thread", turn: { id: "t" } };
  transport.handleNotification({ method: "turn/started", params });
  const call = (extra = {}) => transport.handleServerRequest({
    method: "item/tool/call", id: replies.length,
    params: { threadId: "thread", turnId: "t", tool: "lookup", arguments: { id: "one" }, ...extra },
  });
  call({ threadId: "other" });
  call({ turnId: "old" });
  call({ tool: "unknown" });
  call();
  await Bun.sleep(0);
  expect(seen).toEqual([{ id: "one" }]);
  expect(replies.map(r => r.result.success)).toEqual([false, false, false, true]);
  expect(replies[3].result.contentItems).toEqual([{ type: "inputText", text: "record" }]);
  call();
  transport.handleNotification({ method: "turn/completed", params });
  finish("stale");
  await Bun.sleep(0);
  expect(replies).toHaveLength(4);
});
