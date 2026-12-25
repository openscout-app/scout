import { expect, mock, test } from "bun:test";

let context: unknown = null;
const realBroker = await import("../broker/service.ts");
mock.module("../broker/service.ts", () => ({
  ...realBroker,
  loadScoutBrokerContext: async () => context,
}));
mock.module("../attention/build-agent-attention-index.ts", () => ({
  createAgentAttentionIndexReader: () => async () => new Map(),
}));

const { getScoutMobileAgents, getScoutMobileSessions } = await import("./service.ts");

test("an unavailable runtime fails agent and session reads instead of returning empty lists", async () => {
  context = null;
  await expect(getScoutMobileAgents()).rejects.toThrow("unavailable");
  await expect(getScoutMobileSessions()).rejects.toThrow("unavailable");
});

test("a successful empty read stays an empty list", async () => {
  context = {
    baseUrl: "http://fixture",
    node: { id: "node-1" },
    snapshot: { agents: {}, endpoints: {}, conversations: {}, messages: {}, flights: {}, actors: {}, bindings: {}, collaborationRecords: {} },
  };
  expect(await getScoutMobileAgents()).toEqual([]);
  expect(await getScoutMobileSessions()).toEqual([]);
});
