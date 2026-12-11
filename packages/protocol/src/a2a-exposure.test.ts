import { describe, expect, test } from "bun:test";

import {
  CANONICAL_A2A_ORIGIN,
  a2aAgentCardFromScoutCard,
  buildCanonicalWorkloadA2AUrl,
  buildScopedA2ACardUrl,
  buildScopedA2AUrl,
  checkEffectsForPosture,
  defaultAgentExposurePolicy,
  evaluateScopedA2AAccess,
  isEdgeRoutableScope,
  parseScopedA2APath,
  requiredAccessActionForA2AMethod,
  validateAgentExposurePolicy,
  type AgentExposurePolicy,
  type ScoutAgentCard,
} from "./index.js";

const SAMPLE_WORKLOAD_ID = "wl_01jfd9k2m7n8q3r4s5t6v7w8x9";

describe("a2a-exposure policy validation", () => {
  test("default policy is host-local machine scope and fails closed on edge routing", () => {
    const policy = defaultAgentExposurePolicy(SAMPLE_WORKLOAD_ID);
    expect(policy.scope).toBe("machine");
    expect(policy.cardVisibility).toBe("private");
    expect(policy.posture).toBe("approve-on-effect");
    expect(policy.offlineQueue).toBe("reject");
    expect(isEdgeRoutableScope(policy.scope)).toBe(false);
    expect(buildScopedA2AUrl(policy)).toBeNull();
    expect(validateAgentExposurePolicy(policy)).toEqual({ valid: true, errors: [] });
  });

  test("rejects machine-scoped policies that leak cards or enable hub queuing", () => {
    const res = validateAgentExposurePolicy({
      workloadId: SAMPLE_WORKLOAD_ID,
      scope: "machine",
      cardVisibility: "public",
      posture: "read-only",
      offlineQueue: "hub",
    });
    expect(res.valid).toBe(false);
    expect(res.errors.length).toBeGreaterThanOrEqual(2);
  });

  test("rejects team-scoped policies without teamId or with public cardVisibility", () => {
    const res = validateAgentExposurePolicy({
      workloadId: SAMPLE_WORKLOAD_ID,
      scope: "team",
      cardVisibility: "public",
      posture: "approve-on-effect",
      offlineQueue: "hub",
    });
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => e.includes("teamId"))).toBe(true);
    expect(res.errors.some((e) => e.includes("public"))).toBe(true);
  });

  test("accepts valid team and global policies and rejects invalid workloadId or reserved slugs", () => {
    const teamPolicy: AgentExposurePolicy = {
      workloadId: SAMPLE_WORKLOAD_ID,
      scope: "team",
      teamId: "acme",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "approve-on-effect",
      offlineQueue: "hub",
    };
    expect(validateAgentExposurePolicy(teamPolicy)).toEqual({ valid: true, errors: [] });
    expect(buildScopedA2AUrl(teamPolicy)).toBe(`${CANONICAL_A2A_ORIGIN}/t/acme/reviewer`);
    expect(buildScopedA2ACardUrl(teamPolicy)).toBe(`${CANONICAL_A2A_ORIGIN}/t/acme/reviewer/card`);

    const badReserved = validateAgentExposurePolicy({
      ...teamPolicy,
      teamId: "oauth",
    });
    expect(badReserved.valid).toBe(false);

    const badWorkload = validateAgentExposurePolicy({
      ...teamPolicy,
      workloadId: "reviewer",
    });
    expect(badWorkload.valid).toBe(false);
  });
});

describe("parseScopedA2APath", () => {
  test("parses owner, node-pinned owner, team, and opaque workload paths with rpc and card suffixes", () => {
    expect(parseScopedA2APath("/@alice/reviewer")).toEqual({
      kind: "owner",
      owner: "alice",
      agent: "reviewer",
      surface: "rpc",
    });
    expect(parseScopedA2APath("/@alice/mini/reviewer/card")).toEqual({
      kind: "owner",
      owner: "alice",
      node: "mini",
      agent: "reviewer",
      surface: "card",
    });
    expect(parseScopedA2APath("/t/acme/qa/.well-known/agent-card.json")).toEqual({
      kind: "team",
      team: "acme",
      agent: "qa",
      surface: "card",
    });
    expect(parseScopedA2APath(`/w/${SAMPLE_WORKLOAD_ID}`)).toEqual({
      kind: "workload",
      workloadId: SAMPLE_WORKLOAD_ID,
      surface: "rpc",
    });
    expect(buildCanonicalWorkloadA2AUrl(SAMPLE_WORKLOAD_ID)).toBe(`${CANONICAL_A2A_ORIGIN}/w/${SAMPLE_WORKLOAD_ID}`);
  });

  test("fails closed on traversal, encoded slashes, uppercase, reserved segments, and unknown prefixes", () => {
    expect(parseScopedA2APath("/mcp")).toBeNull();
    expect(parseScopedA2APath("/console/access")).toBeNull();
    expect(parseScopedA2APath("/t/oauth/reviewer")).toBeNull();
    expect(parseScopedA2APath("/@admin/reviewer")).toBeNull();
    expect(parseScopedA2APath("/t/acme/../reviewer")).toBeNull();
    expect(parseScopedA2APath("/t/acme/rev%2fiewer")).toBeNull();
    expect(parseScopedA2APath("/t/ACME/reviewer")).toBeNull();
    expect(parseScopedA2APath("/w/not-a-workload-id")).toBeNull();
  });
});

