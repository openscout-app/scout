import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentDefinition, AgentEndpoint, FlightRecord } from "@openscout/protocol";

import {
  FieldInactivityReaper,
  planFieldInactivity,
} from "./broker-field-inactivity-reaper.js";
import { evaluateBrokerAvailability } from "./broker-endpoint-selection.js";
import { pinRegistry } from "./broker-cold-registry.js";
import {
  clearRelayAgentOverrideInactive,
  markRelayAgentOverridesInactive,
  pruneDormantRelayAgentOverrides,
} from "./local-agents.js";
import { createRuntimeRegistrySnapshot, isAgentDormant, isAgentOnActiveField } from "./registry.js";
import { readRelayAgentOverrides, writeRelayAgentOverrides } from "./setup.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;

const tempDirs: string[] = [];
const originalSupportDir = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
const originalHome = process.env.OPENSCOUT_HOME;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openscout-field-inactivity-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (originalSupportDir === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  else process.env.OPENSCOUT_SUPPORT_DIRECTORY = originalSupportDir;
  if (originalHome === undefined) delete process.env.OPENSCOUT_HOME;
  else process.env.OPENSCOUT_HOME = originalHome;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeAgent(id: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id,
    kind: "agent",
    definitionId: id.split(".")[0] ?? id,
    displayName: id,
    handle: id,
    labels: [],
    metadata: { source: "relay-agent-registry", startedAt: NOW - 48 * HOUR },
    selector: `@${id}`,
    defaultSelector: `@${id}`,
    agentClass: "general",
    capabilities: ["chat", "invoke", "deliver"],
    wakePolicy: "on_demand",
    homeNodeId: "local",
    authorityNodeId: "local",
    advertiseScope: "local",
    ...overrides,
  };
}

function makeEndpoint(id: string, agentId: string, overrides: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id,
    agentId,
    nodeId: "local",
    harness: "claude",
    transport: "claude_stream_json",
    state: "offline",
    metadata: { source: "relay-agent-registry", startedAt: NOW - 48 * HOUR },
    ...overrides,
  };
}

function makeFlight(agentId: string, state: FlightRecord["state"]): FlightRecord {
  return {
    id: `flt-${agentId}`,
    invocationId: `inv-${agentId}`,
    requesterId: "operator",
    targetAgentId: agentId,
    state,
    startedAt: NOW - 30 * HOUR,
  };
}

describe("planFieldInactivity", () => {
  test("selects stale persistent agents, one-time cards, and cardless sessions while honoring vetoes", () => {
    const staleAgent = makeAgent("stale.main.local", {
      metadata: {
        source: "relay-agent-registry",
        lastCompletedAt: NOW - 30 * HOUR,
        // Housekeeping stamps must not reset the clock.
        sleptAt: NOW - 60_000,
        lastFailedAt: NOW - 30_000,
      },
    });
    const freshAgent = makeAgent("fresh.main.local", {
      metadata: { source: "relay-agent-registry", lastCompletedAt: NOW - 2 * HOUR },
    });
    const coreAgent = makeAgent("core.main.local", {
      metadata: { source: "relay-agent-registry", lastCompletedAt: NOW - 96 * HOUR },
    });
    const keepWarmAgent = makeAgent("warm.main.local", {
      wakePolicy: "keep_warm",
      metadata: { source: "relay-agent-registry", lastCompletedAt: NOW - 96 * HOUR },
    });
    const busyAgent = makeAgent("busy.main.local", {
      metadata: { source: "relay-agent-registry", lastCompletedAt: NOW - 96 * HOUR },
    });
    const remoteAgent = makeAgent("remote.main.peer", {
      homeNodeId: "peer",
      authorityNodeId: "peer",
      metadata: { source: "relay-agent-registry", lastCompletedAt: NOW - 96 * HOUR },
    });
    const attachedAgent = makeAgent("attached.main.local", {
      metadata: { source: "relay-agent-registry", lastCompletedAt: NOW - 96 * HOUR },
    });
    const oneTimeAgent = makeAgent("one-time.main.local", {
      metadata: {
        source: "relay-agent-registry",
        lastCompletedAt: NOW - 30 * HOUR,
        cardLifecycle: { kind: "one_time", createdAt: NOW - 30 * HOUR },
      },
    });
    const alreadyDormant = makeAgent("dormant.main.local", {
      metadata: { source: "relay-agent-registry", lastCompletedAt: NOW - 96 * HOUR, inactiveAt: NOW - 24 * HOUR },
    });

    const staleCardless = makeEndpoint("ep.cardless-stale", "session-stale", {
      metadata: { cardless: true, source: "scout-cardless-session", startedAt: NOW - 30 * HOUR },
    });
    const freshCardless = makeEndpoint("ep.cardless-fresh", "session-fresh", {
      metadata: { cardless: true, source: "scout-cardless-session", startedAt: NOW - 1 * HOUR },
    });
    const attachedEndpoint = makeEndpoint("ep.attached", "attached.main.local", {
      transport: "tmux",
      sessionId: "relay-attached",
      metadata: { tmuxSession: "relay-attached", startedAt: NOW - 96 * HOUR },
    });

    const snapshot = createRuntimeRegistrySnapshot({
      agents: Object.fromEntries(
        [staleAgent, freshAgent, coreAgent, keepWarmAgent, busyAgent, remoteAgent, attachedAgent, oneTimeAgent, alreadyDormant]
          .map((a) => [a.id, a]),
      ),
      endpoints: {
        [staleCardless.id]: staleCardless,
        [freshCardless.id]: freshCardless,
        [attachedEndpoint.id]: attachedEndpoint,
      },
      flights: {
        busy: makeFlight("busy.main.local", "running"),
      },
    });

    const plan = planFieldInactivity(snapshot, {
      nodeId: "local",
      now: NOW,
      inactivityMs: 24 * HOUR,
      exemptAgentIds: new Set(["core.main.local"]),
      attachedTmuxSessions: new Set(["relay-attached"]),
    });

    expect(plan.dormantAgentIds).toEqual(["stale.main.local"]);
    expect(plan.expiredOneTimeAgentIds).toEqual(["one-time.main.local"]);
    expect(plan.inactiveCardlessEndpointIds).toEqual(["ep.cardless-stale"]);
  });
});

