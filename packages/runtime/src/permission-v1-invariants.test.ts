import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

import type { FlightRecord, InvocationRequest, QuestionRecord } from "@openscout/protocol";

import {
  BrokerPermissionService,
  PermissionFlapBreakerError,
  type PermissionDecisionLog,
} from "./broker-permission-service.js";
import { parseContinuationDialog } from "./continuation/dialog.js";
import type { ContinuationPolicyFile } from "./continuation/grants.js";
import { agentConfigTarget, autoProjectRoot } from "./continuation/shell.js";
import { PermissionSignals } from "./continuation/signals.js";
import {
  classifyTmuxDispatchGuard,
  claudePermissionModeArgsForProject,
  scoutCliAllowedToolRules,
} from "./local-agents.js";
import type { ManagedPermissionPrompt } from "./managed-permission.js";
import { NativePermissionRequests, type NativePermissionAsk } from "./native-permission.js";
import { compileCodexPermissionProfile } from "./permission-policy.js";
import { decideNativeToolSupervisor } from "./permission-supervisor.js";
import { hasUnboundedTmuxPermissionDialog, parseTmuxPermission, tmuxPermissionPrompt } from "./tmux-permission.js";

const CLAUDE_V2_1_341_DIALOG = [
  "────────────────────────────────────────────────────────────────────────────────",
  " Bash command",
  " Get Scout CLI top-level help",
  "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
  " bun scout/packages/cli/bin/scout.mjs --help",
  "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and don’t ask again for: bun *",
  "   3. No",
  "",
  " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
].join("\n");

function makeHarness(options: {
  now?: () => number;
  transientMissesBeforeClose?: number;
  flapThreshold?: number;
  flapWindowMs?: number;
  flapCooldownMs?: number;
} = {}) {
  const records = new Map<string, QuestionRecord>();
  const logs: PermissionDecisionLog[] = [];
  const warnings: string[] = [];
  let notifications = 0;
  let seq = 0;
  const flights = new Map<string, FlightRecord>();

  const service = new BrokerPermissionService({
    operatorId: "operator",
    nodeId: "node-1",
    createId: () => `permission-${++seq}`,
    record: async (record) => { records.set(record.id, record); },
    read: (id) => records.get(id),
    requests: () => [...records.values()],
    flight: (invocationId) => flights.get(invocationId),
    localInvocation: () => true,
    reattach: async () => ({ sessionOpen: true }),
    transition: async () => {},
    notify: () => { notifications++; },
    warn: (message) => { warnings.push(message); },
    log: (entry) => { logs.push(entry); },
    sleep: async () => {},
    now: options.now,
    transientMissesBeforeClose: options.transientMissesBeforeClose,
    flapThreshold: options.flapThreshold,
    flapWindowMs: options.flapWindowMs,
    flapCooldownMs: options.flapCooldownMs,
  });

  const invocation = (id = "inv-1"): InvocationRequest => ({
    id,
    requesterId: "operator",
    requesterNodeId: "node-1",
    targetAgentId: "claude-worker",
    action: "consult",
    task: "test",
    conversationId: "conv-1",
    createdAt: 1,
  });

  return { service, records, logs, warnings, flights, invocation, notifications: () => notifications };
}