describe("A2A method action mapping, posture checks, and can() evaluation", () => {
  test("maps canonical and legacy A2A methods to Scout access actions and fails closed on unknowns", () => {
    expect(requiredAccessActionForA2AMethod("SendMessage")).toBe("request");
    expect(requiredAccessActionForA2AMethod("message/send")).toBe("request");
    expect(requiredAccessActionForA2AMethod("GetTask")).toBe("read-own");
    expect(requiredAccessActionForA2AMethod("ListTasks")).toBe("read-own");
    expect(requiredAccessActionForA2AMethod("CancelTask")).toBe("read-own");
    expect(requiredAccessActionForA2AMethod("GetExtendedAgentCard")).toBe("discover");
    expect(requiredAccessActionForA2AMethod("tools/call")).toBeNull();
    expect(requiredAccessActionForA2AMethod("admin/evict")).toBeNull();
  });

  test("enforces posture check effects and denies machine-scoped targets at the edge", () => {
    expect(checkEffectsForPosture("read-only")).toEqual({ write: "never", admin: "never", manage: "never" });
    expect(checkEffectsForPosture("approve-on-effect")).toEqual({ write: "ask", admin: "never", manage: "never" });

    const ownerPrincipal = { kind: "person" as const, id: "person:alice", hostRole: "owner" as const };
    const machineDecision = evaluateScopedA2AAccess({
      policy: defaultAgentExposurePolicy(SAMPLE_WORKLOAD_ID),
      principal: ownerPrincipal,
      action: "request",
    });
    expect(machineDecision).toEqual({ effect: "never", reason: "principal_policy_denied" });

    const teamPolicy: AgentExposurePolicy = {
      workloadId: SAMPLE_WORKLOAD_ID,
      scope: "team",
      teamId: "acme",
      slug: "reviewer",
      cardVisibility: "members",
      posture: "approve-on-effect",
      offlineQueue: "hub",
    };
    // Member without an explicit grant on the resource is denied (fail closed).
    const deniedMember = evaluateScopedA2AAccess({
      policy: teamPolicy,
      principal: { kind: "person", id: "person:bob", hostRole: "member" },
      action: "request",
    });
    expect(deniedMember.effect).toBe("never");

    // Member with explicit grant on the target resource is allowed to submit A2A requests.
    const allowedMember = evaluateScopedA2AAccess({
      policy: teamPolicy,
      principal: { kind: "person", id: "person:bob", hostRole: "member" },
      action: "request",
      hostResource: {
        kind: "host",
        id: SAMPLE_WORKLOAD_ID,
        grants: { "person:bob": ["discover", "request", "read-own"] },
      },
    });
    expect(allowedMember).toEqual({ effect: "allow" });
  });
});

describe("edge-scoped A2A card projection", () => {
  test("strips local workspace hints and injects WAG + OAuth2 securitySchemes", () => {
    const scoutCard: ScoutAgentCard = {
      id: "card-1",
      agentId: "agent-reviewer",
      definitionId: "def-reviewer",
      displayName: "Acme Reviewer",
      handle: "reviewer",
      selector: "@reviewer.local",
      projectRoot: "/private/workspace/repo",
      currentDirectory: "/private/workspace/repo",
      harness: "claude",
      transport: "claude_stream_json",
      createdAt: 1_700_000_000_000,
      brokerRegistered: true,
      workloadId: SAMPLE_WORKLOAD_ID,
      exposure: {
        workloadId: SAMPLE_WORKLOAD_ID,
        scope: "team",
        teamId: "acme",
        slug: "reviewer",
        cardVisibility: "members",
        posture: "approve-on-effect",
        offlineQueue: "hub",
      },
      returnAddress: {
        actorId: "agent-reviewer",
        handle: "reviewer",
      },
      metadata: { internalSecretHint: "should-not-leak" },
    };

    const edgeCard = a2aAgentCardFromScoutCard(scoutCard, {
      url: "https://a2a.openscout.app/t/acme/reviewer",
    });

    expect(edgeCard.url).toBe("https://a2a.openscout.app/t/acme/reviewer");
    expect(edgeCard.securitySchemes).toHaveProperty("wag");
    // OAuth2 authorizationCode flow is omitted unless explicitly implemented/enabled.
    expect(edgeCard.securitySchemes).not.toHaveProperty("oauth2");
    expect(edgeCard.supportedInterfaces?.[0]?.tenant).toBe(SAMPLE_WORKLOAD_ID);
    expect(edgeCard.metadata?.scoutWorkloadId).toBe(SAMPLE_WORKLOAD_ID);
    expect(edgeCard.metadata?.scoutExposureScope).toBe("team");
    expect(edgeCard.metadata?.scoutExecutionPosture).toBe("approve-on-effect");
    expect(edgeCard.metadata).not.toHaveProperty("scoutSelector");
    expect(edgeCard.metadata).not.toHaveProperty("scoutHarness");
    expect(edgeCard.metadata).not.toHaveProperty("internalSecretHint");
    expect(JSON.stringify(edgeCard)).not.toContain("/private/workspace/repo");
  });
});
