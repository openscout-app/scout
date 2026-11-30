import { expect, test } from "bun:test";
import type { ComputerAgentCall } from "../computer-use/index.js";
import { computerAgentCan, computerAgentMethods, submitComputerAgentComposer, typeIntoTtyWithComputerAgent } from "./computer-agent-composer.js";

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
