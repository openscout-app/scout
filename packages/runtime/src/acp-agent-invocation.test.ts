import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acpPermissionModeFromEnvironment,
  acpTurnCeilingMs,
  hasLiveAcpWorker,
  idleAcpWorker,
  invokeAcpAgent,
  shutdownAcpAgentSession,
  shutdownAllAcpAgentSessions,
} from "./acp-agent-invocation.js";

import { collapseAgentNotification, type InvocationRequest, type QuestionRecord } from "@openscout/protocol";
import { agentNotificationForPermissionRequest } from "./agent-notification-builders.js";
import { permissionCardFromRequest } from "./permission-card.js";
import { BrokerPermissionService } from "./broker-permission-service.js";
import { configureManagedPermissionHandler, withManagedPermissionContext } from "./managed-permission.js";
import { warmWorkerContinuation } from "./host-launch-admission.js";

import { captureSessionMemory } from "./memory/session-bootstrap.js";
import { MemoryStore } from "./memory/store.js";

const tempPaths = new Set<string>();

test("a policy ceiling turns off a host's auto_approve, and no other mode", () => {
  const home = mkdtempSync(join(tmpdir(), "openscout-acp-mode-"));
  tempPaths.add(home);
  const previousHome = process.env.OPENSCOUT_HOME;
  process.env.OPENSCOUT_HOME = home;
  const write = (document: object) => writeFileSync(join(home, "continuation-policy.json"), JSON.stringify(document));
  try {
    expect(acpPermissionModeFromEnvironment(undefined)).toEqual({});
    expect(acpPermissionModeFromEnvironment(" auto_approve ")).toEqual({ permissionMode: "auto_approve" });
    write({ version: 1, ceiling: "silent" });
    expect(acpPermissionModeFromEnvironment("auto_approve")).toEqual({ permissionMode: "auto_approve" });
    for (const document of [{ version: 1, ceiling: "unattended" }, { version: 1, ceiling: "ask" }, { version: 2 }]) {
      write(document);
      expect(acpPermissionModeFromEnvironment("auto_approve")).toEqual({});
      expect(acpPermissionModeFromEnvironment("safe_reject")).toEqual({ permissionMode: "safe_reject" });
    }
  } finally {
    if (previousHome === undefined) delete process.env.OPENSCOUT_HOME;
    else process.env.OPENSCOUT_HOME = previousHome;
  }
});

describe("acpTurnCeilingMs", () => {
  const original = process.env.OPENSCOUT_ACP_HARD_CEILING_MS;
  const originalMax = process.env.OPENSCOUT_ACP_HARD_CEILING_MAX_MS;
  afterEach(() => {
    if (original === undefined) delete process.env.OPENSCOUT_ACP_HARD_CEILING_MS;
    else process.env.OPENSCOUT_ACP_HARD_CEILING_MS = original;
    if (originalMax === undefined) delete process.env.OPENSCOUT_ACP_HARD_CEILING_MAX_MS;
    else process.env.OPENSCOUT_ACP_HARD_CEILING_MAX_MS = originalMax;
  });

  test("defaults to 60 minutes", () => {
    delete process.env.OPENSCOUT_ACP_HARD_CEILING_MS;
    expect(acpTurnCeilingMs({})).toBe(60 * 60_000);
  });

  test("OPENSCOUT_ACP_HARD_CEILING_MS overrides the default", () => {
    process.env.OPENSCOUT_ACP_HARD_CEILING_MS = `${5 * 60_000}`;
    expect(acpTurnCeilingMs({})).toBe(5 * 60_000);
    process.env.OPENSCOUT_ACP_HARD_CEILING_MS = "not-a-number";
    expect(acpTurnCeilingMs({})).toBe(60 * 60_000);
  });

  test("a requester timeoutMs of 24 hours does not change the ceiling", () => {
    delete process.env.OPENSCOUT_ACP_HARD_CEILING_MS;
    // The requester's wait budget is not an input to the turn budget — a
    // caller willing to wait a day does not license a day-long turn.
    const options = { timeoutMs: 24 * 60 * 60_000 };
    expect(acpTurnCeilingMs(options)).toBe(60 * 60_000);
  });

  test("an explicit hardCeilingMs (invocation execution.turnBudgetMs) overrides the configured default", () => {
    delete process.env.OPENSCOUT_ACP_HARD_CEILING_MS;
    expect(acpTurnCeilingMs({ hardCeilingMs: 4 * 60 * 60_000 })).toBe(4 * 60 * 60_000);
    // An explicit budget is authoritative — it may also lower the ceiling.
    expect(acpTurnCeilingMs({ hardCeilingMs: 5 * 60_000 })).toBe(5 * 60_000);
    process.env.OPENSCOUT_ACP_HARD_CEILING_MS = `${10 * 60_000}`;
    expect(acpTurnCeilingMs({ hardCeilingMs: 4 * 60 * 60_000 })).toBe(4 * 60 * 60_000);
  });

  test("any ceiling source is clamped to the administrator maximum (default 6 h)", () => {
    delete process.env.OPENSCOUT_ACP_HARD_CEILING_MS;
    delete process.env.OPENSCOUT_ACP_HARD_CEILING_MAX_MS;
    // A budget that somehow bypasses the HTTP schema's 6 h bound is still
    // clamped at runtime — the admin maximum is independent of the schema.
    expect(acpTurnCeilingMs({ hardCeilingMs: 24 * 60 * 60_000 })).toBe(6 * 60 * 60_000);
    // So is an oversized configured default.
    process.env.OPENSCOUT_ACP_HARD_CEILING_MS = `${24 * 60 * 60_000}`;
    expect(acpTurnCeilingMs({})).toBe(6 * 60 * 60_000);
  });

  test("OPENSCOUT_ACP_HARD_CEILING_MAX_MS lowers the administrator maximum", () => {
    delete process.env.OPENSCOUT_ACP_HARD_CEILING_MS;
    process.env.OPENSCOUT_ACP_HARD_CEILING_MAX_MS = `${30 * 60_000}`;
    expect(acpTurnCeilingMs({})).toBe(30 * 60_000);
    expect(acpTurnCeilingMs({ hardCeilingMs: 4 * 60 * 60_000 })).toBe(30 * 60_000);
    process.env.OPENSCOUT_ACP_HARD_CEILING_MAX_MS = "not-a-number";
    expect(acpTurnCeilingMs({})).toBe(60 * 60_000);
  });
});

