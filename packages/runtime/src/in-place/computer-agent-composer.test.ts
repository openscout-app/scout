import { expect, test } from "bun:test";
import type { ComputerAgentCall } from "../computer-use/index.js";
import {
  HOST_AGENT_TERMINAL_LIMITS, TERMINAL_FOCUS_METHODS, TERMINAL_LIST_METHODS, computerAgentCan, computerAgentMethods,
  focusTtyWithComputerAgent, listTerminalsWithComputerAgent, normalizeTtyName, submitComputerAgentComposer, typeIntoTtyWithComputerAgent,
} from "./computer-agent-composer.js";

function agent(replies: Record<string, { ok: boolean; result?: Record<string, string>; error?: string }>, calls: Array<{ method: string; params?: Record<string, string> }> = []): ComputerAgentCall {
  return async (method, params) => {
    calls.push({ method, params });
    return replies[method] ?? { ok: false, error: `Unsupported method ${method}` };
  };
}

test("focus, the caller's recheck, then submit with the focused pid", async () => {
  const calls: Array<{ method: string; params?: Record<string, string> }> = [];
  const order: string[] = [];
  await submitComputerAgentComposer("reply", async () => { order.push("recheck"); }, agent({
    "composer.focus": { ok: true, result: { pid: "4242" } },
    "composer.submit": { ok: true, result: { status: "submitted" } },
  }, calls));
  expect(calls.map((call) => call.method)).toEqual(["composer.focus", "composer.submit"]);
  expect(calls[0]?.params).toEqual({ bundleId: "com.openai.codex", text: "reply" });
  expect(calls[1]?.params).toEqual({ bundleId: "com.openai.codex", text: "reply", pid: "4242" });
  expect(order).toEqual(["recheck"]);
});

test("no exact composer means no recheck and no submit", async () => {
  const calls: Array<{ method: string }> = [];
  let rechecked = false;
  await expect(submitComputerAgentComposer("reply", async () => { rechecked = true; }, agent({
    "composer.focus": { ok: false, error: "More than one text element holds that text; expected exactly 1." },
  }, calls))).rejects.toThrow("nothing submitted");
  expect(calls.map((call) => call.method)).toEqual(["composer.focus"]);
  expect(rechecked).toBe(false);
});

test("a thread that becomes busy after focus is not submitted", async () => {
  const calls: Array<{ method: string }> = [];
  await expect(submitComputerAgentComposer("reply", async () => { throw new Error("busy"); }, agent({
    "composer.focus": { ok: true, result: { pid: "1" } },
  }, calls))).rejects.toThrow("busy");
  expect(calls.map((call) => call.method)).toEqual(["composer.focus"]);
});

test("a composer that changed is reported as nothing sent; a timeout sends the caller to the transcript", async () => {
  const focus = { ok: true, result: { pid: "1" } };
  await expect(submitComputerAgentComposer("reply", async () => {}, agent({
    "composer.focus": focus,
    "composer.submit": { ok: false, error: "The composer changed or lost focus; nothing was submitted." },
  }))).rejects.toThrow("nothing was submitted. Use draft mode.");
  await expect(submitComputerAgentComposer("reply", async () => {}, agent({
    "composer.focus": focus,
    "composer.submit": { ok: false, error: "Scout Computer agent at ws://127.0.0.1:4319 timed out on composer.submit." },
  }))).rejects.toThrow("check the transcript");
});

test("ping's method list decides support; an older agent or no agent can't", async () => {
  const methods = "ping,status,composer.focus,composer.submit,terminal.typeText";
  expect(await computerAgentCan(["composer.focus", "composer.submit"], agent({ ping: { ok: true, result: { methods } } }))).toBe(true);
  expect(await computerAgentCan(["composer.focus"], agent({ ping: { ok: true, result: { message: "pong" } } }))).toBe(false);
  expect(await computerAgentCan(["terminal.typeText"], agent({}))).toBe(false);
  expect(await computerAgentMethods(async () => { throw new Error("down"); })).toBeNull();
});

test("terminal typing names the tty and presses Return; a refusal throws the agent's reason", async () => {
  const calls: Array<{ method: string; params?: Record<string, string> }> = [];
  await typeIntoTtyWithComputerAgent("ttys009", "hello", agent({ "terminal.typeText": { ok: true } }, calls));
  expect(calls).toEqual([{ method: "terminal.typeText", params: { tty: "ttys009", text: "hello", enter: "true" } }]);
  await expect(typeIntoTtyWithComputerAgent("ttys009", "hello", agent({
    "terminal.typeText": { ok: false, error: "ttys009 isn't in Terminal or iTerm2. Other terminals aren't supported yet." },
  }))).rejects.toThrow("isn't in Terminal or iTerm2");
});