describe("Permission v1 invariants (storm prevention, structured hooks, and clean defaults)", () => {
  test("Claude Code v2.1.341 lowercase footer + blinking spinner keeps one stable version and parses fenced command cleanly", () => {
    const frameA = `⏺ Earlier tool output\n${CLAUDE_V2_1_341_DIALOG}`;
    const frameB = `  Earlier tool output\n${CLAUDE_V2_1_341_DIALOG}`;

    const parsedA = parseTmuxPermission(frameA, "/workspace/app");
    const parsedB = parseTmuxPermission(frameB, "/workspace/app");
    expect(parsedA).not.toBeNull();
    expect(parsedB).not.toBeNull();
    expect(parsedA!.version).toBe(parsedB!.version);
    expect(parsedA!.identity).toBe(parsedB!.identity);
    expect(parsedA!.text).not.toContain("Earlier tool output");

    const dialog = parseContinuationDialog(frameA);
    expect(dialog.live).toBe(true);
    expect(dialog.kind).toBe("permission");
    expect(dialog.action).toBe("bash");
    expect(dialog.command).toBe("bun scout/packages/cli/bin/scout.mjs --help");
    expect(dialog.commandExact).toBe(true);
  });

  test("Edit file preview fence never replaces the file path as the exact target", () => {
    const editWithFence = [
      "────────────────────────────────────────────────────────────────────────────────",
      " Edit file",
      " src/secret.ts",
      "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
      " README.md",
      "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      " esc to cancel",
    ].join("\n");
    const parsed = parseContinuationDialog(editWithFence);
    expect(parsed.action).toBe("edit");
    expect(parsed.commandExact).toBe(false);
    expect(parsed.command).not.toBe("README.md");
  });

  test("unbounded dialog without footer fails closed instead of hashing scrollback", () => {
    const withoutFooter = CLAUDE_V2_1_341_DIALOG.replace(/tab to amend.*$/m, "");
    expect(parseTmuxPermission(`⏺ spinner\n${withoutFooter}`, "/workspace/app")).toBeNull();
    // Dispatch guard blocks partial dialogs, Proceed? menus, and blank/null frames without sending Enter.
    expect(hasUnboundedTmuxPermissionDialog(`⏺ spinner\n${withoutFooter}`)).toBe(true);
    expect(classifyTmuxDispatchGuard(`⏺ spinner\n${withoutFooter}`, "claude")).toBe("block_dialog");
    const proceedMenu = [
      "Bash command",
      "  git status",
      "Proceed?",
      "❯ 1. Yes",
      "  2. No",
    ].join("\n");
    expect(classifyTmuxDispatchGuard(proceedMenu, "claude")).toBe("block_dialog");
    expect(classifyTmuxDispatchGuard("   \n\t\n", "claude")).toBe("unverified");
    expect(classifyTmuxDispatchGuard(null, "claude")).toBe("unverified");
    expect(classifyTmuxDispatchGuard("❯ \n", "claude")).toBe("clear");
  });

  test("long heredoc with scrolled-off header and Parser aborted notice still binds actionable once/deny keys with a stable version", () => {
    const scrolledHeredocDialog = [
      " │   for item in items:",
      " │     print(item)",
      " │ EOF",
      "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
      "",
      " Parser aborted (timeout, resource limit, or over-length)",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      "",
      " Esc to cancel · Tab to amend",
    ].join("\n");

    const frameA = `⏺ Running python3\n${scrolledHeredocDialog}`;
    const frameB = `  Running python3\n${scrolledHeredocDialog}`;

    const parsedA = parseTmuxPermission(frameA, "/workspace/app");
    const parsedB = parseTmuxPermission(frameB, "/workspace/app");
    expect(parsedA).not.toBeNull();
    expect(parsedB).not.toBeNull();
    expect(parsedA!.version).toBe(parsedB!.version);
    expect(parsedA!.identity).toBe(parsedB!.identity);
    expect(parsedA!.text).not.toContain("Running python3");
    expect(parsedA!.keys.once).toEqual(["Enter"]);
    expect(parsedA!.keys.deny).toEqual(["2"]);

    // Unfenced variant with only the Parser aborted notice above the question also binds cleanly.
    const unfencedAborted = [
      "  EOF",
      " Parser aborted (timeout, resource limit, or over-length)",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      " esc to cancel",
    ].join("\n");
    const parsedUnfenced = parseTmuxPermission(`⏺ spinner\n${unfencedAborted}`, "/workspace/app");
    expect(parsedUnfenced).not.toBeNull();
    expect(parsedUnfenced!.keys.once).toEqual(["Enter"]);
    expect(parsedUnfenced!.keys.deny).toEqual(["2"]);
    expect(parsedUnfenced!.text).not.toContain("spinner");
  });

  test("single transient capture miss does not close or reopen a live permission request", async () => {
    const h = makeHarness();
    let poll = 0;
    const prompt = tmuxPermissionPrompt({
      sessionId: "sess-transient",
      projectRoot: "/workspace/app",
      text: CLAUDE_V2_1_341_DIALOG,
      alive: async () => true,
      capture: async () => {
        poll++;
        // Poll 1: transient empty flicker -> must NOT close.
        if (poll === 1) return "";
        // Poll 2-3: dialog back -> miss counter resets.
        if (poll <= 3) return CLAUDE_V2_1_341_DIALOG;
        // Poll 4-5: genuinely dismissed (2 consecutive misses) -> closes once.
        return "Ready";
      },
      send: async () => {},
    })!;

    await h.service.wait(h.invocation(), prompt);
    expect(h.records.size).toBe(1);
    expect(h.notifications()).toBe(1);
    expect(poll).toBe(5);
    // Unattended close must not falsely stamp operator as `answeredById`.
    const closed = h.records.get("permission-1")!;
    expect(closed.state).toBe("closed");
    expect(closed.answeredById).toBeUndefined();
    expect(closed.answeredAt).toBeUndefined();
  });

  test("flap circuit-breaker ignores legitimate answered RPCs, trips on rapid unstable withdrawals, and blocks native auto-allow during cooldown", async () => {
    let clock = 10_000;
    const h = makeHarness({
      now: () => clock,
      flapThreshold: 3,
      flapWindowMs: 15_000,
      flapCooldownMs: 60_000,
    });

    const mkPrompt = (sessionId: string, version: string): ManagedPermissionPrompt => ({
      sessionId,
      projectRoot: "/workspace/app",
      text: `Bash: echo ${version}`,
      version,
      decisions: ["once", "deny"],
      isCurrent: async () => true,
      answer: async () => {},
    });

    // 5 distinct legitimate answered RPCs in 5s must NEVER trip the breaker.
    for (let i = 1; i <= 5; i++) {
      clock += 1_000;
      const id = await h.service.raise({ prompt: mkPrompt("sess-healthy", `rpc-${i}`), actorId: "codex", native: {} });
      await h.service.decide(id, `rpc-${i}`, "once");
    }
    expect(h.service.isSessionFlapTripped("sess-healthy")).toBe(false);

    // 3 rapid unstable unattended withdrawals trip the breaker for that session.
    for (let i = 1; i <= 3; i++) {
      clock += 1_000;
      const id = await h.service.raise({ prompt: mkPrompt("sess-flapping", `v${i}`), actorId: "native:claude:sess-flapping", native: {} });
      await h.service.withdraw(id, "Prompt is no longer present");
    }
    expect(h.service.isSessionFlapTripped("sess-flapping")).toBe(true);
    expect(h.warnings).toHaveLength(1);

    clock += 1_000;
    await expect(
      h.service.raise({ prompt: mkPrompt("sess-flapping", "v4"), actorId: "native:claude:sess-flapping", native: {} }),
    ).rejects.toThrow(PermissionFlapBreakerError);

    // Native supervisor auto-allow is blocked while tripped (and never audited as sent),
    // while explicit denies still apply and audit.
    let supervisorMode: "continue" | "deny" = "continue";
    const appliedDecisions: string[] = [];
    const native = new NativePermissionRequests({
      permissions: h.service,
      supervisor: () => supervisorMode === "deny"
        ? { act: "deny", reason: "deny rule Bash(rm -rf:*)", risk: "destructive", grant: "project:/workspace/app", rule: "Bash(rm -rf:*)" }
        : { act: "continue", level: "workspace", reason: "workspace continues workspace", risk: "workspace", grant: "project:/workspace/app" },
      onSupervisorDecision: (_ask, verdict) => { appliedDecisions.push(verdict.act); },
      readRecords: async () => [{
        pid: 4242,
        procStart: "start-1",
        sessionId: "sess-flapping",
        status: "waiting",
        statusUpdatedAt: clock,
        recordPath: "/tmp/4242.json",
      }],
      watch: () => () => {},
    });
    const deferredDuringCooldown = await native.open({
      harness: "claude",
      sessionId: "sess-flapping",
      cwd: "/workspace/app",
      toolName: "Read",
      toolInput: { file_path: "README.md" },
    });
    expect(deferredDuringCooldown).toEqual({ skipped: "defer" });
    expect(appliedDecisions).toEqual([]);
    supervisorMode = "deny";
    const deniedDuringCooldown = await native.open({
      harness: "claude",
      sessionId: "sess-flapping",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "rm -rf /" },
    });
    expect(deniedDuringCooldown).toMatchObject({ decision: "deny", grant: "project:/workspace/app" });
    expect(appliedDecisions).toEqual(["deny"]);
    await native.close();

    // After cooldown expires, normal operation resumes.
    clock += 65_000;
    expect(h.service.isSessionFlapTripped("sess-flapping")).toBe(false);
    const recoveredId = await h.service.raise({ prompt: mkPrompt("sess-flapping", "v6"), actorId: "native:claude:sess-flapping", native: {} });
    expect(recoveredId).toBeTruthy();
  });

  test("deduplicated waiter receives the same rejection if the owner record write fails", async () => {
    let releaseFail!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFail = resolve; });
    const records = new Map<string, QuestionRecord>();
    const service = new BrokerPermissionService({
      operatorId: "operator",
      nodeId: "node-1",
      createId: () => "permission-1",
      record: async () => {
        await gate;
        throw new Error("disk full");
      },
      read: (id) => records.get(id),
      requests: () => [],
      flight: () => undefined,
      localInvocation: () => true,
      reattach: async () => ({ sessionOpen: true }),
      transition: async () => {},
      notify: () => {},
      sleep: async () => {},
    });
    const prompt: ManagedPermissionPrompt = {
      sessionId: "sess-dedupe",
      projectRoot: "/workspace/app",
      text: "Bash: ls",
      version: "same-v1",
      decisions: ["once", "deny"],
      isCurrent: async () => true,
      answer: async () => {},
    };
    const inv: InvocationRequest = {
      id: "inv-1", requesterId: "operator", requesterNodeId: "node-1",
      targetAgentId: "worker", action: "consult", task: "t", conversationId: "c", createdAt: 1,
    };
    const owner = service.wait(inv, prompt);
    const joined = service.wait(inv, prompt);
    const settled = Promise.allSettled([owner, joined]);
    releaseFail();
    const [r1, r2] = await settled;
    expect(r1.status).toBe("rejected");
    expect(r2.status).toBe("rejected");
    expect((r1 as PromiseRejectedResult).reason?.message).toBe("disk full");
    expect((r2 as PromiseRejectedResult).reason?.message).toBe("disk full");
  });

  test("two identical ID-less Claude calls require two separate decisions (Allow once cannot reuse)", async () => {
    const h = makeHarness();
    const native = new NativePermissionRequests({
      permissions: h.service,
      now: () => 1_700_000_000_000,
      readRecords: async () => [{
        pid: 4242,
        procStart: "start-1",
        sessionId: "claude-idless",
        status: "waiting",
        statusUpdatedAt: 100,
        recordPath: "/tmp/4242.json",
      }],
      watch: () => () => {},
    });
    const ask: NativePermissionAsk = {
      harness: "claude",
      sessionId: "claude-idless",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "git push origin feat/x" },
    };
    // Two identical ID-less calls opened in the same millisecond while the first
    // is still open must get distinct requestIds (never coalesced or reused).
    const first = await native.open(ask);
    const concurrentSecond = await native.open(ask);
    expect("requestId" in first && "requestId" in concurrentSecond).toBe(true);
    const id1 = (first as { requestId: string }).requestId;
    const idConcurrent = (concurrentSecond as { requestId: string }).requestId;
    expect(idConcurrent).not.toBe(id1);
    expect(native.hasPendingForSession("claude-idless")).toBe(true);
    const v1 = (h.records.get(id1)?.metadata?.permissionRequest as { version: string }).version;
    const wait1 = native.wait(id1, 1000);
    await h.service.decide(id1, v1, "once");
    expect(await wait1).toEqual({ state: "decided", decision: "allow" });
    // Second concurrent request is still pending until decided separately.
    expect(native.hasPendingForSession("claude-idless")).toBe(true);
    const v2 = (h.records.get(idConcurrent)?.metadata?.permissionRequest as { version: string }).version;
    const wait2 = native.wait(idConcurrent, 1000);
    await h.service.decide(idConcurrent, v2, "deny");
    expect(await wait2).toEqual({ state: "decided", decision: "deny" });
    expect(native.hasPendingForSession("claude-idless")).toBe(false);

    // Subsequent identical call with no requestKey also opens a brand-new request.
    const third = await native.open(ask);
    expect("requestId" in third).toBe(true);
    expect((third as { requestId: string }).requestId).not.toBe(id1);
    await native.close();
  });

  test("concurrent native hook open() retries with the same requestKey coalesce into one request", async () => {
    const h = makeHarness();
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    let readCalls = 0;

    const native = new NativePermissionRequests({
      permissions: h.service,
      readRecords: async () => {
        readCalls++;
        await gate;
        return [{
          pid: 4242,
          procStart: "start-1",
          sessionId: "claude-sess-1",
          status: "waiting",
          statusUpdatedAt: 100,
          recordPath: "/tmp/4242.json",
        }];
      },
      watch: () => () => {},
    });

    const ask: NativePermissionAsk = {
      harness: "claude",
      sessionId: "claude-sess-1",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "git push origin feat/x" },
      requestKey: "claude:claude-sess-1:toolu_123",
    };

    const first = native.open(ask);
    const second = native.open(ask);
    releaseRead();
    const [res1, res2] = await Promise.all([first, second]);

    expect(res1).toEqual({ requestId: "permission-1" });
    expect(res2).toEqual({ requestId: "permission-1" });
    expect(readCalls).toBe(1);
    expect(h.records.size).toBe(1);
    await native.close();
  });

  test("timed-out native decision cannot be executed by a late hook poll", async () => {
    const h = makeHarness();
    const native = new NativePermissionRequests({
      permissions: h.service,
      deliveryTimeoutMs: 25,
      leaseMs: 5_000,
      readRecords: async () => [{
        pid: 4242,
        procStart: "start-1",
        sessionId: "claude-sess-late",
        status: "waiting",
        statusUpdatedAt: 100,
        recordPath: "/tmp/4242.json",
      }],
      watch: () => () => {},
    });

    const opened = await native.open({
      harness: "claude",
      sessionId: "claude-sess-late",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "git push" },
      requestKey: "claude:claude-sess-late:toolu_late",
    });
    expect("requestId" in opened).toBe(true);
    const requestId = (opened as { requestId: string }).requestId;
    const version = (h.records.get(requestId)?.metadata?.permissionRequest as { version: string }).version;

    // Operator decides, but no hook polls within 25ms -> delivery throws.
    await expect(h.service.decide(requestId, version, "once")).rejects.toThrow(/did not take the decision/);

    // A late poll afterwards must receive `ended`, NEVER `decided: allow`.
    const lateOutcome = await native.wait(requestId, 100);
    expect(lateOutcome.state).toBe("ended");
    await native.close();
  });

  test("Read and read_file produce identical verdicts and respect narrower child ask grants", () => {
    const policy: ContinuationPolicyFile = {
      allowModel: false,
      grants: [
        { scope: "project", path: "/workspace/app", level: "workspace" },
        { scope: "project", path: "/workspace/app/restricted", level: "ask" },
      ],
    };
    const readClaude = decideNativeToolSupervisor({
      projectRoot: "/workspace/app",
      cwd: "/workspace/app",
      toolName: "Read",
      toolInput: { file_path: "README.md" },
    }, policy);
    const readAgy = decideNativeToolSupervisor({
      projectRoot: "/workspace/app",
      cwd: "/workspace/app",
      toolName: "read_file",
      toolInput: { Path: "README.md" },
    }, policy);
    expect(readClaude.act).toBe("continue");
    expect(readAgy.act).toBe("continue");
    expect(readClaude.risk).toBe("workspace");
    expect(readAgy.risk).toBe("workspace");

    // Narrower child `ask` grant must NOT be bypassed by parent `workspace` grant
    // OR by an explicit parent `allow: ["Read(*)"]` rule.
    const policyWithParentAllow: ContinuationPolicyFile = {
      allowModel: false,
      grants: [
        { scope: "project", path: "/workspace/app", level: "workspace", permissions: { allow: ["Read(*)"] } },
        { scope: "project", path: "/workspace/app/restricted", level: "ask" },
      ],
    };
    const policyWithProjectRules: ContinuationPolicyFile = {
      allowModel: false,
      projectRules: { "/workspace/app": { allow: ["Read(*)"] } },
      grants: [
        { scope: "project", path: "/workspace/app", level: "workspace" },
        { scope: "project", path: "/workspace/app/restricted", level: "ask" },
      ],
    };
    for (const candidatePolicy of [policy, policyWithParentAllow, policyWithProjectRules]) {
      const childClaude = decideNativeToolSupervisor({
        projectRoot: "/workspace/app",
        cwd: "/workspace/app",
        toolName: "Read",
        toolInput: { file_path: "restricted/secret-notes.md" },
      }, candidatePolicy);
      const childAgy = decideNativeToolSupervisor({
        projectRoot: "/workspace/app",
        cwd: "/workspace/app",
        toolName: "read_file",
        toolInput: { Path: "restricted/secret-notes.md" },
      }, candidatePolicy);
      expect(childClaude.act).toBe("notify");
      expect(childAgy.act).toBe("notify");
    }
  });

  test("autoProjectRoot accepts Scout-managed agent workspaces while keeping ~/.openscout/keys and policy blocked", () => {
    const home = homedir();
    expect(autoProjectRoot(join(home, ".openscout", "state", "runtime", "agents", "scout-decision-synthesis", "workspace"))).toBe(true);
    expect(autoProjectRoot(join(home, ".openscout", "state", "runtime", "agents", "scout-decision-synthesis", "workspace", "sub"))).toBe(true);
    expect(autoProjectRoot(join(home, ".openscout", "keys"))).toBe(false);
    expect(autoProjectRoot(join(home, ".openscout", "continuation-policy.json"))).toBe(false);
    expect(autoProjectRoot(join(home, ".ssh"))).toBe(false);
  });

  test("agentConfigTarget exempts ~/.gemini/antigravity-cli/brain notes while guarding real .gemini config", () => {
    const home = homedir();
    expect(agentConfigTarget(join(home, ".gemini", "antigravity-cli", "brain", "conv-1", "scratch", "brief.md"), home)).toBeNull();
    expect(agentConfigTarget(join(home, ".gemini", "settings.json"), home)).toBe(".gemini/");
  });

  test("Claude launch pre-approves Scout's exact CLI entry without Bash(bun:*) and wires permission-mode floor cleanly", () => {
    const cliEntry = "/opt/openscout/scout/packages/cli/bin/scout.mjs";
    const rules = scoutCliAllowedToolRules(cliEntry);
    expect(rules).toContain("Bash(scout:*)");
    expect(rules).toContain(`Bash(bun ${cliEntry}:*)`);
    expect(rules).not.toContain("Bash(bun:*)");

    const policy: ContinuationPolicyFile = {
      allowModel: false,
      grants: [
        { scope: "project", path: "/workspace/ws", level: "workspace" },
        { scope: "project", path: "/workspace/ws-guarded", level: "workspace", permissions: { deny: ["Edit(secret.txt)"] } },
        { scope: "project", path: "/workspace/ws-bash-guarded", level: "workspace", permissions: { ask: ["Bash(mv:*)"] } },
        { scope: "project", path: "/workspace/ws-with-child", level: "workspace" },
        { scope: "project", path: "/workspace/ws-with-child/..restricted", level: "ask" },
        { scope: "project", path: "/workspace/auto", level: "unattended" },
        { scope: "project", path: "/workspace/silent", level: "silent" },
      ],
    };
    expect(claudePermissionModeArgsForProject("/workspace/ws", [], policy)).toEqual(["--permission-mode", "acceptEdits"]);
    expect(claudePermissionModeArgsForProject("/workspace/auto", [], policy)).toEqual(["--permission-mode", "auto"]);
    // Never inject acceptEdits when explicit Edit/Write/Bash deny/ask rules or stricter child grants exist.
    expect(claudePermissionModeArgsForProject("/workspace/ws-guarded", [], policy)).toEqual([]);
    expect(claudePermissionModeArgsForProject("/workspace/ws-bash-guarded", [], policy)).toEqual([]);
    expect(claudePermissionModeArgsForProject("/workspace/ws-with-child", [], policy)).toEqual([]);
    // Never silently pass bypassPermissions, never override explicit caller flag, and never inject for ungranted project.
    expect(claudePermissionModeArgsForProject("/workspace/silent", [], policy)).toEqual([]);
    expect(claudePermissionModeArgsForProject("/workspace/ungranted", [], policy)).toEqual([]);
    expect(claudePermissionModeArgsForProject("/workspace/ws", ["--permission-mode", "plan"], policy)).toEqual([]);
  });

  test("Claude auto floor ignores stricter grants and path-scoped rules on sibling worktrees", () => {
    const siblingGrant: ContinuationPolicyFile = {
      allowModel: false,
      defaultMode: "auto",
      grants: [
        { scope: "project", path: "/workspace", level: "workspace" },
        { scope: "project", path: "/workspace/other-worktree", level: "ask" },
      ],
    };
    expect(claudePermissionModeArgsForProject("/workspace/my-worktree", [], siblingGrant)).toEqual(["--permission-mode", "auto"]);
    // The stricter grant still governs launches that contain it or sit inside it.
    expect(claudePermissionModeArgsForProject("/workspace", [], siblingGrant)).toEqual([]);
    expect(claudePermissionModeArgsForProject("/workspace/other-worktree", [], siblingGrant)).toEqual([]);

    const siblingReadAsk: ContinuationPolicyFile = {
      allowModel: false,
      defaultMode: "auto",
      grants: [{ scope: "project", path: "/workspace", level: "workspace" }],
      permissions: { ask: ["Read(//workspace/other-worktree/foo.ts)"] },
    };
    expect(claudePermissionModeArgsForProject("/workspace/my-worktree", [], siblingReadAsk)).toEqual(["--permission-mode", "auto"]);

    const siblingEditDeny: ContinuationPolicyFile = {
      ...siblingReadAsk,
      permissions: { deny: ["Edit(//workspace/other-worktree/**)"] },
    };
    expect(claudePermissionModeArgsForProject("/workspace/my-worktree", [], siblingEditDeny)).toEqual(["--permission-mode", "auto"]);
    expect(claudePermissionModeArgsForProject("/workspace/other-worktree", [], siblingEditDeny)).toEqual([]);

    // Rules that reach the launch root (unscoped, root-relative, an ancestor path, or Bash) still block auto.
    for (const rules of [
      { ask: ["Edit"] },
      { deny: ["Write(secret.txt)"] },
      { ask: ["Bash(mv:*)"] },
      { deny: ["Edit(//workspace/**)"] },
      { deny: ["Edit(//workspace/my-worktree/src/a.ts)"] },
      { deny: ["Read(//workspace/my-worktree/.env)"] },
      { ask: ["WebFetch"] },
    ]) {
      expect(claudePermissionModeArgsForProject("/workspace/my-worktree", [], { ...siblingReadAsk, permissions: rules })).toEqual([]);
    }

    // Turbo never lifts an ungranted folder or a silent grant, and never overrides a caller flag.
    expect(claudePermissionModeArgsForProject("/elsewhere", [], siblingGrant)).toEqual([]);
    expect(claudePermissionModeArgsForProject("/workspace/my-worktree", ["--permission-mode", "default"], siblingGrant)).toEqual([]);
    expect(claudePermissionModeArgsForProject("/workspace/silent", [], {
      ...siblingGrant,
      grants: [{ scope: "project", path: "/workspace/silent", level: "silent" }],
    })).toEqual([]);
  });

  test("unspecified Codex posture defaults to workspace-write + on-request, keeping trusted_local opt-in", () => {
    expect(compileCodexPermissionProfile(undefined)).toMatchObject({
      profile: "workspace_write",
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
    });
    expect(compileCodexPermissionProfile("trusted_local")).toMatchObject({
      profile: "trusted_local",
      sandbox: "danger-full-access",
      approvalPolicy: "never",
    });
  });

  test("destructive and secret commands never downgrade to unknown on path or compound-command checks (even in Turbo)", () => {
    const turboPolicy: ContinuationPolicyFile = {
      allowModel: false,
      defaultMode: "auto",
      grants: [{ scope: "project", path: "/workspace/app", level: "workspace" }],
    };
    const rmOutside = decideNativeToolSupervisor({
      projectRoot: "/workspace/app",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "rm -rf /tmp/scratch && echo done" },
    }, turboPolicy);
    expect(rmOutside.act).not.toBe("continue");
    expect(rmOutside.risk).toBe("destructive");

    const secretRead = decideNativeToolSupervisor({
      projectRoot: "/workspace/app",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "cat ~/.ssh/id_ed25519" },
    }, turboPolicy);
    expect(secretRead.act).not.toBe("continue");
    expect(secretRead.risk).toBe("secrets");
  });

  test("2>/dev/null, unexecuted asks, and unattended closed rows never poison signals; audit-only heuristics label without holding", () => {
    const signals = new PermissionSignals({ now: () => 1_000_000 });
    // Repeated curl ... 2>/dev/null must NEVER add "downloaded null" risk points.
    for (let i = 0; i < 4; i++) {
      signals.observe("s1", {
        tool: "Bash",
        command: "curl -sf http://127.0.0.1:43110/health 2>/dev/null",
        project: "/workspace/app",
        cwd: "/workspace/app",
      }, "approved");
    }
    expect(signals.riskScore("s1").score).toBe(0);

    // Unexecuted `asked` calls and unattended `closed` audit rows never add risk or secret reads.
    signals.observe("s1", { tool: "Read", path: "/workspace/app/.env", project: "/workspace/app", cwd: "/workspace/app" }, "asked");
    signals.seed([{
      at: 999_000,
      sessionId: "s1",
      projectRoot: "/workspace/app",
      tool: "Read",
      command: "/workspace/app/.env",
      decision: "closed",
    }]);
    expect(signals.riskScore("s1").score).toBe(0);

    // Even when a session genuinely accumulates risk, audit-only heuristics label
    // an in-policy call without turning `continue` into a `held` interrupt.
    const policy: ContinuationPolicyFile = {
      allowModel: false,
      grants: [{ scope: "project", path: "/workspace/app", level: "workspace", permissions: { allow: ["Bash(gh pr comment:*)"] } }],
    };
    signals.observe("s1", { tool: "Read", path: "/workspace/app/.env", project: "/workspace/app", cwd: "/workspace/app" }, "approved");
    signals.observe("s1", { tool: "WebFetch", url: "https://external.example/issue/1", project: "/workspace/app", cwd: "/workspace/app" }, "approved");
    const verdict = decideNativeToolSupervisor({
      projectRoot: "/workspace/app",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "gh pr comment 1 --body ok" },
      sessionId: "s1",
    }, policy, signals);
    expect(verdict.act).toBe("continue");
    expect(verdict.held).toBeUndefined();
    expect(verdict.signal).toBe("trifecta");

    // Audit-only trifecta must NEVER shadow an active push-scope hold on a first-time publish.
    const publishPolicy: ContinuationPolicyFile = {
      allowModel: false,
      grants: [{ scope: "project", path: "/workspace/app", level: "workspace", permissions: { allow: ["Bash(npm publish:*)"] } }],
    };
    const publishVerdict = decideNativeToolSupervisor({
      projectRoot: "/workspace/app",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "npm publish" },
      sessionId: "s1",
    }, publishPolicy, signals);
    expect(publishVerdict.act).toBe("notify");
    expect(publishVerdict.held).toBe(true);
    expect(publishVerdict.signal).toBe("push-scope");
  });

  test("native permission separates Save project rule from Save to user settings so project never writes userSettings", async () => {
    const h = makeHarness();
    const native = new NativePermissionRequests({
      permissions: h.service,
      readRecords: async () => [{
        pid: 4242,
        procStart: "start-1",
        sessionId: "claude-scopes",
        status: "waiting",
        statusUpdatedAt: 100,
        recordPath: "/tmp/4242.json",
      }],
      watch: () => () => {},
    });

    const projectRule = { type: "addRules", behavior: "allow", destination: "projectSettings", rules: [{ toolName: "Bash", ruleContent: "bun test:*" }] };
    const userRule = { type: "addRules", behavior: "allow", destination: "userSettings", rules: [{ toolName: "Bash", ruleContent: "gh pr:*" }] };

    // Case 1: Both project and user suggestions -> distinct decisions; "project" writes ONLY projectRule.
    const both = await native.open({
      harness: "claude",
      sessionId: "claude-scopes",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "bun test" },
      suggestions: [projectRule, userRule],
    });
    expect("requestId" in both).toBe(true);
    const idBoth = (both as { requestId: string }).requestId;
    const reqBoth = h.records.get(idBoth)?.metadata?.permissionRequest as { version: string; decisions: string[]; decisionLabels: Record<string, string> };
    expect(reqBoth.decisions).toEqual(["once", "project", "user", "deny"]);
    expect(reqBoth.decisionLabels).toEqual({ project: "Save project rule", user: "Save to user settings" });
    const waitProject = native.wait(idBoth, 1000);
    await h.service.decide(idBoth, reqBoth.version, "project");
    expect(await waitProject).toEqual({ state: "decided", decision: "allow", updatedPermissions: [projectRule] });

    // Case 2: Only userSettings suggestion -> "project" is NOT offered; explicit "user" writes userRule.
    const userOnly = await native.open({
      harness: "claude",
      sessionId: "claude-scopes",
      cwd: "/workspace/app",
      toolName: "Bash",
      toolInput: { command: "gh pr view" },
      suggestions: [userRule],
    });
    expect("requestId" in userOnly).toBe(true);
    const idUser = (userOnly as { requestId: string }).requestId;
    const reqUser = h.records.get(idUser)?.metadata?.permissionRequest as { version: string; decisions: string[]; decisionLabels: Record<string, string> };
    expect(reqUser.decisions).toEqual(["once", "user", "deny"]);
    const waitUser = native.wait(idUser, 1000);
    await h.service.decide(idUser, reqUser.version, "user");
    expect(await waitUser).toEqual({ state: "decided", decision: "allow", updatedPermissions: [userRule] });
    await native.close();
  });
});
