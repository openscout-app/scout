import type { AgentDefinition, AgentEndpoint, InvocationRequest, MessageRecord, NodeDefinition, RouteAliasBinding } from "@openscout/protocol";
import { requestScoutBrokerJson } from "../broker-api.js";
import { resolveBrokerSocketPathForBaseUrl } from "../broker-process-manager.js";
import { ROUTE_EXTRACTOR_VERSION, RoutingStore } from "./store.js";
import type { RoutingRefreshInput, RoutingSnapshot } from "./refresh.js";

export type RoutingRead = <T>(path: string) => Promise<T>;

type SpinePageResponse = {
  items?: Array<Record<string, unknown>>;
  hasMore?: boolean;
  nextCursor?: string | null;
};

async function readSpinePages(readJson: RoutingRead, collectionPath: string, maxPages = 50): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  let before: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({ limit: "200" });
    if (before) params.set("before", before);
    const res = await readJson<SpinePageResponse>(`${collectionPath}?${params.toString()}`);
    if (!res || !Array.isArray(res.items)) {
      throw new Error(`Broker returned an invalid Spine page for ${collectionPath}`);
    }
    out.push(...res.items);
    if (!res.hasMore || !res.nextCursor) break;
    before = res.nextCursor;
  }
  return out;
}

async function readRoutingSnapshotViaSpine(readJson: RoutingRead, since: number): Promise<RoutingSnapshot> {
  const [nodeRows, actorRows, endpointRows, invocationRows, messageList] = await Promise.all([
    readSpinePages(readJson, "/v1/nodes"),
    readSpinePages(readJson, "/v1/actor"),
    readSpinePages(readJson, "/v1/endpoint"),
    readSpinePages(readJson, "/v1/invocation", 25),
    readJson<MessageRecord[]>(`/v1/messages?limit=500${since > 0 ? `&since=${since}` : ""}`),
  ]);

  const nodes: Record<string, NodeDefinition> = {};
  for (const row of nodeRows) {
    if (typeof row.id === "string" && row.id) {
      nodes[row.id] = row as unknown as NodeDefinition;
    }
  }

  const agents: Record<string, AgentDefinition> = {};
  for (const row of actorRows) {
    const legacyAgent = row._legacyAgent && typeof row._legacyAgent === "object" && !Array.isArray(row._legacyAgent)
      ? (row._legacyAgent as Record<string, unknown>)
      : null;
    if (legacyAgent && typeof legacyAgent.id === "string" && legacyAgent.id) {
      agents[legacyAgent.id] = legacyAgent as unknown as AgentDefinition;
    } else if (row.kind === "agent" && typeof row.id === "string" && row.id) {
      agents[row.id] = row as unknown as AgentDefinition;
    }
  }

  const endpoints: Record<string, AgentEndpoint> = {};
  for (const row of endpointRows) {
    if (typeof row.id === "string" && row.id) {
      const agentId = typeof row.agentId === "string" ? row.agentId : (typeof row.actorId === "string" ? row.actorId : "");
      endpoints[row.id] = { ...(row as unknown as AgentEndpoint), agentId };
    }
  }

  const invocations: Record<string, InvocationRequest> = {};
  for (const row of invocationRows) {
    const inv = row as unknown as InvocationRequest;
    if (!inv?.id) continue;
    if (since > 0 && typeof inv.createdAt === "number" && inv.createdAt < since) continue;
    invocations[inv.id] = inv;
  }

  const messages: Record<string, MessageRecord> = {};
  if (Array.isArray(messageList)) {
    for (const msg of messageList) {
      if (msg?.id) messages[msg.id] = msg;
    }
  }

  return { nodes, agents, endpoints, messages, invocations };
}

/** A broker-owned read API, never a second writer/reader of broker.sqlite. */
export async function readRoutingBrokerSource(store: RoutingStore, brokerUrl: string, full = false, read?: RoutingRead): Promise<RoutingRefreshInput> {
  const readJson: RoutingRead = read ?? (<T>(path: string) => requestScoutBrokerJson<T>(brokerUrl, path, {
    socketPath: resolveBrokerSocketPathForBaseUrl(brokerUrl), signal: AbortSignal.timeout(60_000),
  }));
  const startedAt = Date.now();
  const node = await readJson<NodeDefinition>("/v1/node");
  if (!node?.id) throw new Error("Broker returned no local node identity");
  const cursor = store.cursor("broker", 0);
  const stale = !Number.isFinite(cursor) || cursor < 0 || cursor > startedAt || store.meta("nodeId", node.id) !== node.id;
  const rebuild = full || stale || store.meta<string>("extractor", "") !== ROUTE_EXTRACTOR_VERSION;
  const since = rebuild ? 0 : Math.max(0, cursor - 1_000);
  const snapshot = await readRoutingSnapshotViaSpine(readJson, since);
  if (!snapshot?.agents || !snapshot.endpoints || !snapshot.nodes || !snapshot.messages || !snapshot.invocations) {
    throw new Error("Broker returned an incomplete routing source snapshot; cursor not advanced");
  }
  const warnings = stale ? ["Reset stale broker cursor"] : [];
  const aliases: RouteAliasBinding[] = [];
  const roots = new Set(Object.values(snapshot.agents).filter((a) => a.homeNodeId === node.id)
    .map((a) => a.metadata?.projectRoot).filter((s): s is string => typeof s === "string"));
  for (const endpoint of Object.values(snapshot.endpoints)) if (endpoint.nodeId === node.id && endpoint.projectRoot) roots.add(endpoint.projectRoot);
  // This is an explicit refresh, not a broker timer or a live-route hot path.
  for (const projectRoot of roots) {
    try {
      const response = await readJson<{ bindings: RouteAliasBinding[] }>(`/v1/aliases?${new URLSearchParams({ projectRoot, nodeId: node.id, limit: "1000" })}`);
      if (!Array.isArray(response.bindings)) throw new Error("Invalid alias response");
      aliases.push(...response.bindings);
      if (response.bindings.length >= 1000) warnings.push(`Alias coverage capped: ${projectRoot}`);
    } catch (error) { warnings.push(`Aliases unavailable for ${projectRoot}: ${String(error)}`); }
  }
  // Save the request start, not finish or max event time. Inclusive overlap plus
  // content-addressed source keys makes concurrent arrivals safe to replay.
  return { node, snapshot, aliases, full: rebuild, brokerCursor: startedAt, warnings };
}
