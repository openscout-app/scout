import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { RouteOptions, RouteResult } from "@openscout/runtime/routing";
import type { loadScoutCheck, ScoutCheckOptions } from "../../lib/core/mesh/check.ts";
import { deferred } from "../lazy.ts";

const attribution = deferred(() => import("@openscout/runtime/attribution"));
const knowledge = deferred(() => import("@openscout/runtime/knowledge"));
const meshCheck = deferred(() => import("../../lib/core/mesh/check.ts"));
const routing = deferred(() => import("@openscout/runtime/routing"));

export type RoutingToolDependencies = {
  where: (topic: string, options: RouteOptions) => RouteResult | Promise<RouteResult>;
  check: (options: ScoutCheckOptions) => ReturnType<typeof loadScoutCheck>;
};

export function routingToolDependencies(brokerUrl: string): RoutingToolDependencies {
  return {
    where: async (topic, options) => {
      const [{ RoutingStore, resolveRoute, disabledRouteResult }, { knowledgeIndexEnabled }, { resolveLiveAttributionRoute }] = await Promise.all([
        routing(),
        knowledge(),
        attribution(),
      ]);
      if (!knowledgeIndexEnabled()) {
        const live = resolveLiveAttributionRoute(topic, options);
        return live ? live.result : disabledRouteResult(topic);
      }
      const store = new RoutingStore();
      try {
        const resolved = resolveRoute(store, topic, options);
        if (resolved.outcome !== "none") return resolved;
        const live = resolveLiveAttributionRoute(topic, options);
        return live ? live.result : resolved;
      } finally {
        store.close();
      }
    },
    check: async (options) => (await meshCheck()).loadScoutCheck(options, { brokerUrl }),
  };
}

const whereInput = z.object({ topic: z.string().min(1).max(32768), machine: z.string().optional(), kind: z.enum(["project", "agent", "session"]).optional() });
const checkInput = z.object({ topic: z.string().max(32768).optional(), machine: z.string().optional(), since: z.string().optional().describe("Lookback duration, for example 2h or 30m") });

/** Advisory reads only. Neither tool indexes transcripts, dispatches or restarts. */
export function registerRoutingTools(server: McpServer, deps: RoutingToolDependencies) {
  const annotations = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool("where", {
    title: "Find a Scout topic",
    description: "Return up to three scored local projects, agents or sessions for a topic. Advisory shortlist, not identity or live status. Refresh explicitly with scout where index. Scores are not probabilities.",
    inputSchema: whereInput,
    annotations,
  }, async (input: unknown) => {
    const { topic, ...options } = whereInput.parse(input);
    const result = await deps.where(topic, options);
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
  });
  server.registerTool("check", {
    title: "Check live Scout work",
    description: "Read bounded live work by machine. With a topic, run where first and read the leader or similarly scored candidates. Unlike the broker timeline (latest) or agent roster (who), this probes live node-state. Topic coverage is local-only until mesh digests exist.",
    inputSchema: checkInput,
    annotations,
  }, async (input: unknown) => {
    const { since, ...options } = checkInput.parse(input);
    const { parseCheckSince } = await meshCheck();
    const result = await deps.check({ ...options, ...(since === undefined ? {} : { since: parseCheckSince(since) }) });
    return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result };
  });
}
