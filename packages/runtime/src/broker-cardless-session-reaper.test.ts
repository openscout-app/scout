import { expect, test } from "bun:test";
import type { AgentEndpoint } from "@openscout/protocol";

import { createRuntimeRegistrySnapshot } from "./registry.js";
import { lastSessionActivity } from "./broker-cardless-session-reaper.js";

test("a completed flight extends the idle clock; a human work update does not", () => {
  const endpoint: AgentEndpoint = {
    id: "endpoint", agentId: "session-old", nodeId: "local", transport: "codex_app_server",
    harness: "codex", state: "idle", metadata: { cardless: true, startedAt: 1_000 },
  };
  const snapshot = createRuntimeRegistrySnapshot({
    flights: {
      flight: {
        id: "flight", invocationId: "ask", requesterId: "operator", targetAgentId: endpoint.agentId,
        state: "completed", completedAt: 2_000,
      },
    },
    collaborationRecords: {
      work: {
        id: "work", kind: "work_item", state: "waiting", title: "Pending acceptance",
        ownerId: endpoint.agentId, createdById: "operator", acceptanceState: "accepted",
        createdAt: 1_000, updatedAt: 3_000,
      },
    },
  });
  expect(lastSessionActivity(snapshot, endpoint)).toBe(2_000);
});
