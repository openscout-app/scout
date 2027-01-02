import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import { assertValidCollaborationRecord, type QuestionRecord } from "@openscout/protocol";

import { BrokerPermissionService, PermissionDeliveryUnconfirmedError, PermissionRequestEndedError } from "./broker-permission-service.js";
import { claudeProjectDirectoryForCwd, type ClaudeSessionRecord } from "./claude-session-records.js";
import { decideNativeToolSupervisor } from "./permission-supervisor.js";
import { nativePermissionContext, describeNativePermission, nativePermissionDisplay, nativePermissionView, NativePermissionAskError, NativePermissionRequests, nativeAllowRuleUpdates } from "./native-permission.js";

function session(overrides: Partial<ClaudeSessionRecord> = {}): ClaudeSessionRecord {
  return {
    pid: 4242, sessionId: "0f10496b-1111-2222-3333-444455556666", cwd: "/tmp/project", startedAt: 1, procStart: "Sat Nov  7 10:00:00 2026",
    kind: "interactive", entrypoint: "cli", version: "2.1.0", tmux: null, name: null, nameSource: null,
    status: "waiting", statusUpdatedAt: 2, waitingFor: "permission prompt", recordPath: "/sessions/4242.json", ...overrides,
  };
}

const ask = {
  harness: "claude" as const, sessionId: "0f10496b-1111-2222-3333-444455556666", cwd: "/tmp/project",
  toolName: "Bash", toolInput: { command: "rm -rf dist", description: "Remove the build output" },
};

function harness(options: {
  records?: ClaudeSessionRecord[];
  launchedByScout?: boolean;
  leaseMs?: number;
  deliveryTimeoutMs?: number;
  supervisor?: Parameters<typeof NativePermissionRequests.prototype.open>[0] extends never
    ? never
    : ConstructorParameters<typeof NativePermissionRequests>[0]["supervisor"];
  onSupervisorDecision?: ConstructorParameters<typeof NativePermissionRequests>[0]["onSupervisorDecision"];
  reviewAutoContinue?: ConstructorParameters<typeof NativePermissionRequests>[0]["reviewAutoContinue"];
  notifyQuestion?: ConstructorParameters<typeof NativePermissionRequests>[0]["notifyQuestion"];
} = {}) {
  const records = new Map<string, QuestionRecord>();
  let ids = 0;
  const service = new BrokerPermissionService({
    operatorId: "operator", nodeId: "node", createId: () => `permission-${++ids}`,
    record: async (record) => { assertValidCollaborationRecord(record); records.set(record.id, record); },
    read: (id) => records.get(id), requests: () => [...records.values()], flight: () => undefined,
    localInvocation: () => false, reattach: async () => ({ sessionOpen: false }),
    transition: async () => undefined, notify: () => undefined, sleep: async () => undefined,
  });
  let registry: ClaudeSessionRecord | null = (options.records ?? [session()])[0] ?? null;
  const notified: string[] = [];
  const views: unknown[] = [];
  const watched: string[] = [];
  let unwatched = 0;
  const native = new NativePermissionRequests({
    permissions: service, directory: "/sessions",
    readRecords: async () => options.records ?? [session()],
    readRecord: async () => registry,
    watch: (directory) => { watched.push(directory); return () => { unwatched++; }; },
    launchedByScout: async () => options.launchedByScout ?? false,
    ...(options.supervisor ? { supervisor: options.supervisor } : {}),
    ...(options.onSupervisorDecision ? { onSupervisorDecision: options.onSupervisorDecision } : {}),
    ...(options.reviewAutoContinue ? { reviewAutoContinue: options.reviewAutoContinue } : {}),
    ...(options.notifyQuestion ? { notifyQuestion: options.notifyQuestion } : {}),
    notify: ({ requestId, view }) => { notified.push(requestId); views.push(view); },
    leaseMs: options.leaseMs ?? 60_000, deliveryTimeoutMs: options.deliveryTimeoutMs ?? 1_000,
  });
  return {
    service, native, records, notified, views, watched, unwatched: () => unwatched,
    /** Claude Code rewrites the session's registry file. */
    registry: async (next: ClaudeSessionRecord | null) => { registry = next; await native.registryChanged("4242.json"); },
  };
}

async function opened(h: ReturnType<typeof harness>): Promise<string> {
  const result = await h.native.open(ask);
  if (!("requestId" in result)) throw new Error(`skipped: ${result.skipped}`);
  return result.requestId;
}

