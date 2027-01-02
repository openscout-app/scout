import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decideNativeToolSupervisor, decidePermissionSupervisor } from "../permission-supervisor.js";
import {
  agentsForSession,
  chainGrantEndedReason,
  chainMembers,
  findChainGrant,
  parseChainGrants,
  type ChainGrant,
  type ChainView,
} from "./chain-grants.js";
import { loadContinuationPolicy, type ContinuationPolicyFile } from "./grants.js";
import { grantChain, PermissionRuleError, readChainGrants, revokeChain } from "./permission-log.js";

const project = "/work/app";
const grant = (overrides: Partial<ChainGrant> = {}): ChainGrant => ({
  id: "chain-1", agentId: "lead", level: "workspace", grantedBy: "operator", grantedAt: 1_000, ...overrides,
});
const flight = (requesterId: string, targetAgentId: string, state = "running") => ({ requesterId, targetAgentId, state });
const view = (flights: ChainView["flights"], endpoints: ChainView["endpoints"] = []): ChainView => ({ flights, endpoints });

describe("chain grant walk", () => {
  test("covers the orchestrator itself and every agent it asks, directly or through others", () => {
    const live = view([flight("operator", "lead"), flight("lead", "builder"), flight("builder", "tester")]);
    expect(findChainGrant([grant()], live, "lead", 2_000)?.path).toEqual(["lead"]);
    expect(findChainGrant([grant()], live, "builder", 2_000)?.path).toEqual(["lead", "builder"]);
    expect(findChainGrant([grant()], live, "tester", 2_000)).toMatchObject({ grant: { id: "chain-1" }, path: ["lead", "builder", "tester"] });
  });

  test("an ended flight no longer links an agent to the chain", () => {
    for (const state of ["completed", "failed", "cancelled"]) {
      expect(findChainGrant([grant()], view([flight("lead", "builder", state)]), "builder", 2_000)).toBeNull();
    }
  });

  test("an agent outside the chain is not covered", () => {
    const live = view([flight("lead", "builder"), flight("operator", "other")]);
    expect(findChainGrant([grant()], live, "other", 2_000)).toBeNull();
  });

  test("a chain deeper than the walk looks is not covered", () => {
    const agents = Array.from({ length: 11 }, (_, index) => `a${index}`);
    const flights = agents.slice(1).map((agent, index) => flight(agents[index]!, agent));
    const grants = [grant({ agentId: "a0" })];
    expect(findChainGrant(grants, view(flights), "a8", 2_000)?.path).toHaveLength(9);
    expect(findChainGrant(grants, view(flights), "a10", 2_000)).toBeNull();
  });

  test("cycles end the walk instead of looping", () => {
    expect(findChainGrant([grant()], view([flight("a", "b"), flight("b", "a")]), "a", 2_000)).toBeNull();
  });

  test("a grant ends with its orchestrator's session and at its expiry", () => {
    const bound = grant({ sessionId: "sess-1" });
    const running = view([flight("lead", "builder")], [{ agentId: "lead", sessionId: "sess-1", state: "active" }]);
    expect(chainGrantEndedReason(bound, running, 2_000)).toBeNull();
    expect(findChainGrant([bound], running, "builder", 2_000)).not.toBeNull();
    const ended = view([flight("lead", "builder")], [{ agentId: "lead", sessionId: "sess-2", state: "active" }]);
    expect(chainGrantEndedReason(bound, ended, 2_000)).toBe("the orchestrator's session ended");
    expect(findChainGrant([bound], ended, "builder", 2_000)).toBeNull();
    const offline = view([], [{ agentId: "lead", sessionId: "sess-1", state: "offline" }]);
    expect(chainGrantEndedReason(bound, offline, 2_000)).toBe("the orchestrator's session ended");
    expect(chainGrantEndedReason(grant({ expiresAt: 3_000 }), view([]), 3_000)).toBe("expired");
  });

  test("a native session finds its agent through the endpoint that carries it", () => {
    const endpoints = [
      { agentId: "lead", sessionId: "tmux-1", metadata: { nativeSessionId: "claude-1" } },
      { agentId: "other", sessionId: "tmux-2" },
    ];
    expect(agentsForSession(view([], endpoints), "claude-1")).toEqual(["lead"]);
    expect(agentsForSession(view([], endpoints), "unknown")).toEqual([]);
  });

  test("the chain's members are the orchestrator and everyone it asked, transitively", () => {
    const live = view([flight("operator", "lead"), flight("lead", "builder"), flight("builder", "tester"), flight("operator", "other")]);
    expect(chainMembers(grant(), live)).toEqual(["lead", "builder", "tester"]);
  });

  test("parsing drops malformed grants and an ask level", () => {
    expect(parseChainGrants([
      grant(),
      { ...grant(), id: "" },
      { ...grant(), level: "ask" },
      { ...grant(), grantedBy: 7 },
      "nonsense",
    ])).toEqual([grant()]);
  });
});