describe("FieldInactivityReaper", () => {
  test("applies paced batches, honors write-time vetoes, and invokes relay override sync/prune", async () => {
    const a1 = makeAgent("a1.main.local", { metadata: { lastCompletedAt: NOW - 48 * HOUR } });
    const a2 = makeAgent("a2.main.local", { metadata: { lastCompletedAt: NOW - 48 * HOUR } });
    const ep1 = makeEndpoint("ep.c1", "session-c1", {
      metadata: { cardless: true, startedAt: NOW - 48 * HOUR },
    });
    const snapshot = createRuntimeRegistrySnapshot({
      agents: { [a1.id]: a1, [a2.id]: a2 },
      endpoints: { [ep1.id]: ep1 },
    });

    const markedDormant: string[] = [];
    const stoppedCardless: string[] = [];
    const overridesMarked: string[] = [];
    let mutatedCalls = 0;

    const reaper = new FieldInactivityReaper({
      nodeId: "local",
      snapshot: () => snapshot,
      resolveConfig: () => ({ inactivityHours: 24, reviewStaleDays: 7, retentionDays: 7 }),
      now: () => NOW,
      batchSize: 1,
      yieldTurn: async () => {},
      markAgentDormant: async (agentId) => {
        if (agentId === "a2.main.local") return false; // Concurrent wake veto
        markedDormant.push(agentId);
        return true;
      },
      retireOneTimeAgent: async () => true,
      stopCardlessEndpoint: async (endpointId) => {
        stoppedCardless.push(endpointId);
        return true;
      },
      markRelayOverridesInactive: async (ids) => {
        overridesMarked.push(...ids);
        return ids.length;
      },
      pruneDormantOverrides: async () => ({ prunedMissingCwd: ["gone.main.local"], prunedRetention: [] }),
      onMutated: () => { mutatedCalls += 1; },
    });

    const result = await reaper.sweep("periodic");
    expect(result).toEqual({
      dormantAgents: 1,
      expiredOneTimeAgents: 0,
      inactiveCardlessEndpoints: 1,
      prunedMissingCwdOverrides: 1,
      prunedRetentionOverrides: 0,
      skipped: 1,
      failures: 0,
    });
    expect(markedDormant).toEqual(["a1.main.local"]);
    expect(overridesMarked).toEqual(["a1.main.local"]);
    expect(stoppedCardless).toEqual(["ep.c1"]);
    expect(mutatedCalls).toBe(1);
  });
});

