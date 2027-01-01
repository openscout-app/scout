import { hasRetiredEndpointRegistration } from "./broker-endpoint-selection.js";
import { createServer } from "node:http";
import { join } from "node:path";
import { BrokerChatListening, ChatListeningError } from "./broker-chat-listening.js";
import { createRoomHttpSource, type RoomHttpGet, type RoomHttpPost } from "./room-listening-http-source.js";
import { createListeningSessionObserver, endpointListeningFacing } from "./broker-chat-listening-binding.js";
import { handleChatListeningRoute } from "./broker-chat-listening-routes.js";
import type { ListeningDeliveryAdapter, NativeTurnObservation } from "./room-listening-delivery.js";
import type { readHerdrTopology } from "./system-probes/herdr.js";

/** All polling, credential custody and state serialization run in this process,
 * not in the comms broker. Room content always comes from its HTTP authority.
 * Local binding metadata uses message-free broker APIs, never direct SQLite. */
export function createRoomListeningService(options: {
  controlHome: string; brokerUrl: string;
  fetcher?: typeof fetch; roomGet?: RoomHttpGet; roomPost?: RoomHttpPost; herdr?: typeof readHerdrTopology;
  now?: () => number;
}) {
  const broker = new URL(options.brokerUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(broker.hostname) || broker.username || broker.password
    || !["http:", "https:"].includes(broker.protocol)) throw new Error("Listening requires a loopback broker health URL");
  // Pin localhost; no resolver or redirected peer may choose the node identity.
  if (broker.hostname === "localhost") broker.hostname = "127.0.0.1";
  async function nodeId() {
    const response = await (options.fetcher ?? fetch)(new URL("/health", broker), { redirect: "error", signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new ChatListeningError("source_unavailable");
    const health = await response.json() as { nodeId?: unknown };
    if (typeof health.nodeId !== "string" || !health.nodeId) throw new ChatListeningError("source_unavailable");
    return health.nodeId;
  }
  async function readActor(id: string) {
    const response = await (options.fetcher ?? fetch)(new URL(`/v1/actor/${encodeURIComponent(id)}`, broker), { redirect: "error", signal: AbortSignal.timeout(3000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new ChatListeningError("identity_unavailable");
    const payload = await response.json() as { record?: { kind?: unknown; metadata?: { cardless?: unknown } } };
    return payload?.record ?? null;
  }
  async function endpoints(endpointId?: string): Promise<import("@openscout/protocol").AgentEndpoint[]> {
    if (endpointId) {
      const response = await (options.fetcher ?? fetch)(new URL(`/v1/endpoint/${encodeURIComponent(endpointId)}`, broker), { redirect: "error", signal: AbortSignal.timeout(3000) });
      if (response.status === 404) return [];
      if (!response.ok) throw new ChatListeningError("identity_unavailable");
      const payload = await response.json() as { record?: unknown };
      if (!payload?.record || typeof payload.record !== "object") throw new ChatListeningError("identity_unavailable");
      return [payload.record as import("@openscout/protocol").AgentEndpoint];
    }
    const items: import("@openscout/protocol").AgentEndpoint[] = [];
    let before: string | undefined;
    const seenCursors = new Set<string>();
    for (let page = 0; page < 100; page += 1) {
      const url = new URL("/v1/endpoint", broker);
      url.searchParams.set("limit", "250");
      if (before) url.searchParams.set("before", before);
      const response = await (options.fetcher ?? fetch)(url, { redirect: "error", signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new ChatListeningError("identity_unavailable");
      const value = await response.json() as { items?: unknown; hasMore?: boolean; nextBefore?: string };
      if (!Array.isArray(value.items)) throw new ChatListeningError("identity_unavailable");
      for (const item of value.items) {
        if (item && typeof item === "object") items.push(item as import("@openscout/protocol").AgentEndpoint);
      }
      if (!value.hasMore) break;
      const next = typeof value.nextBefore === "string" ? value.nextBefore.trim() : "";
      if (!next || next === before || seenCursors.has(next)) throw new ChatListeningError("identity_unavailable");
      seenCursors.add(next);
      before = next;
    }
    return items;
  }
  function nativeRequest(body: { endpointId?: string; action: "revive" | "steer"; sessionId?: string; token?: string; prompt: string }): ReturnType<ListeningDeliveryAdapter["submit"]>;
  function nativeRequest(body: { endpointId: string }): Promise<NativeTurnObservation>;
  async function nativeRequest(body: unknown): Promise<unknown> {
    const response = await (options.fetcher ?? fetch)(new URL("/v1/native-session-attention", broker), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("native_owner_unavailable");
    return response.json();
  }
  const herdr = options.herdr ?? (async (session: string) =>
    (await import("./system-probes/herdr.js")).readHerdrTopology(session));
  return new BrokerChatListening({
    path: join(options.controlHome, "chat-listening", "state.json"), sourceKind: "room-http-v1",
    now: options.now,
    isDurableAgent: async id => {
      try {
        const actor = await readActor(id);
        return actor?.kind === "agent" && actor?.metadata?.cardless !== true && !id.startsWith("session-");
      } catch { return undefined; } // Unknown liveness never ends delegated room ingestion.
    },
    deriveFacing: async id => {
      const localNode = await nodeId();
      const live = (await endpoints())
        .filter(e => e.agentId === id && e.nodeId === localNode && ["idle", "active", "working", "waiting"].includes(e.state));
      return live.length === 1 ? endpointListeningFacing(live[0]) : undefined;
    },
    observeSession: async binding => {
      if (binding.herdrSession && binding.pane) return createListeningSessionObserver({ herdr, nodeId: "", endpoints: () => [] })(binding);
      try {
        const localNode = await nodeId(), observedEndpoints = await endpoints(binding.endpointId);
        const proof = await createListeningSessionObserver({ herdr, nodeId: localNode,
          endpoints: () => observedEndpoints,
        })(binding);
        const endpoint = observedEndpoints.find(e => e.id === proof.endpointId);
        if (proof.availability === "available" && endpoint?.metadata?.placement === "background") {
          // Identity enrollment remains metadata proof; only positive owner death
          // overrides it. Missing owner after broker restart is not proof of death.
          const native = await nativeRequest({ endpointId: endpoint.id }).catch(() => null);
          if (native?.state === "gone") return { availability: "unavailable" };
        }
        return proof;
      } catch { return { availability: "unknown" }; }
    },
    delivery: {
      observe: async (agentId, binding) => {
        if (binding.facing === "operator" || binding.herdrSession || binding.pane) return { state: "unsupported", facing: "operator" };
        const localNode = await nodeId();
        const candidates = (await endpoints(binding.mode === "session" ? binding.endpointId : undefined)).filter(e =>
          e.nodeId === localNode && (binding.mode === "agent" ? e.agentId === agentId
            : [e.sessionId, e.metadata?.nativeSessionId, e.metadata?.externalSessionId].includes(binding.sessionId))
          && !hasRetiredEndpointRegistration(e)
          && (binding.mode === "session" || !["stopped", "superseded"].includes(e.state)));
        if (candidates.length !== 1) return { state: "unknown" };
        const endpoint = candidates[0];
        if (endpointListeningFacing(endpoint) === "operator" || endpoint.metadata?.placement !== "background") return { state: "unsupported" };
        const observed = await nativeRequest({ endpointId: endpoint.id });
        if (binding.mode === "session" && observed.sessionId && ![observed.sessionId, endpoint.sessionId].includes(binding.sessionId)) return { state: "gone" };
        return { ...observed, endpointId: endpoint.id, facing: "background" };
      },
      submit: async (destination, action, prompt) => nativeRequest({ endpointId: destination.endpointId,
        sessionId: destination.sessionId, token: destination.token, action, prompt }),
    },
    source: createRoomHttpSource(options.roomGet, options.roomPost),
  });
}

/** Separate loopback server. No broker router registration or forwarding. */
export function createRoomListeningHttpServer(service: BrokerChatListening, ready: () => boolean = () => true) {
  return createServer(async (request, response) => {
    try {
      const host = new URL(`http://${request.headers.host ?? "invalid"}`).hostname;
      if (!["127.0.0.1", "localhost", "[::1]"].includes(host) || request.headers.origin
        || request.headers["x-openscout-forwarded-node-id"]) {
        response.writeHead(403); response.end(); return;
      }
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health" && request.method === "GET") {
        response.writeHead(ready() ? 200 : 503, { "content-type": "application/json" });
        response.end(JSON.stringify({ service: "room-listening", ready: ready(), pid: process.pid })); return;
      }
      if (!ready()) { response.writeHead(503); response.end(); return; }
      if (!await handleChatListeningRoute(request, response, url, service, "operator")) { response.writeHead(404); response.end(); }
    } catch { if (!response.headersSent) response.writeHead(503); response.end(); }
  });
}