afterEach(async () => {
  await shutdownAllAcpAgentSessions();
  for (const path of tempPaths) rmSync(path, { recursive: true, force: true });
  tempPaths.clear();
});

test("returns the provider ACP session id and loads it on a follow-up invocation", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "openscout-acp-continuity-"));
  tempPaths.add(tempRoot);
  const executable = join(tempRoot, "fake-acp");
  const logPath = join(tempRoot, "methods.log");
  writeFileSync(executable, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const log = process.env.METHOD_LOG;
appendFileSync(log, "identity:" + JSON.stringify({ agent: process.env.OPENSCOUT_AGENT, managed: process.env.OPENSCOUT_MANAGED_AGENT, cwd: process.env.OPENSCOUT_SETUP_CWD }) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const message = JSON.parse(line);
  const params = message.params ?? {};
  if (message.method) appendFileSync(log, message.method + ":" + (params.sessionId ?? "") + "\\n");
  if (message.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
  } else if (message.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { sessionId: process.env.NEW_SESSION_ID ?? "provider-session-42" } }));
  } else if (message.method === "session/load") {
    console.log(JSON.stringify(process.env.FAIL_LOAD === "1"
      ? { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "session not found" } }
      : { jsonrpc: "2.0", id: message.id, result: {} }));
  } else if (message.method === "session/prompt") {
    appendFileSync(log, "input:" + JSON.stringify(params.prompt[0].text) + "\\n");
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }));
  }
}
`, "utf8");
  chmodSync(executable, 0o755);

  const env = { OPENSCOUT_MEMORY_DIR: join(tempRoot, "memory"), OPENSCOUT_MEMORY_DB: join(tempRoot, "index.sqlite") };
  const store = new MemoryStore({ env });
  const before = store.put({ scope: "operator", title: "editor", body: "old value" });
  const gone = store.put({ scope: "project:demo", title: "temporary", body: "forget me" });
  let captures = 0;
  const common = {
    captureInitialContext: () => {
      captures++;
      return captureSessionMemory({ project: "demo", crewRole: "review" }, env);
    },
    adapterType: "cursor-acp" as const,
    label: "Cursor ACP test",
    sessionId: "scout-session",
    poolKey: "endpoint-cursor",
    cwd: tempRoot,
    prompt: "hello",
    adapterOptions: {
      command: executable,
      args: [],
      env: { METHOD_LOG: logPath },
      requireAuth: false,
      startupTimeoutMs: 2_000,
      requestTimeoutMs: 2_000,
    },
  };
  const originalEnv = process.env.METHOD_LOG;
  process.env.METHOD_LOG = logPath;
  try {
    const first = await invokeAcpAgent(common);
    expect(first.sessionId).toBe("provider-session-42");
    const identity = JSON.parse(readFileSync(logPath, "utf8").split("\n").find(line => line.startsWith("identity:"))!.slice("identity:".length));
    expect(identity).toEqual({ agent: common.sessionId, managed: "1", cwd: tempRoot });

    // A changed fingerprint would normally close the old client. Admission
    // refusal must precede that close, so the original session stays usable.
    let reservations = 0;
    const refuse = async () => { reservations++; throw new Error("pressure hold"); };
    expect(await hasLiveAcpWorker(common.poolKey)).toBe(true);
    await expect(warmWorkerContinuation.run({ endpointId: common.poolKey, reserve: refuse }, async () => {
      await invokeAcpAgent({ ...common, adapterOptions: { ...common.adapterOptions, model: "changed" } });
    })).rejects.toThrow("pressure hold");
    expect(reservations).toBe(1);

    store.supersede(before.id, { title: "editor", body: "new value" });
    store.forget(gone.id);
    store.put({ scope: "role:review", title: "review", body: "new advice" });
    const second = await invokeAcpAgent({ ...common, prompt: "hello again" });
    expect(second.sessionId).toBe("provider-session-42");
    let log = readFileSync(logPath, "utf8");
    expect(log.match(/initialize:/g)).toHaveLength(1);
    expect(log.match(/session\/prompt:/g)).toHaveLength(2);
    expect(log).not.toContain("session/load:");

    const sleep = await idleAcpWorker(common.poolKey, first.sessionId);
    expect(sleep).toBeDefined();
    expect(await sleep!(() => false)).toBe(false);
    expect(await sleep!(() => true)).toBe(true);
    expect(await hasLiveAcpWorker(common.poolKey)).toBe(false);
    const resumed = await invokeAcpAgent({ ...common, resumeSessionId: first.sessionId });
    expect(resumed.sessionId).toBe("provider-session-42");
    expect(captures).toBe(1);

    await shutdownAcpAgentSession({
      adapterType: "cursor-acp",
      sessionId: common.sessionId,
      poolKey: common.poolKey,
    });

    process.env.FAIL_LOAD = "1";
    process.env.NEW_SESSION_ID = "provider-session-43";
    const recovered = await invokeAcpAgent({ ...common, resumeSessionId: first.sessionId });
    expect(recovered.sessionId).toBe("provider-session-43");
    expect(recovered.metadata?.providerMeta).toMatchObject({
      acp: {
        sessionRecovery: {
          requestedSessionId: "provider-session-42",
          outcome: "new_session",
        },
      },
    });
    log = readFileSync(logPath, "utf8");
    expect(log).toContain("session/load:provider-session-42");
    expect(captures).toBe(2);
    const inputs = log.split("\n").filter(line => line.startsWith("input:")).map(line => JSON.parse(line.slice(6)));
    expect(inputs[0]).toContain("old value");
    expect(inputs[0]).toContain("forget me");
    expect(inputs[0]).not.toContain("new advice");
    expect(inputs.slice(1, 3)).toEqual(["hello again", "hello"]);
    expect(inputs[3]).toContain("new value");
    expect(inputs[3]).toContain("new advice");
    expect(inputs[3]).not.toContain("forget me");
    expect(inputs[3]).not.toContain("old value");
  } finally {
    store.close();
    delete process.env.FAIL_LOAD;
    delete process.env.NEW_SESSION_ID;
    if (originalEnv === undefined) delete process.env.METHOD_LOG;
    else process.env.METHOD_LOG = originalEnv;
  }
});

test("reports the provider ACP session id while the turn is still running", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "openscout-acp-native-early-"));
  tempPaths.add(tempRoot);
  const executable = join(tempRoot, "fake-acp");
  const releasePath = join(tempRoot, "release");
  // The prompt never answers until the release file exists, and only the
  // onNativeSession callback writes it. So the turn can finish only if the
  // native id was reported mid-turn, before any prompt result.
  writeFileSync(executable, `#!/usr/bin/env bun