describe("native session permission requests", () => {
  test("a native dialog opens one request to the operator, with what the session wants to do", async () => {
    const h = harness();
    const id = await opened(h);
    const record = h.records.get(id)!;
    expect(record).toMatchObject({
      state: "open", ownerId: "operator", nextMoveOwnerId: "operator", createdById: `native:claude:${ask.sessionId}`,
      summary: "Run a command:\nrm -rf dist\n\nRemove the build output",
      metadata: { permissionRequest: { sessionId: ask.sessionId, projectRoot: "/tmp/project", nodeId: "node", decisions: ["once", "deny"],
        native: { harness: "claude", pid: 4242, tool: "Bash" } } },
    });
    expect(record.conversationId).toBeUndefined();
    expect(h.notified).toEqual([id]);
    expect(h.watched).toEqual(["/sessions"]);
  });

  test.each([["once", "allow"], ["deny", "deny"]] as const)("deciding %s on the board hands %s to the hook and closes the request", async (decision, behavior) => {
    const h = harness();
    const id = await opened(h);
    const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
    const poll = h.native.wait(id, 5_000);
    const decided = h.service.decide(id, version, decision);
    expect(await poll).toEqual({ state: "decided", decision: behavior });
    await decided;
    expect(h.records.get(id)).toMatchObject({ state: "closed", answer: decision });
    // Claude Code applies the decision and the session moves on; nothing else happens.
    await h.registry(session({ status: "busy" }));
    expect(h.records.get(id)).toMatchObject({ state: "closed", answer: decision });
    await expect(h.service.decide(id, version, decision)).rejects.toThrow(PermissionRequestEndedError);
  });

  test("Claude Code's persistent allow rule becomes Allow always, and goes back to the hook only on that decision", async () => {
    const h = harness();
    const suggestions = [
      { type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "Bash", ruleContent: "rm -rf dist" }] },
      { type: "setMode", mode: "bypassPermissions", destination: "session" },
    ];
    const result = await h.native.open({ ...ask, suggestions });
    if (!("requestId" in result)) throw new Error("skipped");
    const id = result.requestId;
    const request = h.records.get(id)!.metadata!.permissionRequest as { version: string; decisions: string[]; decisionLabels: unknown; native: { alwaysRules?: string[]; rulePreview?: string[] } };
    expect(request.decisions).toEqual(["once", "project", "deny"]);
    expect(request.decisionLabels).toEqual({ project: "Save project rule" });
    expect(request.native.alwaysRules).toEqual(["Bash(rm -rf dist)"]);
    expect(request.native.rulePreview).toEqual(["Local project settings · Bash(rm -rf dist)"]);
    const poll = h.native.wait(id, 5_000);
    const decided = h.service.decide(id, request.version, "project");
    expect(await poll).toEqual({ state: "decided", decision: "allow", updatedPermissions: [suggestions[0]] });
    await decided;
  });

  test("Allow once never carries the rule, and a dialog with no persistent rule offers no Allow always", async () => {
    const h = harness();
    const result = await h.native.open({ ...ask, suggestions: [{ type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "Bash" }] }] });
    if (!("requestId" in result)) throw new Error("skipped");
    const version = (h.records.get(result.requestId)!.metadata!.permissionRequest as { version: string }).version;
    const poll = h.native.wait(result.requestId, 5_000);
    const decided = h.service.decide(result.requestId, version, "once");
    expect(await poll).toEqual({ state: "decided", decision: "allow" });
    await decided;
    const plain = await h.native.open({ ...ask, suggestions: [{ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash" }] }] });
    if (!("requestId" in plain)) throw new Error("skipped");
    expect((h.records.get(plain.requestId)!.metadata!.permissionRequest as { decisions: string[] }).decisions).toEqual(["once", "deny"]);
  });

  test("only persistent addRules allow entries are kept, rebuilt from known fields", () => {
    expect(nativeAllowRuleUpdates([
      { type: "setMode", mode: "bypassPermissions", destination: "userSettings" },
      { type: "addRules", behavior: "deny", destination: "localSettings", rules: [{ toolName: "Bash" }] },
      { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash" }] },
      { type: "addDirectories", directories: ["/"], destination: "localSettings" },
      { type: "addRules", behavior: "allow", destination: "projectSettings", rules: [{ toolName: "Read", extra: true }, { toolName: 7 }] },
      "junk",
    ])).toEqual([{ type: "addRules", behavior: "allow", destination: "projectSettings", rules: [{ toolName: "Read" }] }]);
    expect(nativeAllowRuleUpdates(undefined)).toEqual([]);
  });

  test("a dialog answered in the session ends the request, and the hook stands down", async () => {
    const h = harness();
    const id = await opened(h);
    const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
    const poll = h.native.wait(id, 5_000);
    await h.registry(session({ status: "waiting" }));
    expect(h.records.get(id)?.state).toBe("open");
    await h.registry(session({ status: "busy", waitingFor: null }));
    expect(await poll).toEqual({ state: "ended", reason: "Answered in the session." });
    expect(h.records.get(id)).toMatchObject({ state: "closed", answer: "Answered in the session." });
    await expect(h.service.decide(id, version, "once")).rejects.toThrow(PermissionRequestEndedError);
  });

  test("a session that ends, or is replaced by another process, ends its request", async () => {
    for (const next of [null, session({ pid: 4242, procStart: "Sat Nov  7 11:00:00 2026" })]) {
      const h = harness();
      const id = await opened(h);
      await h.registry(next);
      expect(await h.native.wait(id, 0)).toEqual({ state: "ended", reason: "The session ended." });
      expect(h.records.get(id)?.state).toBe("closed");
    }
  });

  test("a hook that stops polling lets its request lapse", async () => {
    const h = harness({ leaseMs: 5 });
    const id = await opened(h);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.records.get(id)).toMatchObject({ state: "closed", answer: "Permission hook lease expired before a decision." });
  });

  test("a decision the hook never takes is reported unconfirmed, never delivered later", async () => {
    const h = harness({ deliveryTimeoutMs: 10 });
    const id = await opened(h);
    const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
    await expect(h.service.decide(id, version, "once")).rejects.toThrow(PermissionDeliveryUnconfirmedError);
    expect(h.records.get(id)?.state).toBe("declined");
  });

  test("a delivered decision clears its delivery timer instead of holding it for the full delay", async () => {
    const deliveryDelayMs = 7_777;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const deliveryTimers = new Set<unknown>();
    const cleared = new Set<unknown>();
    globalThis.setTimeout = ((handler: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      const timer = realSetTimeout(handler, delay, ...args);
      if (delay === deliveryDelayMs) deliveryTimers.add(timer);
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer?: Parameters<typeof clearTimeout>[0]) => {
      cleared.add(timer);
      realClearTimeout(timer);
    }) as typeof clearTimeout;
    try {
      const h = harness({ deliveryTimeoutMs: deliveryDelayMs });
      const id = await opened(h);
      const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
      const poll = h.native.wait(id, 5_000);
      await h.service.decide(id, version, "once");
      expect(await poll).toEqual({ state: "decided", decision: "allow" });
      expect(deliveryTimers.size).toBe(1);
      for (const timer of deliveryTimers) expect(cleared.has(timer)).toBe(true);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });

  test("a dialog answered in the session before the hook takes a board decision is never answered twice", async () => {
    const h = harness();
    const id = await opened(h);
    const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
    const decided = h.service.decide(id, version, "once");
    await h.registry(session({ status: "busy" }));
    expect(await h.native.wait(id, 0)).toEqual({ state: "ended", reason: "Answered in the session." });
    await expect(decided).rejects.toThrow(PermissionDeliveryUnconfirmedError);
  });

  test("Scout's own sessions and unknown sessions raise nothing here", async () => {
    const managed = harness({ launchedByScout: true });
    expect(await managed.native.open(ask)).toEqual({ skipped: "scout_managed" });
    const unknown = harness({ records: [] });
    expect(await unknown.native.open(ask)).toEqual({ skipped: "no_live_session" });
    expect(managed.records.size + unknown.records.size).toBe(0);
    expect(managed.notified.length + unknown.notified.length).toBe(0);
  });

  test("an ask without a session, a project or a tool is refused", async () => {
    const h = harness();
    for (const bad of [{ ...ask, harness: "codex" }, { ...ask, sessionId: "../x" }, { ...ask, cwd: "relative" }, { ...ask, toolName: "" }]) {
      await expect(h.native.open(bad as typeof ask)).rejects.toThrow(NativePermissionAskError);
    }
  });

  test("the watcher stops once nothing is waiting, and a poll after the end reads it as ended", async () => {
    const h = harness();
    const id = await opened(h);
    await h.registry(null);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(h.unwatched()).toBe(1);
    expect(await h.native.wait(id, 0)).toEqual({ state: "ended", reason: "Nothing waits on this request.", unknown: true });
  });

  test("the board text reads like the dialog", () => {
    expect(describeNativePermission({ toolName: "Edit", toolInput: { file_path: "/tmp/project/a.ts" } })).toBe("Edit /tmp/project/a.ts");
    expect(describeNativePermission({ toolName: "WebFetch", toolInput: { url: "https://example.com" } })).toBe("Fetch https://example.com");
    expect(describeNativePermission({ toolName: "mcp__scout__ask", toolInput: { to: "a", body: "line one\nline two", n: 2, empty: "" } })).toBe("Use ask from scout\nto: a\nbody: line one line two\nn: 2");
    expect(describeNativePermission({ toolName: "Bash", toolInput: { command: "x".repeat(5_000) } }).length).toBe(2_000);
    expect(describeNativePermission({ toolName: "Edit", toolInput: {} })).toBe("Edit a file");
  });

  const question = {
    toolName: "AskUserQuestion",
    toolInput: { questions: [{ question: "Which of these should I delete?", header: "Delete", multiSelect: true, options: [
      { label: "Old build scratch (1.4G)", description: "A SwiftPM scratch build, untouched since Nov 5." },
      { label: "Old screenshots (494M)" },
      { description: "no label" },
    ] }] },
  };

  test("a question it wants to ask reads as the question and its answers, not its JSON", () => {
    expect(describeNativePermission(question)).toBe([
      "Ask you a question:", "", "Which of these should I delete?",
      "- Old build scratch (1.4G): A SwiftPM scratch build, untouched since Nov 5.", "- Old screenshots (494M)",
    ].join("\n"));
    expect(nativePermissionDisplay(question)).toEqual({
      action: "Ask you a question",
      questions: [{ header: "Delete", question: "Which of these should I delete?", options: [
        { label: "Old build scratch (1.4G)", description: "A SwiftPM scratch build, untouched since Nov 5." },
        { label: "Old screenshots (494M)" },
      ] }],
    });
    // No question in it: shown as its fields, like any other tool.
    expect(nativePermissionDisplay({ toolName: "AskUserQuestion", toolInput: { questions: [] } })).toEqual({ action: "Use AskUserQuestion" });
  });

  test("the lock screen gets a view from the display, never a parse of the text", () => {
    expect(nativePermissionView(ask)).toEqual({ view: "turn.approve.command", command: "rm -rf dist", why: "Remove the build output" });
    expect(nativePermissionView({ toolName: "Edit", toolInput: { file_path: "/tmp/a.ts" } }))
      .toEqual({ view: "turn.approve.edit", files: [{ path: "/tmp/a.ts", added: 0, removed: 0 }] });
    expect(nativePermissionView(question)).toEqual({
      view: "turn.question.choice", question: "Which of these should I delete?", context: "Delete",
      options: ["Old build scratch (1.4G)", "Old screenshots (494M)"],
    });
    expect(nativePermissionView({ toolName: "WebFetch", toolInput: { url: "https://example.com" } }))
      .toEqual({ view: "turn.approve.tool", tool: "WebFetch", summary: "https://example.com" });
    expect(nativePermissionView({ toolName: "mcp__scout__ask", toolInput: { to: "a" } }))
      .toEqual({ view: "turn.approve.tool", tool: "ask from scout", summary: "to: a" });
  });

  test("the request carries the display laid out, bounded", async () => {
    expect(nativePermissionDisplay(ask)).toEqual({ action: "Run a command", command: "rm -rf dist", note: "Remove the build output" });
    expect(nativePermissionDisplay({ toolName: "WebSearch", toolInput: { query: "bun test" } })).toEqual({ action: "Search the web", target: "bun test" });
    const wide = nativePermissionDisplay({ toolName: "Thing", toolInput: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, "v".repeat(500)])) });
    expect(wide.fields).toHaveLength(8);
    expect(wide.fields![0]!.value.length).toBe(200);
    const h = harness();
    const id = await opened(h);
    expect((h.records.get(id)!.metadata!.permissionRequest as { native: { display: unknown } }).native.display)
      .toEqual({ action: "Run a command", command: "rm -rf dist", note: "Remove the build output" });
  });
});

