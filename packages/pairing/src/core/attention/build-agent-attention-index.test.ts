import { expect, mock, test } from "bun:test";
import type { AgentEndpoint } from "@openscout/protocol";
import type { ScoutBrokerContext } from "../broker/service.ts";

const question = (id: string) => ({
  session: { id, name: id, adapterType: "codex", status: "active" },
  turns: [{ id: `${id}-turn`, sessionId: id, status: "started", startedAt: 1, blocks: [{ status: "completed", block: {
    id: `${id}-block`, turnId: `${id}-turn`, index: 0, status: "completed", type: "question", question: `Ask ${id}?`, options: [],
    multiSelect: false, questionStatus: "awaiting_answer",
  } }] }],
});
let sessions: string[] = [];
mock.module("../../pairing.ts", () => ({ getScoutWebPairingSessionSnapshots: async () => sessions.map(question) }));
// What the store last recorded, which the live registry overrides.
mock.module("../../db/agents.ts", () => ({ queryAgentIdsByEndpointSessionId: () => new Map([["moved", "before"], ["stored", "archived"]]) }));
mock.module("../../db/fleet.ts", () => ({ queryOperatorAttentionRows: () => [] }));
const { buildAgentAttentionIndexSnapshot } = await import("./build-agent-attention-index.ts");

test("each session's ask goes to the agent whose preferred endpoint holds it now", async () => {
  const endpoint = (id: string, agentId: string, state: string, sessionId: string) => ({ id, agentId, state, sessionId }) as AgentEndpoint;
  const endpoints = [
    endpoint("1", "after", "offline", "stored"), endpoint("2", "after", "active", " moved "),
    // Two agents claim one session: the later one has it.
    endpoint("3", "first", "idle", "shared"), endpoint("4", "second", "idle", "shared"),
  ];
  const broker = { snapshot: {
    agents: Object.fromEntries(["before", "after", "first", "second"].map((id) => [id, { id }])),
    endpoints: Object.fromEntries(endpoints.map((record) => [record.id, record])),
  } } as unknown as ScoutBrokerContext;

  sessions = ["moved", "stored", "shared", "unknown"];
  const asks = async (context: ScoutBrokerContext | null) =>
    Object.fromEntries([...await buildAgentAttentionIndexSnapshot(context)].map(([id, entry]) => [id, entry.ask]));
  expect(await asks(broker)).toEqual({ after: "Ask moved?", archived: "Ask stored?", second: "Ask shared?" });
  expect(await asks(null)).toEqual({ before: "Ask moved?", archived: "Ask stored?" });
  sessions = [];
  expect(await asks(broker)).toEqual({});
});