import { existsSync } from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } }));
  } else if (message.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { sessionId: "grok-native-7" } }));
  } else if (message.method === "session/prompt") {
    while (!existsSync(${JSON.stringify(releasePath)})) await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }));
  }
}
`, "utf8");
  chmodSync(executable, 0o755);

  const reported: string[] = [];
  const result = await invokeAcpAgent({
    adapterType: "cursor-acp",
    label: "ACP early identity test",
    sessionId: "scout-session-early",
    poolKey: "endpoint-early",
    cwd: tempRoot,
    prompt: "long task",
    adapterOptions: {
      command: executable,
      args: [],
      requireAuth: false,
      startupTimeoutMs: 2_000,
      requestTimeoutMs: 5_000,
    },
    onNativeSession: (nativeSessionId) => {
      reported.push(nativeSessionId);
      writeFileSync(releasePath, "go", "utf8");
    },
  });

  expect(reported).toEqual(["grok-native-7"]);
  expect(result.sessionId).toBe("grok-native-7");
  expect(result.output).toBe("done");
}, 15_000);

test("routes interactive ACP permissions through policy before notifying the operator", async () => {
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openscout-acp-policy-")));
  tempPaths.add(tempRoot);
  const executable = join(tempRoot, "fake-acp");
  const project = join(tempRoot, "project");
  const path = join(project, "README.md");
  const outside = join(tempRoot, "outside.md");
  mkdirSync(project);
  writeFileSync(path, "inside");
  writeFileSync(outside, "outside");
  symlinkSync(outside, join(project, "alias.md"));
  writeFileSync(executable, `#!/usr/bin/env bun
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let prompt;
function send(payload) { console.log(JSON.stringify({ jsonrpc: "2.0", ...payload })); }
for await (const line of rl) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") send({ id, result: { sessionId: "provider-session" } });
  if (method === "session/prompt") {
    prompt = id;
    const toolCall = JSON.parse(params.prompt[0].text);
    send({ id: "permission", method: "session/request_permission", params: {
      sessionId: params.sessionId, toolCall: { ...toolCall, toolCallId: String(id) },
      options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "deny" }],
    } });
  }
  if (id === "permission") {
    send({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: result.outcome.optionId ?? "cancelled" } } } });
    send({ id: prompt, result: { stopReason: "end_turn" } });
  }
}
`);
  chmodSync(executable, 0o755);

  const records = new Map<string, QuestionRecord>();
  const notifications: ReturnType<typeof agentNotificationForPermissionRequest>[] = [];
  const service = new BrokerPermissionService({
    operatorId: "operator", nodeId: "node", createId: () => `permission-${records.size}`,
    record: async record => { records.set(record.id, record); },
    read: id => records.get(id), requests: () => [...records.values()], flight: () => undefined,
    localInvocation: () => true, reattach: async () => ({ sessionOpen: false }),
    transition: async () => {},
    // Deliberately permissive: a non-matching ACP request must not fall back
    // to interpreting the card text as a separate permission dialog.
    supervisor: () => ({ act: "continue", reason: "dialog", risk: "workspace", grant: "dialog" }),
    notify: (_, record, prompt) => {
      notifications.push(agentNotificationForPermissionRequest({
        requestId: record.id, createdAt: record.createdAt, agentId: "agent", agentName: "Reviewer",
        text: prompt.text, view: prompt.view, agentHarness: prompt.harness, conversationId: record.conversationId,
      }));
      void service.decide(record.id, prompt.version, "deny");
    },
    sleep: () => Bun.sleep(1),
  });
  const previousHome = process.env.OPENSCOUT_HOME;
  process.env.OPENSCOUT_HOME = tempRoot;
  configureManagedPermissionHandler((invocation, prompt) => service.wait(invocation, prompt));
  const run = (toolCall: object, permissionMode = "interactive") => withManagedPermissionContext(
    { id: "inv", targetAgentId: "agent", conversationId: "chn-test" } as InvocationRequest,
    () => invokeAcpAgent({
      adapterType: "cursor-acp", label: "ACP test", sessionId: "scout-acp-policy", cwd: project,
      prompt: JSON.stringify(toolCall),
      adapterOptions: { command: executable, args: [], requireAuth: false, permissionMode, requestTimeoutMs: 2_000 },
    }),
  );
  const read = { kind: "read", title: "view_file", rawInput: { TargetFile: path }, locations: [{ path }] };
  const setGrants = (grants: unknown[]) => writeFileSync(join(tempRoot, "continuation-policy.json"),
    JSON.stringify({ version: 1, grants }));
  try {
    setGrants([{ scope: "project", path: tempRoot, level: "workspace" }]);
    expect((await run(read)).output).toBe("allow");
    expect((await run({ kind: "read", locations: [{ path }] })).output).toBe("allow");
    expect(notifications).toEqual([]);
    expect(records.get("permission-0")).toMatchObject({
      state: "closed", answer: "once", answeredById: "permission-supervisor",
      metadata: { permissionActuation: {
        reason: "workspace continues workspace", grant: `project:${tempRoot}`, risk: "workspace",
      } },
    });
    for (const call of [
      { ...read, rawInput: { TargetFile: outside }, locations: [{ path: outside }] },
      { ...read, locations: [{ path }, { path: outside }] },
      { ...read, rawInput: { TargetFile: "alias.md" }, locations: [] },
      { ...read, title: "unknown_tool" },
      { kind: "read", title: "view_file" },
      { kind: "execute", title: "run_command", rawInput: { CommandLine: "rm -rf dist" } },
    ]) expect((await run(call)).output).toBe("deny");
    // The escalated read outside the workspace says what, which file, where and why.
    const outsideAsk = [...records.values()].find(record => record.summary?.includes("outside.md"));
    expect(outsideAsk?.summary).toStartWith("ACP test asks permission: Read a file: ");
    expect(outsideAsk?.summary).toEndWith(
      "outside.md\nThe file is outside the workspace.\nWhy Scout asks: file path leaves the granted project.");
    setGrants([]);
    expect((await run(read)).output).toBe("deny");
    // Every one of them reached the operator, `rm -rf dist` included: Scout holds it and refuses nothing itself.
    expect(notifications).toHaveLength(7);

    // An ACP title can name the file without proving what the operation does.
    // It must remain interactive even under a workspace grant.
    setGrants([{ scope: "project", path: tempRoot, level: "workspace" }]);
    expect((await run({ title: "File src/core.test.ts", rawInput: { content: "private draft" } })).output).toBe("deny");
    const push = notifications.at(-1)!;
    expect(push.route).toMatchObject({ open: "inbox", requestId: push.itemId, conversationId: "chn-test" });
    expect(collapseAgentNotification(push)).toMatchObject({ title: "Allow file access", body: "ACP test · src/core.test.ts" });
    const request = records.get(push.itemId)!;
    expect(request.metadata?.permissionRequest).not.toHaveProperty("native");
    expect(request.metadata?.permissionRequest).toMatchObject({
      sessionId: "scout-acp-policy", harnessSessionId: "provider-session",
    });
    expect(permissionCardFromRequest(request, { harness: "codex" })).toMatchObject({
      action: { summary: "File access", target: "src/core.test.ts" }, where: { harness: "cursor" },
    });
    expect(JSON.stringify([request.metadata, push])).not.toContain("private draft");

    expect((await run(read, "auto_approve")).output).toBe("allow");
    expect((await run(read, "safe_reject")).output).toBe("deny");
    expect(records.size).toBe(10);
  } finally {
    configureManagedPermissionHandler(undefined);
    if (previousHome === undefined) delete process.env.OPENSCOUT_HOME;
    else process.env.OPENSCOUT_HOME = previousHome;
  }
});

test("acpPermissionTool parses human-titled execute calls and invokeAcpAgent forwards allow_always", async () => {
  const { acpPermissionTool } = await import("./acp-permission-tool.js");
  const { invokeAntigravityAcpAgent } = await import("./acp-agent-invocation.js");
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openscout-acp-always-")));
  tempPaths.add(tempRoot);
  const project = join(tempRoot, "project");
  const inside = join(project, "README.md");
  const outside = join(tempRoot, "outside.md");
  mkdirSync(project);
  writeFileSync(inside, "hi");
  writeFileSync(outside, "nope");

  // Antigravity ACP puts the command in `title` and `kind: "execute"`, not literal "run_command".
  expect(await acpPermissionTool(project, {
    kind: "execute",
    title: 'rg -n "foo" packages/',
    rawInput: { CommandLine: 'rg -n "foo" packages/' },
    locations: [{ path: inside }],
    offersAllowOnce: true,
  })).toEqual({
    projectRoot: project,
    cwd: project,
    toolName: "run_command",
    toolInput: { command: 'rg -n "foo" packages/' },
  });

  // Outside locations or BypassSandbox: true are still rejected.
  expect(await acpPermissionTool(project, {
    kind: "execute",
    title: "rg foo",
    rawInput: { CommandLine: "rg foo" },
    locations: [{ path: outside }],
    offersAllowOnce: true,
  })).toBeUndefined();
  expect(await acpPermissionTool(project, {
    kind: "execute",
    title: "rg foo",
    rawInput: { CommandLine: "rg foo", BypassSandbox: true },
    offersAllowOnce: true,
  })).toBeUndefined();

  // Interactive ACP harness offering allow_always surfaces "project" ("Always allow")
  // and delivers the harness's allow_always optionId when chosen. Antigravity asks the
  // same way unless the host opts into auto_approve.
  const executable = join(tempRoot, "fake-acp-always");
  writeFileSync(executable, `#!/usr/bin/env bun
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let prompt;
function send(payload) { console.log(JSON.stringify({ jsonrpc: "2.0", ...payload })); }
for await (const line of rl) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") send({ id, result: { sessionId: "provider-session-always" } });
  if (method === "session/prompt") {
    prompt = id;
    send({ id: "perm", method: "session/request_permission", params: {
      sessionId: params.sessionId,
      toolCall: { toolCallId: String(id), kind: "execute", title: 'rg -n "foo" packages/', rawInput: { CommandLine: 'rg -n "foo" packages/' } },
      options: [
        { kind: "allow_once", optionId: "allow-once" },
        { kind: "allow_always", optionId: "allow-always" },
        { kind: "reject_once", optionId: "deny-once" },
      ],
    } });
  }
  if (id === "perm") {
    send({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: result.outcome.optionId ?? "cancelled" } } } });
    send({ id: prompt, result: { stopReason: "end_turn" } });
  }
}
`);
  chmodSync(executable, 0o755);

  let seenDecisions: string[] = [];
  configureManagedPermissionHandler(async (_invocation, prompt) => {
    seenDecisions = [...prompt.decisions];
    await prompt.answer("project");
  });
  try {
    const interactive = await withManagedPermissionContext(
      { id: "inv-always", targetAgentId: "agent", conversationId: "chn-always" } as InvocationRequest,
      () => invokeAcpAgent({
        adapterType: "grok-acp",
        label: "ACP always test",
        sessionId: "scout-acp-always-1",
        cwd: project,
        prompt: "search",
        adapterOptions: { command: executable, args: [], requireAuth: false, permissionMode: "interactive", requestTimeoutMs: 2_000 },
      }),
    );
    expect(seenDecisions).toEqual(["once", "project", "deny"]);
    expect(interactive.output).toBe("allow-always");

    // Antigravity ACP sends what agy asks about to Scout, not an automatic allow.
    seenDecisions = [];
    const agy = await withManagedPermissionContext(
      { id: "inv-agy", targetAgentId: "agent", conversationId: "chn-agy" } as InvocationRequest,
      () => invokeAntigravityAcpAgent({
        sessionId: "scout-agy-auto-1",
        cwd: project,
        prompt: "search",
        adapterOptions: { command: executable, args: [], requireAuth: false, requestTimeoutMs: 2_000 },
      }),
    );
    expect(seenDecisions).toEqual(["once", "project", "deny"]);
    expect(agy.output).toBe("allow-always");

    // A host that opts into auto_approve still gets it.
    seenDecisions = [];
    const previous = process.env.OPENSCOUT_ANTIGRAVITY_PERMISSION_MODE;
    process.env.OPENSCOUT_ANTIGRAVITY_PERMISSION_MODE = "auto_approve";
    try {
      const opted = await withManagedPermissionContext(
        { id: "inv-agy-opt", targetAgentId: "agent", conversationId: "chn-agy-opt" } as InvocationRequest,
        () => invokeAntigravityAcpAgent({
          sessionId: "scout-agy-auto-2",
          cwd: project,
          prompt: "search",
          adapterOptions: { command: executable, args: [], requireAuth: false, requestTimeoutMs: 2_000 },
        }),
      );
      expect(seenDecisions).toEqual([]);
      expect(opted.output).toBe("allow-once");
    } finally {
      if (previous === undefined) delete process.env.OPENSCOUT_ANTIGRAVITY_PERMISSION_MODE;
      else process.env.OPENSCOUT_ANTIGRAVITY_PERMISSION_MODE = previous;
    }
  } finally {
    configureManagedPermissionHandler(undefined);
  }
// Each Antigravity turn is held 2.5 s for a wake that follows end_turn.
}, 15_000);
