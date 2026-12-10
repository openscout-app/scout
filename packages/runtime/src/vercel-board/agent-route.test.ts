import { expect, test } from "bun:test";
import type { AgentDefinition } from "@openscout/protocol";
import { vercelBoardAgentRoute } from "./agent-route.js";

const card = (id: string) => ({ id, displayName: id } as AgentDefinition);
const canonical = "session-abc.main.laptop";

const deps = (unavailable: string | null = null) => ({
  agent: (id: string) => id === canonical ? card(canonical) : undefined,
  resolveLabel: (label: string) => label === "session-abc" ? { kind: "resolved" as const, agent: card(canonical) }
    : label === "twin" ? { kind: "ambiguous" as const, candidates: [card("twin.a"), card("twin.b")] }
    : { kind: "unparseable" as const },
  unavailable: () => unavailable === null ? null : { agentId: canonical, displayName: canonical, reason: "unknown" as const, detail: unavailable, endpointState: "online" as const },
});

test("a bare session name resolves to the agent card a dispatch routes to", () => {
  expect(vercelBoardAgentRoute("session-abc", deps())).toEqual({ agentId: canonical, state: "routable" });
  expect(vercelBoardAgentRoute(canonical, deps())).toEqual({ agentId: canonical, state: "routable" });
});

test("an agent the runtime cannot reach says why, and a name that is no agent or several says so", () => {
  expect(vercelBoardAgentRoute("session-abc", deps("Session Abc is Gone: busy_without_queue.  Start fresh."))).toEqual({
    agentId: canonical, state: "unroutable", detail: "Session Abc is Gone: busy_without_queue. Start fresh." });
  expect(vercelBoardAgentRoute("recipes-heisenberg", deps())).toMatchObject({ agentId: "recipes-heisenberg", state: "unknown", detail: expect.stringContaining("no Scout agent card is named recipes-heisenberg") });
  expect(vercelBoardAgentRoute("twin", deps())).toMatchObject({ state: "ambiguous", candidates: ["twin.a", "twin.b"] });
});