const ping = { ok: true, result: { methods: "ping,status,terminal.typeText,terminals.list,window.focus" } };
const olderPing = { ok: true, result: { methods: "ping,status,terminal.typeText" } };
const tab = (over: Record<string, unknown> = {}) => ({ app: "com.apple.Terminal", pid: 501, tty: "/dev/ttys003", windowTitle: "win", tabTitle: "tab", windowIndex: 1, windowId: 77, isFrontTab: true, ...over });
const listed = (terminals: unknown) => ({ ok: true, result: { status: "terminals", terminals: typeof terminals === "string" ? terminals : JSON.stringify(terminals), count: "1" } });

test("the terminal method lists name the agent's methods", () => {
  expect([...TERMINAL_FOCUS_METHODS]).toEqual(["window.focus"]);
  expect([...TERMINAL_LIST_METHODS]).toEqual(["terminals.list"]);
});

test("a tty is a device name, with or without /dev/, and nothing else", () => {
  expect(normalizeTtyName("ttys003")).toBe("ttys003");
  expect(normalizeTtyName("/dev/ttys003")).toBe("ttys003");
  expect(normalizeTtyName("tty1")).toBe("tty1");
  for (const bad of ["", "ttys", "ttys00300", "pts/3", "/dev/pts/3", "/dev//dev/ttys003", "../ttys003", "ttys003 ", " ttys003", "ttys003\n", "TTYS003", "ttys003;id", "com.apple.Terminal", 3, null, undefined, {}]) {
    expect(normalizeTtyName(bad)).toBeNull();
  }
});

test("listing returns typed tabs with the tty as ps prints it", async () => {
  const calls: Array<{ method: string; params?: Record<string, string> }> = [];
  const result = await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": listed([tab(), tab({ app: "com.googlecode.iterm2", tty: "/dev/ttys010", pid: undefined, windowId: undefined, isFrontTab: false })]) }, calls));
  expect(result).toEqual({ kind: "ok", count: 2, truncated: false, terminals: [
    { app: "com.apple.Terminal", pid: 501, tty: "ttys003", windowTitle: "win", tabTitle: "tab", windowIndex: 1, windowId: 77, isFrontTab: true },
    { app: "com.googlecode.iterm2", tty: "ttys010", windowTitle: "win", tabTitle: "tab", windowIndex: 1, isFrontTab: false },
  ] });
  expect(calls).toEqual([{ method: "ping", params: {} }, { method: "terminals.list", params: {} }]);
});