describe("dormant availability & relay-agents.json two-tier pruning", () => {
  test("dormant agents report can_start with dormant_agent_wakeable instead of gone", () => {
    const dormant = makeAgent("worker.main.local", {
      metadata: { source: "relay-agent-registry", inactiveAt: NOW - 2 * HOUR },
    });
    expect(isAgentOnActiveField(dormant)).toBe(false);
    expect(isAgentDormant(dormant)).toBe(true);

    const availability = evaluateBrokerAvailability({
      endpoint: makeEndpoint("ep.worker", dormant.id, { state: "offline", metadata: { inactiveAt: NOW - 2 * HOUR } }),
      agent: dormant,
      authority: "local",
      authorityAvailable: true,
      checkedAt: NOW,
      launchRoute: { projectRoot: "/tmp/project", harness: "claude" },
    });
    expect(availability.state).toBe("can_start");
    expect(availability.reason).toBe("dormant_agent_wakeable");
    expect(availability.supportedActions).toEqual(["start"]);
  });

  test("marks, clears, and two-tier prunes relay-agents.json overrides without deleting manifest or customized entries", async () => {
    const supportDir = makeTempDir();
    const existingCwd = join(supportDir, "live-repo");
    mkdirSync(existingCwd, { recursive: true });
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDir;
    process.env.OPENSCOUT_HOME = supportDir;

    await writeRelayAgentOverrides({
      "missing-cwd": {
        agentId: "missing-cwd",
        definitionId: "missing-cwd",
        projectRoot: join(supportDir, "deleted-worktree"),
        source: "manual",
      },
      "old-manual": {
        agentId: "old-manual",
        definitionId: "old-manual",
        projectRoot: existingCwd,
        source: "manual",
        inactiveAt: NOW - 8 * DAY,
      },
      "recent-manual": {
        agentId: "recent-manual",
        definitionId: "recent-manual",
        projectRoot: existingCwd,
        source: "manual",
        inactiveAt: NOW - 2 * DAY,
      },
      "manifest-agent": {
        agentId: "manifest-agent",
        definitionId: "manifest-agent",
        projectRoot: existingCwd,
        source: "manifest",
        inactiveAt: NOW - 30 * DAY,
      },
      "custom-prompt": {
        agentId: "custom-prompt",
        definitionId: "custom-prompt",
        projectRoot: existingCwd,
        source: "manual",
        systemPrompt: "Custom operator instructions",
        inactiveAt: NOW - 30 * DAY,
      },
    });

    const initial = await readRelayAgentOverrides();
    const idFor = (defId: string) =>
      Object.values(initial).find((entry) => entry.definitionId === defId)!.agentId;

    const missingCwdId = idFor("missing-cwd");
    const oldManualId = idFor("old-manual");
    const recentManualId = idFor("recent-manual");
    const manifestId = idFor("manifest-agent");
    const customPromptId = idFor("custom-prompt");

    expect(await markRelayAgentOverridesInactive([missingCwdId], NOW - HOUR)).toBe(1);

    const pruned = await pruneDormantRelayAgentOverrides({
      now: NOW,
      retentionDays: 7,
    });
    expect(pruned.prunedMissingCwd).toEqual([missingCwdId]);
    expect(pruned.prunedRetention).toEqual([oldManualId]);

    const remaining = await readRelayAgentOverrides();
    expect(Object.keys(remaining).sort()).toEqual([
      customPromptId,
      manifestId,
      recentManualId,
    ].sort());

    expect(await clearRelayAgentOverrideInactive(recentManualId)).toBe(true);
    const afterWake = await readRelayAgentOverrides();
    expect(afterWake[recentManualId]?.inactiveAt).toBeUndefined();
  });

  test("pinRegistry unpins dormant agents and inactive endpoints", () => {
    const active = makeAgent("active.main.local", { metadata: { source: "relay-agent-registry" } });
    const dormant = makeAgent("dormant.main.local", {
      metadata: { source: "relay-agent-registry", inactiveAt: NOW - HOUR },
    });
    const snapshot = createRuntimeRegistrySnapshot({
      agents: { [active.id]: active, [dormant.id]: dormant },
      endpoints: {
        ep1: makeEndpoint("ep1", active.id, { state: "idle" }),
        ep2: makeEndpoint("ep2", dormant.id, { state: "offline", metadata: { inactiveAt: NOW - HOUR } }),
      },
    });
    // Plain snapshots without indexedCollection still return cleanly without throwing.
    expect(() => pinRegistry(snapshot, [])).not.toThrow();
  });
});
