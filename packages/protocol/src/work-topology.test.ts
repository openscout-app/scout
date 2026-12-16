import { describe, expect, test } from "bun:test";
import { deriveWorkTopology, normalizeWorkTopologyPhase } from "./work-topology.ts";

describe("work-topology", () => {
  test("classifies a single flight as solo", () => {
    const topology = deriveWorkTopology({
      rootWorkId: "work-1",
      members: [
        {
          flightId: "flt-1",
          workId: "work-1",
          label: "Investigate bug",
          agentId: "coder.mini",
          harness: "claude",
          state: "running",
          phase: "running",
          terminal: false,
          startedAt: 1000,
        },
      ],
    });
    expect(topology.kind).toBe("solo");
    expect(topology.isSwarm).toBe(false);
    expect(topology.memberCount).toBe(1);
    expect(topology.activeCount).toBe(1);
  });

  test("classifies sequential attempts on one agent and work item as relay", () => {
    const topology = deriveWorkTopology({
      rootWorkId: "work-1",
      members: [
        {
          flightId: "flt-1",
          workId: "work-1",
          label: "Attempt 1",
          agentId: "coder.mini",
          state: "failed",
          phase: "failed",
          terminal: true,
          startedAt: 1000,
          completedAt: 2000,
        },
        {
          flightId: "flt-2",
          workId: "work-1",
          label: "Attempt 2",
          agentId: "coder.mini",
          state: "completed",
          phase: "completed",
          terminal: true,
          startedAt: 3000,
          completedAt: 4000,
        },
      ],
    });
    expect(topology.kind).toBe("relay");
    expect(topology.isSwarm).toBe(false);
    expect(topology.completedCount).toBe(1);
    expect(topology.failedCount).toBe(1);
  });

  test("classifies multi-agent or parallel fan-out as swarm", () => {
    const topology = deriveWorkTopology({
      rootWorkId: "work-root",
      members: [
        {
          flightId: "flt-a",
          workId: "work-a",
          label: "Page /overview",
          agentId: "designer-1.mini",
          state: "running",
          phase: "running",
          terminal: false,
          startedAt: 1000,
        },
        {
          flightId: "flt-b",
          workId: "work-b",
          label: "Page /settings",
          agentId: "designer-2.mini",
          state: "queued",
          phase: "queued",
          terminal: false,
          startedAt: 1100,
        },
      ],
    });
    expect(topology.kind).toBe("swarm");
    expect(topology.isSwarm).toBe(true);
    expect(topology.memberCount).toBe(2);
    expect(topology.activeCount).toBe(2);
  });

  test("classifies a design sweep run as swarm even during single-page calibration", () => {
    const topology = deriveWorkTopology({
      rootWorkId: "work-sweep-root",
      sweepRunId: "sweep-1",
      members: [
        {
          workId: "work-sweep-1-home",
          label: "/home",
          state: "waiting",
          phase: "waiting",
          terminal: false,
          round: 1,
        },
      ],
    });
    expect(topology.kind).toBe("swarm");
    expect(topology.isSwarm).toBe(true);
    expect(topology.waitingCount).toBe(1);
  });

  test("normalizes broker and work states into topology phases", () => {
    expect(normalizeWorkTopologyPhase("done")).toBe("completed");
    expect(normalizeWorkTopologyPhase("working")).toBe("running");
    expect(normalizeWorkTopologyPhase("pending_review")).toBe("waiting");
    expect(normalizeWorkTopologyPhase("dispatching")).toBe("waking");
    expect(normalizeWorkTopologyPhase("timed_out")).toBe("failed");
    expect(normalizeWorkTopologyPhase("canceled")).toBe("cancelled");
    expect(normalizeWorkTopologyPhase("queued")).toBe("queued");
  });
});

describe("work-topology threads", () => {
  const member = (id: string, extra: Record<string, unknown> = {}) => ({
    flightId: `flt-${id}`, workId: `work-${id}`, label: id, agentId: "coder.mini", harness: "claude",
    state: "running", phase: "running" as const, terminal: false, startedAt: 1000, ...extra,
  });

  test("parallel errands in threads of one DM are threads, not a swarm", () => {
    const topology = deriveWorkTopology({
      members: [member("a", { threadParentConversationId: "dm-1" }), member("b", { threadParentConversationId: "dm-1" })],
    });
    expect(topology.kind).toBe("threads");
    expect(topology.isSwarm).toBe(false);
  });

  test("members from different DMs or without a thread keep the swarm rule", () => {
    expect(deriveWorkTopology({
      members: [member("a", { threadParentConversationId: "dm-1" }), member("b")],
    }).kind).toBe("swarm");
    expect(deriveWorkTopology({
      members: [member("a", { threadParentConversationId: "dm-1" }), member("b", { threadParentConversationId: "dm-2" })],
    }).kind).toBe("swarm");
  });

  test("a board or sweep still makes thread members a swarm", () => {
    const topology = deriveWorkTopology({
      boardChannel: "board-1",
      members: [member("a", { threadParentConversationId: "dm-1" }), member("b", { threadParentConversationId: "dm-1" })],
    });
    expect(topology.kind).toBe("swarm");
  });
});