test("listing tells no agent, an older agent and an agent error apart", async () => {
  const calls: Array<{ method: string }> = [];
  expect(await listTerminalsWithComputerAgent(agent({}, calls))).toEqual({ kind: "unreachable" });
  expect(await listTerminalsWithComputerAgent(async () => { throw new Error("down"); })).toEqual({ kind: "unreachable" });
  expect(await listTerminalsWithComputerAgent(agent({ ping: olderPing }, calls))).toEqual({ kind: "unsupported", method: "terminals.list" });
  expect(calls.map((call) => call.method)).toEqual(["ping", "ping"]); // an older agent is never sent the method
  expect(await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": { ok: false, error: "The terminal refused the request: not allowed" } })))
    .toEqual({ kind: "agent_error", message: "The terminal refused the request: not allowed" });
  expect(await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": { ok: false, error: "x".repeat(2000) } })))
    .toEqual({ kind: "agent_error", message: "x".repeat(512) });
  const thrown: ComputerAgentCall = async (method) => { if (method === "ping") return ping; throw new Error("socket"); };
  expect(await listTerminalsWithComputerAgent(thrown)).toEqual({ kind: "agent_error", message: "Scout Computer could not list terminals." });
});

test("a terminal list that is not a JSON array of tabs is an agent error, not a crash", async () => {
  const unreadable = { kind: "agent_error", message: "Scout Computer sent an unreadable terminal list." };
  for (const payload of ["", "not json", "{}", "null", "\"tabs\"", "[" + "1,".repeat(600_000) + "1]"]) {
    expect(await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": listed(payload) }))).toEqual(unreadable);
  }
  expect(await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": { ok: true, result: { status: "terminals" } } }))).toEqual(unreadable);
  expect(await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": { ok: true, result: { status: "other", terminals: "[]" } } }))).toEqual(unreadable);
  expect(await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": { ok: true } }))).toEqual(unreadable);
});

test("malformed tabs are dropped, strings are capped and the list is bounded", async () => {
  const long = "t".repeat(5000);
  const result = await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": listed([
    null, 7, "tab", [], {}, tab({ tty: "pts/3" }), tab({ tty: undefined }), tab({ app: "" }), tab({ app: 4 }), tab({ app: long }),
    tab({ windowTitle: long, tabTitle: 9, windowIndex: "x", pid: -1, windowId: 1.5, isFrontTab: "yes" }),
    tab({ tty: "ttys004", pid: "12", isFrontTab: "true", extra: "ignored" }),
  ]) }));
  expect(result).toEqual({ kind: "ok", count: 2, truncated: false, terminals: [
    { app: "com.apple.Terminal", tty: "ttys003", windowTitle: "t".repeat(512), tabTitle: "", windowIndex: 0, isFrontTab: false },
    { app: "com.apple.Terminal", tty: "ttys004", pid: 12, windowTitle: "win", tabTitle: "tab", windowIndex: 1, windowId: 77, isFrontTab: true },
  ] });

  const many = Array.from({ length: HOST_AGENT_TERMINAL_LIMITS.entries + 5 }, (_, index) => tab({ tty: `ttys${index}` }));
  const bounded = await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": listed(many) }));
  expect(bounded).toMatchObject({ kind: "ok", count: HOST_AGENT_TERMINAL_LIMITS.entries, truncated: true });
  const exact = await listTerminalsWithComputerAgent(agent({ ping, "terminals.list": listed(many.slice(0, HOST_AGENT_TERMINAL_LIMITS.entries)) }));
  expect(exact).toMatchObject({ kind: "ok", count: HOST_AGENT_TERMINAL_LIMITS.entries, truncated: false });
});

const focusedReply = (over: Record<string, string> = {}) => ({ ok: true, result: { status: "focused", target: "terminal", bundleId: "com.apple.Terminal", tty: "/dev/ttys003", windowTitle: "win", tabTitle: "tab", isFrontTab: "true", pid: "501", windowId: "77", ...over } });

test("focus sends only the bare tty and returns what the agent focused", async () => {
  for (const tty of ["ttys003", "/dev/ttys003"]) {
    const calls: Array<{ method: string; params?: Record<string, string> }> = [];
    expect(await focusTtyWithComputerAgent(tty, agent({ ping, "window.focus": focusedReply() }, calls))).toEqual({ kind: "ok", focused: {
      bundleId: "com.apple.Terminal", tty: "ttys003", windowTitle: "win", tabTitle: "tab", isFrontTab: true, pid: 501, windowId: 77,
    } });
    expect(calls).toEqual([{ method: "ping", params: {} }, { method: "window.focus", params: { tty: "ttys003" } }]);
  }
  const { pid: _pid, windowId: _windowId, ...bare } = focusedReply({ isFrontTab: "false", windowTitle: "w".repeat(2000) }).result;
  expect(await focusTtyWithComputerAgent("ttys003", agent({ ping, "window.focus": { ok: true, result: bare } }))).toEqual({ kind: "ok", focused: {
    bundleId: "com.apple.Terminal", tty: "ttys003", windowTitle: "w".repeat(512), tabTitle: "tab", isFrontTab: false,
  } });
});

test("an invalid tty never reaches the agent", async () => {
  const calls: Array<{ method: string }> = [];
  for (const tty of ["", "pts/3", "ttys003; rm", "com.apple.Terminal", "../ttys003", "ttys12345"]) {
    expect(await focusTtyWithComputerAgent(tty, agent({ ping, "window.focus": focusedReply() }, calls))).toEqual({ kind: "invalid_tty" });
  }
  expect(await focusTtyWithComputerAgent(undefined as unknown as string, agent({ ping }, calls))).toEqual({ kind: "invalid_tty" });
  expect(calls).toEqual([]);
});

test("focus tells no agent, an older agent, no such tab and an agent error apart", async () => {
  const calls: Array<{ method: string }> = [];
  expect(await focusTtyWithComputerAgent("ttys003", agent({}, calls))).toEqual({ kind: "unreachable" });
  expect(await focusTtyWithComputerAgent("ttys003", agent({ ping: olderPing }, calls))).toEqual({ kind: "unsupported", method: "window.focus" });
  expect(calls.map((call) => call.method)).toEqual(["ping", "ping"]);
  expect(await focusTtyWithComputerAgent("ttys003", agent({ ping, "window.focus": { ok: false, error: "No Terminal or iTerm2 tab owns /dev/ttys003." } })))
    .toEqual({ kind: "not_found", message: "No Terminal or iTerm2 tab owns /dev/ttys003." });
  expect(await focusTtyWithComputerAgent("ttys003", agent({ ping, "window.focus": { ok: false, error: "ttys003 isn't a terminal device name." } })))
    .toEqual({ kind: "invalid_tty" });
  expect(await focusTtyWithComputerAgent("ttys003", agent({ ping, "window.focus": { ok: false, error: "The terminal refused the request: not allowed" } })))
    .toEqual({ kind: "agent_error", message: "The terminal refused the request: not allowed" });
  expect(await focusTtyWithComputerAgent("ttys003", agent({ ping, "window.focus": { ok: false } })))
    .toEqual({ kind: "agent_error", message: "Scout Computer could not focus ttys003." });
});

test("a focus answer that is not a focused terminal is an agent error", async () => {
  const unreadable = { kind: "agent_error", message: "Scout Computer sent an unreadable focus result." };
  for (const over of [{ status: "queued" }, { target: "app" }, { target: "window" }, { tty: "pts/3" }, { bundleId: "" }]) {
    expect(await focusTtyWithComputerAgent("ttys003", agent({ ping, "window.focus": focusedReply(over) }))).toEqual(unreadable);
  }
  expect(await focusTtyWithComputerAgent("ttys003", agent({ ping, "window.focus": { ok: true } }))).toEqual(unreadable);
});