describe("supervisor under a chain grant", () => {
  const empty: ContinuationPolicyFile = { allowModel: false, grants: [] };
  const match = { grant: grant(), path: ["lead", "builder"] };
  const bash = (command: string) => ({ projectRoot: project, cwd: project, toolName: "Bash", toolInput: { command } });

  test("judges a request at the chain's level and credits the approval to the operator's grant", () => {
    expect(decideNativeToolSupervisor(bash("bun test"), empty)).toMatchObject({ act: "notify", reason: "no project continuation grant" });
    expect(decideNativeToolSupervisor(bash("bun test"), empty, undefined, match)).toMatchObject({
      act: "continue", grant: "chain:chain-1", chain: { id: "chain-1", grantedBy: "operator", path: ["lead", "builder"] },
    });
  });

  test("still denies what a deny rule denies, and holds what Scout's safety holds cover", () => {
    const denies: ContinuationPolicyFile = { ...empty, permissions: { deny: ["Bash(bun test:*)"] } };
    expect(decideNativeToolSupervisor(bash("bun test"), denies, undefined, match)).toMatchObject({ act: "deny", ruleScope: "policy" });
    expect(decideNativeToolSupervisor(bash("cat .env"), empty, undefined, match)).toMatchObject({ act: "notify", ruleScope: "scout-safety" });
  });

  test("still asks about risks its level does not continue", () => {
    const verdict = decideNativeToolSupervisor(bash("git push origin main"), empty, undefined, match);
    expect(verdict.act).toBe("notify");
    expect(verdict.chain).toBeUndefined();
  });

  test("a project grant that explicitly asks keeps its say", () => {
    const asks: ContinuationPolicyFile = { allowModel: false, grants: [{ scope: "project", path: project, level: "ask" }] };
    expect(decideNativeToolSupervisor(bash("bun test"), asks, undefined, match).act).toBe("notify");
  });

  test("covers a managed dialog the same way", () => {
    const text = "Bash command\n bun test\nThis command requires approval\nDo you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again in this project\n   3. No\nEsc to cancel";
    const prompt = { projectRoot: project, text, decisions: ["once", "deny"] as Array<"once" | "deny"> };
    expect(decidePermissionSupervisor(prompt, empty).act).toBe("notify");
    expect(decidePermissionSupervisor(prompt, empty, undefined, match)).toMatchObject({ act: "continue", grant: "chain:chain-1" });
  });
});

describe("granting and revoking", () => {
  let directory = "";
  afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });
  const files = () => {
    directory = mkdtempSync(join(tmpdir(), "chain-grants-"));
    const policyPath = join(directory, "continuation-policy.json");
    writeFileSync(policyPath, JSON.stringify({ version: 1, allowModel: false, grants: [{ scope: "project", path: project, level: "workspace" }] }));
    return { policyPath, auditPath: join(directory, "audit.jsonl") };
  };
  const audit = (path: string) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));

  test("a grant is written beside the rest of the policy, and the record names who made it", () => {
    const { policyPath, auditPath } = files();
    const made = grantChain({ agentId: "lead", grantedBy: "operator", sessionId: "sess-1" }, policyPath, auditPath, 5_000, () => "chain-a");
    expect(made).toEqual({ id: "chain-a", agentId: "lead", level: "workspace", grantedBy: "operator", grantedAt: 5_000, sessionId: "sess-1" });
    expect(loadContinuationPolicy(policyPath).grants).toHaveLength(1);
    expect(readChainGrants(policyPath)).toEqual([made]);
    expect(audit(auditPath)[0]).toMatchObject({ outcome: "chain-granted", grant: "chain:chain-a", grantedBy: "operator", agentId: "lead", level: "workspace" });
  });

  test("a new grant for the same orchestrator replaces the old one", () => {
    const { policyPath, auditPath } = files();
    grantChain({ agentId: "lead", grantedBy: "operator" }, policyPath, auditPath, 5_000, () => "chain-a");
    grantChain({ agentId: "lead", level: "unattended", grantedBy: "operator" }, policyPath, auditPath, 6_000, () => "chain-b");
    expect(readChainGrants(policyPath).map((entry) => [entry.id, entry.level])).toEqual([["chain-b", "unattended"]]);
  });

  test("revoke and stop remove the grant and leave a line in the record", () => {
    const { policyPath, auditPath } = files();
    grantChain({ agentId: "lead", grantedBy: "operator" }, policyPath, auditPath, 5_000, () => "chain-a");
    grantChain({ agentId: "other", grantedBy: "operator" }, policyPath, auditPath, 5_000, () => "chain-b");
    revokeChain({ id: "chain-a", revokedBy: "operator" }, policyPath, auditPath, 7_000);
    revokeChain({ id: "chain-b", revokedBy: "operator", stopped: true }, policyPath, auditPath, 8_000);
    expect(readChainGrants(policyPath)).toEqual([]);
    expect(audit(auditPath).map((line) => line.outcome)).toEqual(["chain-granted", "chain-granted", "chain-revoked", "chain-stopped"]);
    expect(() => revokeChain({ id: "chain-a", revokedBy: "operator" }, policyPath, auditPath)).toThrow(PermissionRuleError);
  });

  test("refuses an ask level, a missing agent and a past expiry", () => {
    const { policyPath, auditPath } = files();
    expect(() => grantChain({ agentId: "lead", level: "ask", grantedBy: "operator" }, policyPath, auditPath)).toThrow(PermissionRuleError);
    expect(() => grantChain({ agentId: " ", grantedBy: "operator" }, policyPath, auditPath)).toThrow(PermissionRuleError);
    expect(() => grantChain({ agentId: "lead", grantedBy: "operator", expiresAt: 1 }, policyPath, auditPath, 5_000)).toThrow(PermissionRuleError);
  });
});