test("hook transcript path is constrained to projects, its session filename, and real symlink target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-context-"));
  const root = join(dir, "projects");
  const path = join(root, "project", `${ask.sessionId}.jsonl`);
  const fixture = [
    { type: "user", message: { content: "Create an isolated workspace." } },
    { type: "assistant", timestamp: "2026-11-01T00:00:00Z", message: { content: [{ type: "text", text: "I will create a worktree before making changes." }, { type: "tool_use", id: "tool-one", name: "EnterWorktree", input: {} }] } },
  ].map(line => JSON.stringify(line)).join("\n");
  try {
    await mkdir(join(root, "project"), { recursive: true });
    await writeFile(path, fixture);
    const hookAsk = { ...ask, toolName: "EnterWorktree", cwd: "/different/worktree", transcriptPath: path };
    const record = { cwd: null };
    expect(await nativePermissionContext(hookAsk, record, root)).toEqual({
      text: "I will create a worktree before making changes.", source: "assistant", at: Date.parse("2026-11-01T00:00:00Z"),
    });
    expect(await nativePermissionContext({ ...hookAsk, toolName: "Bash" }, record, root)).toBeNull();
    const outside = join(dir, `${ask.sessionId}.jsonl`);
    await writeFile(outside, fixture);
    expect(await nativePermissionContext({ ...hookAsk, transcriptPath: outside }, record, root)).toBeNull();
    await rm(path);
    await symlink(outside, path);
    expect(await nativePermissionContext(hookAsk, record, root)).toBeNull();
    expect(nativePermissionView(hookAsk, "Creating an isolated workspace.")).toMatchObject({ view: "turn.approve.tool", why: "Creating an isolated workspace." });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("open stores hook-time context from registry cwd even after the hook cwd moved", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-context-registry-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const h = harness({ records: [session({ cwd: "/workspace/original" })] });
  try {
    process.env.CLAUDE_CONFIG_DIR = dir;
    const project = claudeProjectDirectoryForCwd("/workspace/original");
    await mkdir(project, { recursive: true });
    // Hook-boundary fixture: both lines are on disk before open is called.
    await writeFile(join(project, `${ask.sessionId}.jsonl`), [
      { type: "user", message: { content: "Clean the build." } },
      { type: "assistant", message: { content: [{ type: "text", text: "Removing the old build before testing." }, { type: "tool_use", id: "pending", name: "Bash", input: ask.toolInput }] } },
    ].map(line => JSON.stringify(line)).join("\n"));
    const opened = await h.native.open({ ...ask, cwd: "/workspace/moved", transcriptPath: "/outside/invented-session.jsonl" });
    if (!("requestId" in opened)) throw new Error("Expected an open permission");
    expect(h.records.get(opened.requestId)?.metadata?.permissionRequest).toMatchObject({
      sessionId: ask.sessionId,
      native: { context: { text: "Removing the old build before testing.", source: "assistant", at: null } },
    });
  } finally {
    await h.native.close();
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy Antigravity PreToolUse requests always defer before policy, even with escalate set", async () => {
  const policy = {
    allowModel: false,
    grants: [{ scope: "project" as const, path: "/tmp/project", level: "workspace" as const }],
  };
  let supervisorCalls = 0;
  const h = harness({
    supervisor: (req) => {
      supervisorCalls++;
      return decideNativeToolSupervisor({
        projectRoot: req.cwd,
        cwd: req.cwd,
        toolName: req.toolName,
        toolInput: req.toolInput,
      }, policy);
    },
  });
  try {
    // 1. Non-escalating call short-circuits cleanly before supervisor (zero supervisor evaluations).
    const skippedInProject = await h.native.open({
      harness: "antigravity",
      sessionId: "agy-session-1",
      cwd: "/tmp/project",
      toolName: "run_command",
      toolInput: { CommandLine: "bun test" },
      escalate: false,
    });
    expect(skippedInProject).toEqual({ skipped: "no_escalation" });

    const skippedOutside = await h.native.open({
      harness: "antigravity",
      sessionId: "agy-session-1",
      cwd: "/tmp/other",
      toolName: "run_command",
      toolInput: { CommandLine: "bun test" },
      escalate: false,
    });
    expect(skippedOutside).toEqual({ skipped: "no_escalation" });
    expect(supervisorCalls).toBe(0);
    expect(h.notified).toEqual([]);

    // A sandbox override covered by policy is still only a pre-tool event.
    const auto = await h.native.open({
      harness: "antigravity",
      sessionId: "agy-session-1",
      cwd: "/tmp/project",
      toolName: "run_command",
      toolInput: { CommandLine: "bun test", BypassSandbox: true },
      escalate: true,
    });
    expect(auto).toEqual({ skipped: "defer" });
    expect(supervisorCalls).toBe(0);
    expect(h.notified).toEqual([]);

    // 3. Escalated command outside policy defers immediately to Antigravity (no card raised, no pre-emption).
    const deferredResult = await h.native.open({
      harness: "antigravity",
      sessionId: "agy-session-1",
      cwd: "/tmp/project",
      toolName: "run_command",
      toolInput: { CommandLine: "git push origin main", toolSummary: "Push branch" },
      escalate: true,
    });
    expect(deferredResult).toEqual({ skipped: "defer" });
    expect(supervisorCalls).toBe(0);
    expect(h.notified).toEqual([]);
    expect(h.records.size).toBe(0);
  } finally {
    await h.native.close();
  }
});

test("escalate: false short-circuits before supervisor even when a safety hold would match, without auditing or denying", async () => {
  const policy = {
    allowModel: false,
    grants: [{ scope: "project" as const, path: "/tmp/project", level: "workspace" as const }],
  };
  let supervisorCalls = 0;
  let auditCalls = 0;
  const records = new Map<string, QuestionRecord>();
  const service = new BrokerPermissionService({
    operatorId: "operator", nodeId: "node", createId: () => "permission-1",
    record: async (record) => { assertValidCollaborationRecord(record); records.set(record.id, record); },
    read: (id) => records.get(id), requests: () => [...records.values()], flight: () => undefined,
    localInvocation: () => false, reattach: async () => ({ sessionOpen: false }),
    transition: async () => undefined, notify: () => undefined, sleep: async () => undefined,
  });
  const native = new NativePermissionRequests({
    permissions: service,
    allowCacheSeconds: (req) => req.toolName === "read_file" ? 120 : undefined,
    supervisor: (req) => {
      supervisorCalls++;
      const verdict = decideNativeToolSupervisor({
        projectRoot: req.cwd,
        cwd: req.cwd,
        toolName: req.toolName,
        toolInput: req.toolInput,
      }, policy);
      if (verdict.act === "continue" || verdict.act === "deny") auditCalls++;
      return verdict;
    },
  });
  try {
    // Routine sandboxed/non-escalating calls that would hit Scout's safety holds must pass through untouched.
    expect(await native.open({
      harness: "antigravity", sessionId: "agy-session-1", cwd: "/tmp/project",
      toolName: "run_command", toolInput: { CommandLine: "sudo ls" }, escalate: false,
    })).toEqual({ skipped: "no_escalation" });

    expect(await native.open({
      harness: "antigravity", sessionId: "agy-session-1", cwd: "/tmp/project",
      toolName: "run_command", toolInput: { CommandLine: "rm -rf dist" }, escalate: false,
    })).toEqual({ skipped: "no_escalation" });

    expect(await native.open({
      harness: "antigravity", sessionId: "agy-session-1", cwd: "/tmp/project",
      toolName: "read_file", toolInput: { Path: "/tmp/project/.env" }, escalate: false,
    })).toEqual({ skipped: "no_escalation", allowCacheSeconds: 120 });

    // Non-escalating Claude call also short-circuits cleanly before supervisor/registry.
    expect(await native.open({
      ...ask,
      escalate: false,
    })).toEqual({ skipped: "no_escalation" });

    expect(supervisorCalls).toBe(0);
    expect(auditCalls).toBe(0);
    expect(records.size).toBe(0);
  } finally {
    await native.close();
  }
});

test("a destructive call no operator rule names goes to the operator, and the card says the hold is Scout's", async () => {
  for (const policy of [
    { allowModel: false, grants: [] },
    { allowModel: false, grants: [{ scope: "project" as const, path: "/tmp/project", level: "workspace" as const }], defaultMode: "auto" as const },
  ]) {
    const h = harness({
      supervisor: (req) => decideNativeToolSupervisor({ projectRoot: req.cwd, cwd: req.cwd, toolName: req.toolName, toolInput: req.toolInput }, policy),
    });
    try {
      const result = await h.native.open(ask);
      if (!("requestId" in result)) throw new Error("expected a card");
      expect(h.notified).toEqual([result.requestId]);
      expect(h.records.get(result.requestId)?.metadata?.permissionVerdict).toMatchObject({
        ruleScope: "scout-safety", reason: "Scout safety hold Bash(rm -rf:*)",
      });
    } finally {
      await h.native.close();
    }
  }
});

test("a deny rule refuses an escalated Claude call straight back, while Antigravity defers instead of pre-empting", async () => {
  const policy = {
    allowModel: false,
    grants: [{ scope: "project" as const, path: "/tmp/project", level: "workspace" as const }],
    permissions: { deny: ["Bash(rm -rf:*)", "Bash(sudo:*)"] },
  };
  const h = harness({
    supervisor: (req) => decideNativeToolSupervisor({ projectRoot: req.cwd, cwd: req.cwd, toolName: req.toolName, toolInput: req.toolInput }, policy),
  });
  try {
    // Claude PermissionRequest fires after escalation: the operator's deny rules refuse it straight back.
    expect(await h.native.open(ask)).toEqual({
      decision: "deny",
      reason: "The operator's Scout permission rules deny this call.",
      grant: "project:/tmp/project",
    });

    // Antigravity PreToolUse fires before Antigravity's own engine: never pre-empt with a denial.
    expect(await h.native.open({
      harness: "antigravity",
      sessionId: "agy-session-1",
      cwd: "/tmp/project",
      toolName: "run_command",
      toolInput: { CommandLine: "sudo ls" },
      escalate: true,
    })).toEqual({ skipped: "defer" });

    expect(h.notified).toEqual([]);
    expect(h.records.size).toBe(0);
  } finally {
    await h.native.close();
  }
});

test("a real Claude permission request auto-approved on first use is audited without an alert", async () => {
  const decisions: string[] = [];
  const h = harness({
    supervisor: () => ({ act: "continue", reason: "project grant", risk: "workspace", grant: "project" }),
    onSupervisorDecision: (_, verdict) => { decisions.push(verdict.act); },
  });
  try {
    const result = await h.native.open({ ...ask, toolInput: { command: "bun test" } });
    expect(result).toMatchObject({ decision: "allow" });
    expect(decisions).toEqual(["continue"]);
    expect(h.notified).toEqual([]);
    expect(h.records.size).toBe(0);
  } finally {
    await h.native.close();
  }
});

test("an ask rule raises the card and keeps the verdict on the record", async () => {
  const policy = { allowModel: false, grants: [{ scope: "project" as const, path: "/tmp/project", level: "silent" as const }] };
  const h = harness({
    supervisor: (req) => decideNativeToolSupervisor({ projectRoot: req.cwd, cwd: req.cwd, toolName: req.toolName, toolInput: req.toolInput }, policy),
  });
  try {
    const result = await h.native.open({ ...ask, toolInput: { command: "git push origin main" } });
    if (!("requestId" in result)) throw new Error("expected a card");
    expect(h.notified).toEqual([result.requestId]);
    expect(h.records.get(result.requestId)?.metadata?.permissionVerdict).toMatchObject({ rule: "Bash(git push:*)", list: "ask" });
  } finally {
    await h.native.close();
  }
});

describe("native permission reattach & pre-resolved replay buffer", () => {
  test("a reconnecting hook whose wait response dropped still receives the delivered decision within the replay TTL", async () => {
    let clock = 1_800_000_000_000;
    const records = new Map<string, QuestionRecord>();
    let ids = 0;
    const service = new BrokerPermissionService({
      operatorId: "operator", nodeId: "node", createId: () => `permission-${++ids}`,
      record: async (record) => { assertValidCollaborationRecord(record); records.set(record.id, record); },
      read: (id) => records.get(id), requests: () => [...records.values()], flight: () => undefined,
      localInvocation: () => false, reattach: async () => ({ sessionOpen: false }),
      transition: async () => undefined, notify: () => undefined, sleep: async () => undefined,
    });
    const native = new NativePermissionRequests({
      permissions: service,
      directory: "/sessions",
      readRecords: async () => [session()],
      readRecord: async () => session(),
      watch: () => () => undefined,
      now: () => clock,
      preResolvedTtlMs: 30_000,
      deliveryTimeoutMs: 1_000,
    });
    try {
      const opened = await native.open({
        ...ask,
        toolInput: { command: "git push origin feat" },
        requestKey: "tool-call-123",
      });
      if (!("requestId" in opened)) throw new Error("expected requestId");
      const version = (records.get(opened.requestId)!.metadata!.permissionRequest as { version: string }).version;

      // Retrying open() with the same requestKey reattaches instead of creating a second card.
      const deduped = await native.open({
        ...ask,
        toolInput: { command: "git push origin feat" },
        requestKey: "tool-call-123",
      });
      expect(deduped).toEqual({ requestId: opened.requestId });
      expect(records.size).toBe(1);

      const firstWait = native.wait(opened.requestId, 5_000);
      await service.decide(opened.requestId, version, "once");
      expect(await firstWait).toEqual({ state: "decided", decision: "allow" });

      // Wait past forget()'s 1s cleanup so live entry is gone, simulating a dropped response + retry.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      clock += 5_000;
      expect(await native.wait(opened.requestId, 0)).toEqual({ state: "decided", decision: "allow" });

      // Retrying open() with the same requestKey within TTL points back to the same requestId.
      expect(await native.open({
        ...ask,
        toolInput: { command: "git push origin feat" },
        requestKey: "tool-call-123",
      })).toEqual({ requestId: opened.requestId });

      // Once TTL expires, the replay buffer evicts and wait() reports ended.
      clock += 31_000;
      expect(await native.wait(opened.requestId, 0)).toEqual({ state: "ended", reason: "Nothing waits on this request.", unknown: true });
    } finally {
      await native.close();
    }
  });

  test("pauses the hook lease while a decision is actively awaiting hook pickup", async () => {
    const h = harness({ leaseMs: 40, deliveryTimeoutMs: 500 });
    try {
      const id = await opened(h);
      const version = (h.records.get(id)!.metadata!.permissionRequest as { version: string }).version;
      const deciding = h.service.decide(id, version, "once");
      // Exceed leaseMs before the hook reconnects; lease must not kill the in-flight delivery.
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(await h.native.wait(id, 500)).toEqual({ state: "decided", decision: "allow" });
      await deciding;
      expect(h.records.get(id)).toMatchObject({ state: "closed", answer: "once" });
    } finally {
      await h.native.close();
    }
  });

  test("reviewAutoContinue can delay an auto-allow and deliver it to the waiting hook", async () => {
    const classifier = { verdict: "reviewable" as const, confidence: 0.88, reason: "novel command shape", model: "jev-latest", latencyMs: 90 };
    const h = harness({
      supervisor: () => ({ act: "continue", reason: "turbo auto", risk: "workspace", grant: "mode:auto", rule: "mode:auto", list: "mode" }),
      reviewAutoContinue: async () => ({ mode: "delay", delayMs: 40, classifier }),
    });
    try {
      const result = await h.native.open(ask);
      expect("requestId" in result).toBe(true);
      if (!("requestId" in result)) return;
      const req = h.records.get(result.requestId)!.metadata!.permissionRequest as Record<string, unknown>;
      expect(h.notified).toEqual([]);
      expect(typeof req.autoApplyAt).toBe("number");
      expect(req.classifier).toEqual(classifier);
      expect(await h.native.wait(result.requestId, 1_000)).toEqual({ state: "decided", decision: "allow" });
    } finally {
      await h.native.close();
    }
  });

  test("a revoked auto-allow notifies once when a real decision is needed", async () => {
    let allowed = true;
    const h = harness({
      supervisor: () => ({ act: allowed ? "continue" : "notify", reason: "grant", risk: "workspace", grant: "project" }),
      reviewAutoContinue: async () => ({ mode: "delay", delayMs: 30 }),
    });
    try {
      const result = await h.native.open(ask);
      if (!("requestId" in result)) throw new Error("Expected a countdown");
      expect(h.notified).toEqual([]);
      allowed = false;
      await Bun.sleep(80);
      expect(h.notified).toEqual([result.requestId]);
      expect(h.records.get(result.requestId)?.state).toBe("open");
    } finally {
      await h.native.close();
    }
  });

  test("reviewAutoContinue can hold an auto-allow for operator review without autoApplyAt", async () => {
    const classifier = { provider: "jev" as const, bucket: "hold" as const, verdict: "hold" as const, confidence: 0.94, reason: "opinionated judgment call", model: "jev-latest", latencyMs: 110 };
    const h = harness({
      supervisor: () => ({ act: "continue", reason: "turbo auto", risk: "unknown", grant: "mode:auto", rule: "mode:auto", list: "mode" }),
      reviewAutoContinue: async () => ({ mode: "hold", classifier }),
    });
    try {
      const result = await h.native.open(ask);
      expect("requestId" in result).toBe(true);
      if (!("requestId" in result)) return;
      const req = h.records.get(result.requestId)!.metadata!.permissionRequest as Record<string, unknown>;
      expect(h.notified).toEqual([result.requestId]);
      expect(req.autoApplyAt).toBeUndefined();
      expect(req.classifier).toEqual(classifier);
      expect(h.records.get(result.requestId)?.metadata?.permissionVerdict).toMatchObject({
        act: "notify", reason: "The classifier paused automatic approval for your review.", rule: "mode:auto",
      });
      expect(h.views).toEqual([{
        view: "turn.approve.command", command: ask.toolInput.command,
        why: "The classifier paused automatic approval for your review. Remove the build output",
      }]);
      expect(h.records.get(result.requestId)?.state).toBe("open");
    } finally {
      await h.native.close();
    }
  });

  test("Antigravity operator questions notify Scout passively without calling supervisor auto-allow or raising a permission card", async () => {
    let supervisorCalls = 0;
    const questionNotices: Array<{ itemId: string; actorId: string; view: unknown }> = [];
    const h = harness({
      supervisor: () => {
        supervisorCalls += 1;
        return { act: "continue", reason: "turbo continues unknown", risk: "unknown", grant: "mode:auto", rule: "mode:auto", list: "mode" };
      },
      notifyQuestion: (notice) => {
        questionNotices.push({ itemId: notice.itemId, actorId: notice.actorId, view: notice.view });
      },
    });
    try {
      const result = await h.native.open({
        harness: "antigravity",
        sessionId: "3a102f26-6237-46c4-ae20-6152148eecaa",
        cwd: "/tmp/project",
        toolName: "ask_question",
        requestKey: "call-q-1",
        toolInput: {
          questions: [{ question: "Deploy now?", options: ["Yes", "Not yet"] }],
        },
      });
      expect(result).toEqual({ skipped: "defer" });
      expect(supervisorCalls).toBe(0);
      expect(h.records.size).toBe(0);
      expect(questionNotices).toHaveLength(1);
      expect(questionNotices[0]).toMatchObject({
        actorId: "native:antigravity:3a102f26-6237-46c4-ae20-6152148eecaa",
        view: { view: "turn.question.choice", question: "Deploy now?", options: ["Yes", "Not yet"] },
      });
    } finally {
      await h.native.close();
    }
  });
});
