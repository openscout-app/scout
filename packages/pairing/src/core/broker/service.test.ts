import { askMobileHarnessSession } from "../mobile/ask-session.ts";
import { respondSpineSnapshot } from "./spine-fixture.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlightRecord, InvocationRequest, ScoutDeliverRequest } from "@openscout/protocol";
import { directChannelNaturalKey } from "@openscout/protocol";
import { closeDb } from "../../db/internal/db.ts";
import { BrokerRequestReceipts } from "../../../../runtime/src/broker-request-receipts.ts";

import {
  LOCAL_CONFIG_VERSION,
  writeLocalConfig,
} from "@openscout/runtime/config";
import {
  resolveRelayAgentConfig,
  writeOpenScoutSettings,
  writeProjectConfig,
} from "@openscout/runtime/setup";

import {
  askScoutQuestion,
  decideScoutPermission,
  decideScoutRemoteApproval,
  invalidateScoutBrokerContextCache,
  clearDisposableCaches,
  brokerContextCacheEntries,
  listScoutMessageReactions,
  loadScoutBrokerContext,
  loadScoutBrokerFocusedContext,
  loadScoutMessages,
  loadScoutRemoteApprovals,
  markScoutConversationRead,
  openScoutPeerSession,
  readScoutBrokerHealth,
  readScoutChatQuestionHistory,
  readScoutBrokerTailDiscovery,
  readScoutBrokerTailRecent,
  requestScoutHostWeb,
  resolveScoutBrokerUrl,
  ScoutDirectDeliveryUnavailableError,
  sendScoutConversationSteer,
  sendScoutConversationMessage,
  sendScoutMessageReaction,
  cancelScoutChatFlight,
  sendScoutDirectMessage,
  sendScoutMessage,
  waitForScoutFlight,
  watchScoutMessages,
} from "./service.ts";

const originalHome = process.env.HOME;
const originalOpenScoutHome = process.env.OPENSCOUT_HOME;
const originalSupportDirectory = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
const originalControlHome = process.env.OPENSCOUT_CONTROL_HOME;
const originalRelayHub = process.env.OPENSCOUT_RELAY_HUB;
const originalBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
const originalBrokerInternalUrl = process.env.OPENSCOUT_BROKER_INTERNAL_URL;
const originalBrokerSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;
const originalSkipUserProjectHints = process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS;
const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
const testDirectories = new Set<string>();
const testCleanups: Array<() => void> = [];

afterEach(() => {
  closeDb();
  for (const cleanup of testCleanups.splice(0).reverse()) cleanup();
  process.env.HOME = originalHome;
  if (originalOpenScoutHome === undefined) {
    delete process.env.OPENSCOUT_HOME;
  } else {
    process.env.OPENSCOUT_HOME = originalOpenScoutHome;
  }
  if (originalSupportDirectory === undefined) {
    delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  } else {
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = originalSupportDirectory;
  }
  if (originalControlHome === undefined) {
    delete process.env.OPENSCOUT_CONTROL_HOME;
  } else {
    process.env.OPENSCOUT_CONTROL_HOME = originalControlHome;
  }
  if (originalRelayHub === undefined) {
    delete process.env.OPENSCOUT_RELAY_HUB;
  } else {
    process.env.OPENSCOUT_RELAY_HUB = originalRelayHub;
  }
  if (originalBrokerUrl === undefined) {
    delete process.env.OPENSCOUT_BROKER_URL;
  } else {
    process.env.OPENSCOUT_BROKER_URL = originalBrokerUrl;
  }
  if (originalBrokerInternalUrl === undefined) {
    delete process.env.OPENSCOUT_BROKER_INTERNAL_URL;
  } else {
    process.env.OPENSCOUT_BROKER_INTERNAL_URL = originalBrokerInternalUrl;
  }
  if (originalBrokerSocketPath === undefined) {
    delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
  } else {
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = originalBrokerSocketPath;
  }
  if (originalSkipUserProjectHints === undefined) {
    delete process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS;
  } else {
    process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = originalSkipUserProjectHints;
  }
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
  for (const directory of testDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
  testDirectories.clear();
});

function useIsolatedOpenScoutHome(): string {
  const home = mkdtempSync(join(tmpdir(), "openscout-desktop-broker-"));
  testDirectories.add(home);
  process.env.HOME = home;
  process.env.OPENSCOUT_HOME = join(home, ".openscout");
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(home, "Library", "Application Support", "OpenScout");
  process.env.OPENSCOUT_CONTROL_HOME = join(home, ".openscout", "control-plane");
  process.env.OPENSCOUT_RELAY_HUB = join(home, ".openscout", "relay");
  process.env.OPENSCOUT_BROKER_URL = "https://broker.test";
  process.env.OPENSCOUT_BROKER_INTERNAL_URL = "https://broker.test";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(home, "broker.sock");
  process.env.OPENSCOUT_SKIP_USER_PROJECT_HINTS = "1";
  // Network fixtures share a URL even when each test has its own home.
  const brokerUrl = resolveScoutBrokerUrl();
  testCleanups.push(() => invalidateScoutBrokerContextCache(brokerUrl));
  return home;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
    },
  });
}

const SPINE_READ_PATHS = new Set([
  "/v1/head",
  "/v1/nodes",
  "/v1/actor",
  "/v1/endpoint",
  "/v1/conversation",
  "/v1/member",
  "/v1/message",
  "/v1/invocation",
  "/v1/flight",
]);

function isSpineReadPath(pathname: string): boolean {
  return SPINE_READ_PATHS.has(pathname)
    || pathname.startsWith("/v1/actor/")
    || pathname.startsWith("/v1/conversation/")
    || pathname.startsWith("/v1/message/")
    || pathname.startsWith("/v1/invocation/");
}

function withSpineFixtureFetch(
  legacyHandler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (request.method === "GET" && isSpineReadPath(url.pathname)) {
      const origin = url.origin;
      const [nodeRes, snapRes] = await Promise.all([
        legacyHandler(new Request(`${origin}/v1/node`), init),
        legacyHandler(new Request(`${origin}/v1/snapshot`), init),
      ]);
      const localNode = nodeRes.ok ? (await nodeRes.json() as Record<string, any>) : { id: "node-1" };
      const snapshot = snapRes.ok ? (await snapRes.json() as Record<string, any>) : {};
      const spine = respondSpineSnapshot(url, snapshot, localNode);
      if (spine) return spine;
    }
    return legacyHandler(input, init);
  }) as unknown as typeof fetch;
}

describe("resolveScoutBrokerUrl", () => {
  test("uses local config host and broker port for same-machine broker API", () => {
    useIsolatedOpenScoutHome();
    writeLocalConfig({
      version: LOCAL_CONFIG_VERSION,
      host: "127.0.0.1",
      ports: { broker: 43110 },
    });
    delete process.env.OPENSCOUT_BROKER_INTERNAL_URL;
    process.env.OPENSCOUT_BROKER_URL = "http://mesh.example.test:43110";

    expect(resolveScoutBrokerUrl()).toBe("http://127.0.0.1:43110");
  });
});

describe("markScoutConversationRead", () => {
  test("posts directly without loading the broker snapshot", async () => {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      requests.push({
        method: request.method,
        path: url.pathname,
        body: request.method === "POST" ? await request.json() : undefined,
      });

      return jsonResponse({
        ok: true,
        cursor: {
          conversationId: "chn-direct-read",
          readerNodeId: "node-local",
          lastReadMessageId: "msg-latest",
          lastReadAt: 1234,
        },
        acknowledgedDeliveries: 0,
      });
    }) as unknown as typeof fetch;

    const result = await markScoutConversationRead({
      conversationId: "chn-direct-read",
      lastReadMessageId: "msg-latest",
      lastReadAt: 1234,
      baseUrl: "https://broker.test",
    });

    expect(result.ok).toBe(true);
    expect(requests).toEqual([{
      method: "POST",
      path: "/v1/conversations/chn-direct-read/read-cursors",
      body: {
        lastReadMessageId: "msg-latest",
        lastReadAt: 1234,
      },
    }]);
  });
});

describe("loadScoutBrokerContext", () => {
  test("keeps messages, invocations and flights beyond the first 500 records", async () => {
    useIsolatedOpenScoutHome();
    const now = Date.now();
    globalThis.fetch = (async (input, init) => {
      const url = new URL(new Request(input, init).url);
      if (["/v1/message", "/v1/invocation", "/v1/flight"].includes(url.pathname)) {
        if (url.searchParams.get("before") === "later") {
          return jsonResponse({ items: [{ id: "newest", createdAt: now }], hasMore: false });
        }
        const items = Array.from({ length: 500 }, (_, i) => ({ id: String(i), createdAt: now - 1 }));
        const cursor = url.pathname === "/v1/invocation" ? { nextBefore: "later" } : { nextCursor: "later" };
        return jsonResponse({ items, hasMore: true, ...cursor });
      }
      return respondSpineSnapshot(url, {}) ?? jsonResponse({}, 404);
    }) as typeof fetch;
    const context = await loadScoutBrokerContext(undefined, { force: true });
    expect(context?.snapshot.messages.newest?.id).toBe("newest");
    expect(context?.snapshot.invocations.newest?.id).toBe("newest");
    expect(context?.snapshot.flights.newest?.id).toBe("newest");
  });

  test("focused startup reuses a direct conversation beyond 200 memberships and rejects partial reads", async () => {
    useIsolatedOpenScoutHome();
    const participants = ["agent-1", "operator"];
    const unexpected: string[] = [];
    let failure: "none" | "point" | "cycle" | "endless" = "none";
    let pages = 0;
    globalThis.fetch = (async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/v1/head" || path === "/v1/nodes") return respondSpineSnapshot(url, {})!;
      if (path.startsWith("/v1/actor/")) {
        const id = path.split("/").at(-1);
        return jsonResponse({ record: { id, kind: id === "operator" ? "human" : "agent" } });
      }
      if (path === "/v1/endpoint" && url.searchParams.has("actorId")) return jsonResponse({ items: [] });
      if (path === "/v1/member" && url.searchParams.get("actorId") === "agent-1") {
        if (failure === "endless") {
          return jsonResponse({ items: [], hasMore: true, nextCursor: String(++pages) });
        }
        if (url.searchParams.get("before") !== "next" || failure === "cycle") {
          const items = Array.from({ length: 200 }, (_, i) => ({ conversationId: "room-" + i }));
          return jsonResponse({ items, hasMore: true, nextCursor: "next" });
        }
        return jsonResponse({ items: [{ conversationId: "existing" }], hasMore: false });
      }
      if (path.startsWith("/v1/conversation/")) {
        const id = path.split("/").at(-1);
        if (id !== "existing") return jsonResponse({ record: { id, kind: "channel" } });
        if (failure === "point") return jsonResponse({ error: "unavailable" }, 503);
        return jsonResponse({ record: {
          id, kind: "direct", visibility: "private", shareMode: "local", participantIds: participants,
          metadata: { naturalKey: directChannelNaturalKey(participants) },
        } });
      }
      unexpected.push(request.method + " " + path);
      return jsonResponse({}, 404);
    }) as typeof fetch;
    const read = () => loadScoutBrokerFocusedContext(participants);
    const broker = await read();
    expect(broker?.snapshot.conversations.existing?.id).toBe("existing");
    const session = await openScoutPeerSession({ sourceId: "operator", targetId: "agent-1", broker: broker! });
    expect(session.existed).toBe(true);
    expect(session.conversation.id).toBe("existing");
    failure = "point";
    await expect(read()).rejects.toThrow();
    failure = "cycle";
    await expect(read()).rejects.toThrow("invalid cursor");
    failure = "endless";
    await expect(read()).rejects.toThrow("page budget");
    expect(unexpected).toEqual([]);
  });

  test("filters messages to a 24-hour working-set window by default via Spine", async () => {
    useIsolatedOpenScoutHome();
    const now = Date.now();
    const seenPaths: string[] = [];
    const snapshot = {
      nodes: {},
      actors: {},
      agents: {},
      endpoints: {},
      conversations: {},
      bindings: {},
      messages: {
        "msg-stale": { id: "msg-stale", conversationId: "chn-1", actorId: "a", originNodeId: "node-1", class: "agent", body: "old", visibility: "private", policy: "durable", createdAt: now - 48 * 60 * 60 * 1_000 },
        "msg-fresh": { id: "msg-fresh", conversationId: "chn-1", actorId: "a", originNodeId: "node-1", class: "agent", body: "new", visibility: "private", policy: "durable", createdAt: now - 60 * 1_000 },
      },
      readCursors: {},
      invocations: {},
      flights: {},
      collaborationRecords: {},
    };
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      seenPaths.push(url.pathname);
      const spine = respondSpineSnapshot(url, snapshot, { id: "node-1" });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    const context = await loadScoutBrokerContext();

    expect(context?.node.id).toBe("node-1");
    expect(Object.keys(context?.snapshot.messages ?? {})).toEqual(["msg-fresh"]);
    expect(seenPaths).not.toContain("/v1/snapshot");
  });

  test("coalesces concurrent reads for the same bounded snapshot", async () => {
    useIsolatedOpenScoutHome();
    let headRequests = 0;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/head") {
        headRequests += 1;
        await Bun.sleep(10);
      }
      const spine = respondSpineSnapshot(url, {}, { id: "node-1" });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    const contexts = await Promise.all([
      loadScoutBrokerContext(undefined, { since: 1234 }),
      loadScoutBrokerContext(undefined, { since: 1234 }),
      loadScoutBrokerContext(undefined, { since: 1234 }),
    ]);

    expect(contexts.every((context) => context?.node.id === "node-1")).toBe(true);
    expect(headRequests).toBe(1);
  });

  test("can warm a cold snapshot without blocking the first caller", async () => {
    useIsolatedOpenScoutHome();
    let headRequests = 0;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/head") headRequests += 1;
      const spine = respondSpineSnapshot(url, {}, { id: "node-1" });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    await expect(loadScoutBrokerContext(undefined, {
      since: 2468,
      waitForInitial: false,
    })).resolves.toBeNull();

    await expect(loadScoutBrokerContext(undefined, { since: 2468 })).resolves.toMatchObject({
      node: { id: "node-1" },
    });
    expect(headRequests).toBe(1);
  });

  test("serves a stale snapshot while refreshing an expired cache entry", async () => {
    useIsolatedOpenScoutHome();
    let now = originalDateNow();
    Date.now = () => now;
    let advertiseScope: "local" | "mesh" = "local";
    let headRequests = 0;
    let signalBackgroundSnapshot: (() => void) | null = null;
    const backgroundSnapshotRequested = new Promise<void>((resolve) => {
      signalBackgroundSnapshot = resolve;
    });
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/head") {
        headRequests += 1;
        if (headRequests === 2) signalBackgroundSnapshot?.();
      }
      const spine = respondSpineSnapshot(url, {}, { id: "node-1", advertiseScope });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    expect((await loadScoutBrokerContext(undefined, { since: 5678 }))?.node.advertiseScope).toBe("local");
    advertiseScope = "mesh";
    now += 5_001;

    // Ordinary polling inside the 30-second fallback window reuses the cached
    // context. Broker writes and explicit force reads invalidate separately.
    expect((await loadScoutBrokerContext(undefined, { since: 5678 }))?.node.advertiseScope).toBe("local");
    await Bun.sleep(0);
    expect(headRequests).toBe(1);

    now += 25_000;

    // Expiry begins a refresh, but the route-facing read remains immediate and
    // receives the last known-good snapshot instead of awaiting broker JSON.
    expect((await loadScoutBrokerContext(undefined, { since: 5678 }))?.node.advertiseScope).toBe("local");
    await backgroundSnapshotRequested;
    await Bun.sleep(10);

    expect((await loadScoutBrokerContext(undefined, { since: 5678 }))?.node.advertiseScope).toBe("mesh");
    expect(headRequests).toBe(2);
  });

  test("can bypass a primed context cache after an out-of-band broker mutation", async () => {
    useIsolatedOpenScoutHome();
    let advertiseScope: "local" | "mesh" = "local";
    let headRequests = 0;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/head") headRequests += 1;
      const spine = respondSpineSnapshot(url, {}, { id: "node-1", advertiseScope });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    expect((await loadScoutBrokerContext(undefined, { since: 4321 }))?.node.advertiseScope).toBe("local");
    advertiseScope = "mesh";
    expect((await loadScoutBrokerContext(undefined, { since: 4321 }))?.node.advertiseScope).toBe("local");
    expect((await loadScoutBrokerContext(undefined, { since: 4321, force: true }))?.node.advertiseScope).toBe("mesh");
    expect((await loadScoutBrokerContext(undefined, { since: 4321 }))?.node.advertiseScope).toBe("mesh");
    expect(headRequests).toBe(2);
  });

  test("keeps narrow snapshots separate from the default cache", async () => {
    useIsolatedOpenScoutHome();
    let headRequests = 0;
    let messageRequests = 0;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/head") headRequests += 1;
      if (url.pathname === "/v1/message") messageRequests += 1;
      const spine = respondSpineSnapshot(url, {}, { id: "node-1" });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    await Promise.all([
      loadScoutBrokerContext(undefined, { since: 1234 }),
      loadScoutBrokerContext(undefined, { since: 1234, scope: "conversations" }),
      loadScoutBrokerContext(undefined, { since: 1234, scope: "agents" }),
    ]);

    expect(headRequests).toBe(3);
    // Agents scope skips messages/conversations completely.
    expect(messageRequests).toBe(2);
  });

  test("invalidates cached snapshots after a successful broker write", async () => {
    const home = useIsolatedOpenScoutHome();
    let headRequests = 0;
    const snap = {
      actors: {
        operator: { id: "operator", kind: "person", displayName: "Operator" },
      },
    };
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/v1/head") {
        headRequests += 1;
      }
      if (request.method === "GET") {
        const spine = respondSpineSnapshot(url, snap, { id: "node-1" });
        if (spine) return spine;
      }
      if (
        request.method === "POST"
        && (url.pathname === "/v1/conversations" || url.pathname === "/v1/messages")
      ) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    await loadScoutBrokerContext();
    await sendScoutMessage({
      senderId: "operator",
      body: "Keep the first paint continuous.",
      channel: "lifecycle-cache-test",
      currentDirectory: home,
    });
    await loadScoutBrokerContext();

    expect(headRequests).toBe(2);
  });
});

describe("readScoutBrokerHealth", () => {
  test("preserves broker build identity and child service states", async () => {
    useIsolatedOpenScoutHome();
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({
          ok: true,
          nodeId: "node-1",
          meshId: "mesh-1",
          build: {
            packageName: "@openscout/runtime",
            version: "0.test",
            mode: "dev",
          },
          services: {
            web: {
              managed: true,
              managedBy: "broker",
              state: "running",
              pid: 4321,
              port: 43120,
              url: "http://127.0.0.1:43120",
              healthy: null,
            },
            localEdge: {
              managed: true,
              managedBy: "base",
              state: "unknown",
              healthy: null,
            },
          },
          counts: {
            nodes: 1,
            actors: 2,
            agents: 3,
            conversations: 4,
            messages: 5,
            flights: 6,
            collaborationRecords: 7,
          },
        });
      }
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    const health = await readScoutBrokerHealth();

    expect(health.reachable).toBe(true);
    expect(health.build?.version).toBe("0.test");
    expect(health.services?.web?.state).toBe("running");
    expect(health.services?.web?.pid).toBe(4321);
    expect(health.services?.localEdge?.managedBy).toBe("base");
    expect(health.counts?.collaborationRecords).toBe(7);
  });
});

describe("broker status resilience", () => {
  test("distinguishes a slow ready response, degraded HTTP, invalid health, and recovery", async () => {
    useIsolatedOpenScoutHome();
    let now = 10_000;
    Date.now = () => now;
    let mode = "slow";
    globalThis.fetch = (async () => {
      if (mode === "slow") { now += 1_200; return jsonResponse({ ok: true }); }
      if (mode === "degraded") return jsonResponse({ error: "warming" }, 503);
      if (mode === "invalid") return jsonResponse({ ok: "true" });
      return jsonResponse({ ok: true });
    }) as typeof fetch;
    const slow = await readScoutBrokerHealth();
    expect(slow).toMatchObject({ reachable: true, ok: true, observation: { state: "slow", lastSuccessAt: 11_200, durationMs: 1_200 } });
    now += 100;
    mode = "degraded";
    expect(await readScoutBrokerHealth()).toMatchObject({ reachable: true, ok: false, observation: { state: "degraded", statusCode: 503, lastSuccessAt: 11_200 } });
    mode = "invalid";
    expect(await readScoutBrokerHealth()).toMatchObject({ reachable: true, ok: false, observation: { state: "degraded", lastSuccessAt: 11_200 } });
    mode = "ready";
    expect(await readScoutBrokerHealth()).toMatchObject({ ok: true, observation: { state: "healthy", lastSuccessAt: 11_300 } });
  });

  test("bounds a slow health probe even with an unbounded caller signal and preserves prior success", async () => {
    useIsolatedOpenScoutHome();
    globalThis.fetch = (async () => jsonResponse({ ok: true })) as typeof fetch;
    const success = await readScoutBrokerHealth();
    let aborted = false;
    globalThis.fetch = (async (_input, init) => new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
    })) as typeof fetch;
    const started = Date.now();
    const health = await readScoutBrokerHealth(undefined, { signal: new AbortController().signal, timeoutMs: 20 });
    expect(Date.now() - started).toBeLessThan(500);
    expect(aborted).toBe(true);
    expect(health).toMatchObject({ ok: false, observation: { state: "timed_out", lastSuccessAt: success.observation!.lastSuccessAt } });
    globalThis.fetch = (async () => { throw new Error("Connection refused"); }) as typeof fetch;
    expect(await readScoutBrokerHealth()).toMatchObject({ reachable: false, ok: false, observation: { state: "unreachable" } });
    globalThis.fetch = (async () => jsonResponse({ ok: true })) as typeof fetch;
    expect(await readScoutBrokerHealth()).toMatchObject({ reachable: true, ok: true, observation: { state: "healthy" } });
  });

  test("bounds the whole context read when health succeeds but the snapshot stalls", async () => {
    useIsolatedOpenScoutHome();
    let snapshotAborted = false;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/health") return jsonResponse({ ok: true });
      if (url.pathname === "/v1/node") return jsonResponse({ id: "node-1" });
      return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => {
        snapshotAborted = true;
        reject(init!.signal!.reason);
      }, { once: true }));
    }) as typeof fetch;
    const started = Date.now();
    expect(await loadScoutBrokerContext(undefined, { since: 993, signal: new AbortController().signal })).toBeNull();
    expect(snapshotAborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(6_500);
  }, 10_000);

  test("cold context failures back off and retry after the short failure window", async () => {
    useIsolatedOpenScoutHome();
    let now = 10_000;
    Date.now = () => now;
    let calls = 0;
    globalThis.fetch = (async () => { calls += 1; throw new Error("unavailable"); }) as typeof fetch;
    expect(await loadScoutBrokerContext(undefined, { since: 992 })).toBeNull();
    expect(await loadScoutBrokerContext(undefined, { since: 992 })).toBeNull();
    expect(calls).toBe(1);
    now += 2_001;
    expect(await loadScoutBrokerContext(undefined, { since: 992 })).toBeNull();
    expect(calls).toBe(2);
  });

  test("failed context refreshes retain provenance, expire old data, and recover", async () => {
    useIsolatedOpenScoutHome();
    let now = 10_000;
    Date.now = () => now;
    let failing = false;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (failing) throw new Error("snapshot unavailable");
      const spine = respondSpineSnapshot(url, {}, { id: "node-1" });
      if (spine) return spine;
      return jsonResponse({ error: "not_found" }, 404);
    }) as typeof fetch;
    const first = await loadScoutBrokerContext(undefined, { since: 991 });
    expect(first?.freshness).toMatchObject({ lastSuccessAt: 10_000, stale: false });
    failing = true;
    now += 30_001;
    const stale = await loadScoutBrokerContext(undefined, { since: 991 });
    expect(stale?.freshness).toMatchObject({ lastSuccessAt: 10_000, stale: true, refreshing: true });
    await Bun.sleep(10);
    const failed = await loadScoutBrokerContext(undefined, { since: 991 });
    expect(failed?.freshness).toMatchObject({ lastSuccessAt: 10_000, lastFailureAt: now, stale: true });
    now += 30_001;
    await loadScoutBrokerContext(undefined, { since: 991 });
    await Bun.sleep(10);
    now += 30_001;
    expect(await loadScoutBrokerContext(undefined, { since: 991 })).toBeNull();
    await Bun.sleep(10);
    failing = false;
    now += 30_001;
    // Expired data was evicted, so this is a cold read rather than stale-while-revalidate.
    expect((await loadScoutBrokerContext(undefined, { since: 991 }))?.freshness).toMatchObject({ lastSuccessAt: now, stale: false, lastFailureAt: null });
  });

  test("coalesces concurrent AbortSignal reads with abort isolation, and starts fresh after completion", async () => {
    useIsolatedOpenScoutHome();
    let headRequests = 0;
    let advertiseScope: "local" | "mesh" = "local";
    let underlyingAborted = false;
    let releaseSnapshot: (() => void) | null = null;
    const snapshotStarted = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    let resolveSnapshotFetch: ((response: Response) => void) | null = null;

    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/head") {
        headRequests += 1;
        if (headRequests === 1) {
          init?.signal?.addEventListener("abort", () => {
            underlyingAborted = true;
          }, { once: true });
          releaseSnapshot?.();
          return new Promise<Response>((resolve) => {
            resolveSnapshotFetch = resolve;
          });
        }
      }
      const spine = respondSpineSnapshot(url, {}, { id: "node-1", advertiseScope });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const pendingA = loadScoutBrokerContext(undefined, { since: 7777, signal: controllerA.signal });
    const pendingB = loadScoutBrokerContext(undefined, { since: 7777, signal: controllerB.signal });

    await snapshotStarted;
    expect(headRequests).toBe(1);

    // Aborting caller A must release A immediately without cancelling the
    // shared underlying fetch or caller B.
    controllerA.abort(new Error("caller A timed out"));
    expect(await pendingA).toBeNull();
    expect(underlyingAborted).toBe(false);

    resolveSnapshotFetch!(jsonResponse({ nodeId: "node-1", seq: 1, storeEpoch: "test:1" }));

    const resultB = await pendingB;
    expect(resultB?.node.id).toBe("node-1");
    expect(resultB?.node.advertiseScope).toBe("local");
    expect(headRequests).toBe(1);

    // An unsignaled caller still hits the populated 30s cache.
    const cachedUnsignaled = await loadScoutBrokerContext(undefined, { since: 7777 });
    expect(cachedUnsignaled?.node.advertiseScope).toBe("local");
    expect(headRequests).toBe(1);

    // A subsequent signaled poll (e.g. next inbox or operator-need poll) starts
    // a fresh fetch rather than returning the completed 30s cached snapshot.
    advertiseScope = "mesh";
    const controllerC = new AbortController();
    const resultC = await loadScoutBrokerContext(undefined, { since: 7777, signal: controllerC.signal });
    expect(resultC?.node.advertiseScope).toBe("mesh");
    expect(headRequests).toBe(2);
  });

  test("serves fresh conversation messages on consecutive signaled inbox polls while coalescing concurrent callers", async () => {
    useIsolatedOpenScoutHome();
    let headRequests = 0;
    let activeMessageId = "need-A";
    let releaseFirstPoll: (() => void) | null = null;
    const firstPollStarted = new Promise<void>((resolve) => {
      releaseFirstPoll = resolve;
    });
    let resolveFirstHead: ((response: Response) => void) | null = null;

    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/head") {
        headRequests += 1;
        if (headRequests === 1) {
          releaseFirstPoll?.();
          return new Promise<Response>((resolve) => {
            resolveFirstHead = resolve;
          });
        }
      }
      const spine = respondSpineSnapshot(url, {
        messages: {
          [activeMessageId]: {
            id: activeMessageId,
            conversationId: "chn-1",
            actorId: "agent-1",
            originNodeId: "node-1",
            class: "agent",
            body: `Need ${activeMessageId}`,
            visibility: "private",
            policy: "durable",
            createdAt: Date.now(),
          },
        },
      }, { id: "node-1" });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    // Poll 1: concurrent inbox readers (e.g. operator-needs + inbox conversation lookup) coalesce.
    const poll1A = loadScoutBrokerContext(undefined, { scope: "conversations", signal: new AbortController().signal });
    const poll1B = loadScoutBrokerContext(undefined, { scope: "conversations", signal: new AbortController().signal });
    await firstPollStarted;
    resolveFirstHead!(jsonResponse({ nodeId: "node-1", seq: 1, storeEpoch: "test:1" }));
    const [ctx1A, ctx1B] = await Promise.all([poll1A, poll1B]);
    expect(Object.keys(ctx1A?.snapshot.messages ?? {})).toEqual(["need-A"]);
    expect(Object.keys(ctx1B?.snapshot.messages ?? {})).toEqual(["need-A"]);
    expect(headRequests).toBe(1);

    // Poll 2 (immediately within 30s): need-A is answered and need-B arrives; must read fresh.
    activeMessageId = "need-B";
    const ctx2 = await loadScoutBrokerContext(undefined, { scope: "conversations", signal: new AbortController().signal });
    expect(Object.keys(ctx2?.snapshot.messages ?? {})).toEqual(["need-B"]);
    expect(headRequests).toBe(2);
  });

  test("does not allow an invalidated in-flight context read to repopulate stale cache entries", async () => {
    useIsolatedOpenScoutHome();
    let headRequests = 0;
    let resolveFirstHead: ((response: Response) => void) | null = null;
    let signalFirstStarted: (() => void) | null = null;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });

    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/head") {
        headRequests += 1;
        if (headRequests === 1) {
          signalFirstStarted?.();
          return new Promise<Response>((resolve) => {
            resolveFirstHead = resolve;
          });
        }
      }
      const spine = respondSpineSnapshot(url, {}, { id: "node-1", advertiseScope: headRequests <= 1 ? "local" : "mesh" });
      if (spine) return spine;
      return jsonResponse({ error: "unexpected request" }, 404);
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const staleRead = loadScoutBrokerContext(undefined, { since: 8888, signal: controller.signal });
    await firstStarted;

    // Out-of-band invalidation while the first read is still in flight.
    invalidateScoutBrokerContextCache(resolveScoutBrokerUrl());

    // First read finishes later with stale state; it must not repopulate cache.
    resolveFirstHead!(jsonResponse({ nodeId: "node-1", seq: 1, storeEpoch: "test:1" }));
    await staleRead;

    // Next read must fetch fresh data instead of serving the invalidated result.
    const fresh = await loadScoutBrokerContext(undefined, { since: 8888 });
    expect(fresh?.node.advertiseScope).toBe("mesh");
    expect(headRequests).toBe(2);
  });
});

describe("direct broker routes without snapshot preflight", () => {
  test("reactions, remote approvals, host web, and permission decisions call broker routes directly without /v1/snapshot", async () => {
    useIsolatedOpenScoutHome();
    const requested: Array<{ method: string; path: string }> = [];
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      requested.push({ method: request.method, path: url.pathname + url.search });
      if (url.pathname === "/v1/message-reactions" && request.method === "POST") {
        return jsonResponse({ replayed: false });
      }
      if (url.pathname === "/v1/message-reactions" && request.method === "GET") {
        return jsonResponse([{ messageId: "msg-1", emoji: "👍", actorId: "operator", createdAt: 1 }]);
      }
      if (url.pathname === "/v1/approvals/remote") {
        return jsonResponse({ nodes: [{ nodeId: "node-2", label: "peer", state: "live", approvals: [], truncated: false, updatedAt: 1 }] });
      }
      if (url.pathname === "/v1/approvals/remote/decide") {
        return jsonResponse({ ok: true });
      }
      if (url.pathname === "/v1/hosts/web-request") {
        return jsonResponse({ status: 200, body: { ok: true } });
      }
      if (url.pathname === "/v1/permissions/decide") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: `unexpected ${url.pathname}` }, 500);
    }) as unknown as typeof fetch;

    expect(await sendScoutMessageReaction({ channelId: "chn-1", messageId: "msg-1", actorId: "operator", emoji: "👍" })).toEqual({
      usedBroker: true,
      replayed: false,
    });
    expect(await listScoutMessageReactions("chn-1")).toHaveLength(1);
    expect(await loadScoutRemoteApprovals()).toHaveLength(1);
    expect(await decideScoutRemoteApproval({
      nodeId: "node-2",
      sessionId: "sess-1",
      turnId: "turn-1",
      blockId: "blk-1",
      version: 1,
      decision: "approve",
    })).toEqual({ ok: true });
    expect(await requestScoutHostWeb({ nodeId: "node-2", path: "/health", method: "GET" })).toEqual({
      status: 200,
      body: { ok: true },
    });
    await expect(decideScoutPermission({
      requestId: "perm-1",
      version: "1",
      decision: "once",
    })).resolves.toBeUndefined();

    expect(requested.some((entry) => entry.path.startsWith("/v1/snapshot") || entry.path === "/health" || entry.path === "/v1/node")).toBe(false);
    expect(requested.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      "POST /v1/message-reactions",
      "GET /v1/message-reactions?conversationId=chn-1",
      "GET /v1/approvals/remote",
      "POST /v1/approvals/remote/decide",
      "POST /v1/hosts/web-request",
      "POST /v1/permissions/decide",
    ]);
  });

  test("preserves broker-unreachable semantics when direct broker routes fail to connect", async () => {
    useIsolatedOpenScoutHome();
    globalThis.fetch = (async () => {
      throw new Error("Connection refused");
    }) as unknown as typeof fetch;

    expect(await sendScoutMessageReaction({ channelId: "chn-1", messageId: "msg-1", actorId: "operator", emoji: "👍" })).toEqual({
      usedBroker: false,
    });
    expect(await listScoutMessageReactions("chn-1")).toBeNull();
    expect(await loadScoutRemoteApprovals()).toEqual([]);
    expect(await decideScoutRemoteApproval({
      nodeId: "node-2",
      sessionId: "sess-1",
      turnId: "turn-1",
      blockId: "blk-1",
      version: 1,
      decision: "approve",
    })).toEqual({ ok: false, error: "local broker is unavailable" });
    expect(await requestScoutHostWeb({ nodeId: "node-2", path: "/health", method: "GET" })).toEqual({
      status: 503,
      body: { error: "Local broker is unavailable" },
    });
    await expect(decideScoutPermission({
      requestId: "perm-1",
      version: "1",
      decision: "once",
    })).rejects.toThrow("Local broker is unavailable");
  });
});

describe("readScoutBrokerTailRecent", () => {
  test("requests transcript backfill for a cold tail snapshot", async () => {
    useIsolatedOpenScoutHome();
    let requestedUrl: URL | null = null;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requestedUrl = new URL(request.url);
      return jsonResponse({ events: [] });
    }) as typeof fetch;

    await readScoutBrokerTailRecent(50);

    expect(requestedUrl?.pathname).toBe("/v1/tail/recent");
    expect(requestedUrl?.searchParams.get("limit")).toBe("50");
    expect(requestedUrl?.searchParams.get("transcripts")).toBe("1");
    expect(requestedUrl?.searchParams.has("mode")).toBe(false);
  });

  test("asks for each session's latest reply when the feed wants it", async () => {
    useIsolatedOpenScoutHome();
    let requestedUrl: URL | null = null;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requestedUrl = new URL(request.url);
      return jsonResponse({ events: [] });
    }) as typeof fetch;

    await readScoutBrokerTailRecent(60, undefined, { mode: "assistant-replies", windowMs: 48 * 60 * 60 * 1_000 });

    expect(requestedUrl?.searchParams.get("mode")).toBe("assistant-replies");
    expect(requestedUrl?.searchParams.get("windowMs")).toBe(String(24 * 60 * 60 * 1_000));
  });
});

describe("readScoutBrokerTailDiscovery", () => {
  test("reads the broker materialized discovery inventory", async () => {
    useIsolatedOpenScoutHome();
    let requestedUrl: URL | null = null;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requestedUrl = new URL(request.url);
      return jsonResponse({
        generatedAt: 123,
        processes: [],
        transcripts: [],
        totals: {
          total: 0,
          scoutManaged: 0,
          hudsonManaged: 0,
          unattributed: 0,
          transcripts: 0,
        },
      });
    }) as typeof fetch;

    const discovery = await readScoutBrokerTailDiscovery();

    expect(requestedUrl?.pathname).toBe("/v1/tail/discover");
    expect(discovery?.generatedAt).toBe(123);
  });
});

describe("askScoutQuestion", () => {
  test("registers discovered targets and lets the broker wake them on demand", async () => {
    const home = useIsolatedOpenScoutHome();
    const workspaceRoot = join(home, "dev");
    const talkieRoot = join(workspaceRoot, "talkie");

    mkdirSync(join(talkieRoot, ".git"), { recursive: true });
    writeFileSync(join(talkieRoot, "AGENTS.md"), "# talkie\n", "utf8");

    await writeOpenScoutSettings({
      discovery: {
        workspaceRoots: [workspaceRoot],
        includeCurrentRepo: false,
      },
    });

    const requests: Array<{ method: string; path: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {},
          agents: {},
          endpoints: {},
          conversations: {},
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/actors") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/agents") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/messages") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/conversations") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/deliver") {
        const body = await request.json() as { requesterId: string; targetLabel: string; body: string };
        requests[requests.length - 1]!.body = body;
        return jsonResponse({
          kind: "delivery",
          accepted: true,
          routeKind: "dm",
          conversation: {
            id: "dm.operator.talkie",
            kind: "direct",
            title: "Talkie",
            visibility: "private",
            authorityNodeId: "node-1",
            participantIds: ["operator", "talkie"],
          },
          message: {
            id: "msg-1",
            conversationId: "dm.operator.talkie",
            actorId: body.requesterId,
            originNodeId: "node-1",
            class: "agent",
            body: body.body,
            visibility: "private",
            policy: "durable",
            createdAt: Date.now(),
          },
          flight: {
            id: "flt-1",
            invocationId: "inv-1",
            requesterId: body.requesterId,
            targetAgentId: "talkie",
            state: "waking",
            summary: "Talkie waking.",
            startedAt: Date.now(),
          },
        });
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await askScoutQuestion({
      senderId: "operator",
      targetLabel: "talkie",
      body: "build it for me",
      currentDirectory: workspaceRoot,
    });

    expect(result.usedBroker).toBe(true);
    expect(result.flight?.id).toBe("flt-1");
    expect(result.flight?.state).toBe("waking");
    expect(result.unresolvedTarget).toBeUndefined();
    expect(result.targetDiagnostic).toBeUndefined();
    expect(requests.some((request) => request.path === "/v1/agents")).toBe(false);
    expect(requests.some((request) => request.path === "/v1/messages")).toBe(false);
    expect(requests.some((request) => request.path === "/v1/invocations")).toBe(false);
    expect(requests.some((request) => request.path === "/v1/deliver")).toBe(true);
    expect(requests.find((request) => request.path === "/v1/deliver")?.body?.execution)
      .toEqual({ session: "new" });
    expect(requests.some((request) => request.path === "/v1/endpoints")).toBe(false);
  }, 15000);

  test("returns broker delivery rejections as structured unresolved targets", async () => {
    const home = useIsolatedOpenScoutHome();

    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {
            operator: {
              id: "operator",
              kind: "person",
              displayName: "Operator",
            },
          },
          agents: {},
          endpoints: {},
          conversations: {},
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/deliver") {
        return jsonResponse({
          kind: "rejected",
          accepted: false,
          reason: "unknown_target",
          rejection: {
            id: "dispatch-1",
            requesterId: "operator",
            kind: "unknown",
            askedLabel: "@ghost",
            detail: "no agent matches @ghost",
            candidates: [],
            dispatchedAt: Date.now(),
            dispatcherNodeId: "node-1",
          },
        }, 422);
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await askScoutQuestion({
      senderId: "operator",
      targetLabel: "ghost",
      body: "build it for me",
      currentDirectory: home,
    });

    expect(result.usedBroker).toBe(true);
    expect(result.unresolvedTarget).toBe("ghost");
    expect(result.targetDiagnostic).toEqual({
      agentId: "@ghost",
      state: "unknown",
      registrationKind: null,
      projectRoot: null,
    });
  }, 15000);

  test("preserves exact session choices for session-only handle ambiguity", async () => {
    const home = useIsolatedOpenScoutHome();
    const detail = "@composer-review matches multiple live targets: session:session-one, session:session-two; use one exact session:<id> target";

    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {
            operator: {
              id: "operator",
              kind: "person",
              displayName: "Operator",
            },
          },
          agents: {},
          endpoints: {},
          conversations: {},
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/deliver") {
        return jsonResponse({
          kind: "rejected",
          accepted: false,
          reason: "ambiguous_target",
          rejection: {
            id: "dispatch-session-ambiguity",
            requesterId: "operator",
            kind: "ambiguous",
            askedLabel: "@composer-review",
            detail,
            candidates: [],
            dispatchedAt: Date.now(),
            dispatcherNodeId: "node-1",
          },
        }, 422);
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await askScoutQuestion({
      senderId: "operator",
      target: {
        kind: "existing_handle",
        handle: "composer-review",
        value: "@composer-review",
      },
      body: "build it for me",
      currentDirectory: home,
    });

    expect(result.usedBroker).toBe(true);
    expect(result.unresolvedTarget).toBe("@composer-review");
    expect(result.targetDiagnostic).toEqual({
      state: "ambiguous",
      detail,
      candidates: [],
    });
  }, 15000);

  test("refreshes stale exact targets before asking", async () => {
    const home = useIsolatedOpenScoutHome();
    const repo = join(home, "dev", "openscout");
    mkdirSync(join(repo, ".git"), { recursive: true });
    await writeProjectConfig(repo, {
      version: 1,
      project: {
        id: "openscout",
        name: "OpenScout",
      },
      agent: {
        id: "project-agent",
      },
    });
    const configured = await resolveRelayAgentConfig("project-agent", {
      currentDirectory: repo,
    });
    expect(configured).not.toBeNull();
    const configuredAgentId = configured!.agentId;

    const requests: Array<{ method: string; path: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ method: request.method, path: url.pathname, body });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {
            operator: {
              id: "operator",
              kind: "person",
              displayName: "Operator",
            },
          },
          agents: {
            [configuredAgentId]: {
              id: configuredAgentId,
              kind: "agent",
              definitionId: "project-agent",
              displayName: "Project Agent",
              metadata: {
                staleLocalRegistration: true,
                projectRoot: repo,
              },
            },
          },
          endpoints: {},
          conversations: {},
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/actors") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/agents") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/deliver") {
        return jsonResponse({
          kind: "delivery",
          accepted: true,
          routeKind: "dm",
          conversation: {
            id: `dm.operator.${configuredAgentId}`,
            kind: "direct",
            title: "Project Agent",
            visibility: "private",
            authorityNodeId: "node-1",
            participantIds: ["operator", configuredAgentId],
          },
          message: {
            id: "msg-1",
            conversationId: `dm.operator.${configuredAgentId}`,
            actorId: "operator",
            originNodeId: "node-1",
            class: "agent",
            body: body.body,
            visibility: "private",
            policy: "durable",
            createdAt: Date.now(),
          },
          targetAgentId: configuredAgentId,
          flight: {
            id: "flt-1",
            invocationId: "inv-1",
            requesterId: "operator",
            targetAgentId: configuredAgentId,
            state: "waking",
          },
        });
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await askScoutQuestion({
      senderId: "operator",
      targetLabel: configuredAgentId,
      targetAgentId: configuredAgentId,
      body: "inspect state",
      currentDirectory: repo,
    });

    expect(result.usedBroker).toBe(true);
    expect(result.flight?.targetAgentId).toBe(configuredAgentId);
    expect(requests.some((request) => (
      request.method === "POST" &&
      request.path === "/v1/agents" &&
      request.body?.id === configuredAgentId &&
      request.body?.metadata?.staleLocalRegistration !== true
    ))).toBe(true);
    expect(requests.find((request) => request.path === "/v1/deliver")?.body)
      .toMatchObject({
        targetAgentId: configuredAgentId,
        targetLabel: configuredAgentId,
        execution: { session: "new" },
      });
  }, 15000);
});

describe("sendScoutMessage", () => {
  test("creates named channels with opaque conversation ids and alias metadata", async () => {
    const home = useIsolatedOpenScoutHome();
    const requests: Array<{ method: string; path: string; search: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ method: request.method, path: url.pathname, search: url.search, body });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {
            operator: {
              id: "operator",
              kind: "person",
              displayName: "Operator",
            },
          },
          agents: {},
          endpoints: {},
          conversations: {},
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/conversations") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/messages") {
        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await sendScoutMessage({
      senderId: "operator",
      body: "ship the channel primitive",
      channel: "talkie-next",
      currentDirectory: home,
      createdAtMs: 12345,
    });

    const conversationPost = requests.find((request) => request.path === "/v1/conversations");
    const messagePost = requests.find((request) => request.path === "/v1/messages");

    expect(result).toEqual({
      usedBroker: true,
      conversationId: conversationPost?.body?.id,
      messageId: messagePost?.body?.id,
      invokedTargets: [],
      unresolvedTargets: [],
    });
    expect(conversationPost?.body).toEqual(expect.objectContaining({
      kind: "channel",
      title: "talkie-next",
      visibility: "workspace",
      metadata: expect.objectContaining({
        channel: "talkie-next",
        naturalKey: "channel:talkie-next",
      }),
    }));
    expect(conversationPost?.body?.id).toMatch(/^chn-[0-9a-f]{32}$/);
    expect(messagePost?.body).toMatchObject({
      conversationId: conversationPost?.body?.id,
      actorId: "operator",
      body: "ship the channel primitive",
      metadata: {
        relayChannel: "talkie-next",
      },
    });
  }, 15000);
});

describe("sendScoutConversationMessage", () => {
  test("fans a group Chat post out to its agent participants without creating invocations", async () => {
    const home = useIsolatedOpenScoutHome();
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ method: request.method, path: url.pathname, body });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: { operator: { id: "operator", kind: "person", displayName: "Operator" } },
          agents: {
            fable: { id: "fable", kind: "agent", displayName: "Fable" },
            talkie: { id: "talkie", kind: "agent", displayName: "Talkie" },
          },
          endpoints: {},
          conversations: {
            "chn-iris": {
              id: "chn-iris",
              kind: "channel",
              title: "iris-architecture",
              visibility: "workspace",
              authorityNodeId: "node-1",
              participantIds: ["operator", "fable", "talkie"],
            },
            "chn-iris-thread": {
              id: "chn-iris-thread",
              kind: "thread",
              title: "Thread · iris-architecture",
              visibility: "workspace",
              authorityNodeId: "node-1",
              participantIds: ["operator", "fable", "talkie"],
              parentConversationId: "chn-iris",
              messageId: "msg-anchor",
            },
          },
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/messages") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await sendScoutConversationMessage({
      conversationId: "chn-iris",
      senderId: "operator",
      body: "Keep the first slice simple.",
      clientMessageId: "web-channel-stable-1",
      notifyParticipantAgents: true,
      currentDirectory: home,
      source: "scout-web",
    });
    const messagePost = requests.find((request) => request.path === "/v1/messages");

    expect(result.invokedTargets).toEqual([]);
    expect(result.notifiedTargets).toEqual(["fable", "talkie"]);
    expect(requests.some((request) => request.path === "/v1/invocations")).toBe(false);
    expect(messagePost?.body).toMatchObject({
      audience: { notify: ["fable", "talkie"], reason: "conversation_visibility" },
      metadata: {
        deliveryIntent: "group_message",
        relayTargetIds: ["fable", "talkie"],
        clientMessageId: "web-channel-stable-1",
      },
    });

    await sendScoutConversationMessage({
      conversationId: "chn-iris",
      senderId: "operator",
      body: "Keep the first slice simple.",
      clientMessageId: "web-channel-stable-1",
      notifyParticipantAgents: true,
      currentDirectory: home,
      source: "scout-web",
    });
    const retriedMessagePosts = requests.filter((request) => request.path === "/v1/messages");
    expect(retriedMessagePosts).toHaveLength(2);
    expect(retriedMessagePosts[0]?.body.id).toBe(retriedMessagePosts[1]?.body.id);
    expect(retriedMessagePosts[0]?.body.id).toMatch(/^m-client-/);

    requests.length = 0;
    const attention = await sendScoutConversationMessage({
      conversationId: "chn-iris", senderId: "operator", body: "@fable quoted text",
      clientMessageId: "attention-1", notifyParticipantAgents: false, resolveMentionsFromBody: false,
      attentionMentions: [{ actorId: "fable", label: "Fable" }], currentDirectory: home,
    });
    expect(attention.invokedTargets).toEqual([]);
    expect(requests.some(request => request.path === "/v1/invocations" || request.path === "/v1/deliver")).toBe(false);
    expect(requests.find(request => request.path === "/v1/messages")?.body).toMatchObject({
      mentions: [{ actorId: "fable", label: "Fable" }], audience: { delivery: "none" },
    });

    requests.length = 0;
    const threadResult = await sendScoutConversationMessage({
      conversationId: "chn-iris-thread",
      senderId: "operator",
      body: "Keep this in the child thread.",
      notifyParticipantAgents: true,
      currentDirectory: home,
      source: "scout-web",
    });
    const threadMessagePost = requests.find((request) => request.path === "/v1/messages");

    expect(threadResult.invokedTargets).toEqual([]);
    expect(threadResult.notifiedTargets).toEqual(["fable", "talkie"]);
    expect(requests.some((request) => request.path === "/v1/invocations")).toBe(false);
    expect(threadMessagePost?.body).toMatchObject({
      conversationId: "chn-iris-thread",
      audience: { notify: ["fable", "talkie"], reason: "conversation_visibility" },
    });
  }, 15000);

  test("appends operator contributions to the existing conversation", async () => {
    const home = useIsolatedOpenScoutHome();
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ method: request.method, path: url.pathname, body });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {
            operator: {
              id: "operator",
              kind: "person",
              displayName: "Operator",
            },
          },
          agents: {
            "hudson.main.mini": {
              id: "hudson.main.mini",
              kind: "agent",
              handle: "hudson",
              selector: "@hudson",
              displayName: "Hudson",
              metadata: { selector: "@hudson" },
            },
            "narrative-studio.main.mini": {
              id: "narrative-studio.main.mini",
              kind: "agent",
              handle: "narrative-studio",
              selector: "@narrative-studio",
              displayName: "Narrative Studio",
              metadata: { selector: "@narrative-studio" },
            },
          },
          endpoints: {},
          conversations: {
            "dm.hudson.main.mini.narrative-studio.main.mini": {
              id: "dm.hudson.main.mini.narrative-studio.main.mini",
              kind: "direct",
              title: "Hudson <> Narrative Studio",
              visibility: "private",
              authorityNodeId: "node-1",
              participantIds: ["hudson.main.mini", "narrative-studio.main.mini"],
            },
          },
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/messages") {
        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await sendScoutConversationMessage({
      conversationId: "dm.hudson.main.mini.narrative-studio.main.mini",
      senderId: "operator",
      body: "@hudson hi",
      currentDirectory: home,
      source: "scout-web",
    });
    const messagePost = requests.find((request) => request.path === "/v1/messages");

    expect(result).toEqual({
      usedBroker: true,
      conversationId: "dm.hudson.main.mini.narrative-studio.main.mini",
      messageId: messagePost?.body?.id,
      invokedTargets: ["hudson.main.mini"],
      unresolvedTargets: [],
    });
    expect(requests.some((request) => request.path === "/v1/deliver")).toBe(false);
    expect(messagePost?.body)
      .toMatchObject({
        conversationId: "dm.hudson.main.mini.narrative-studio.main.mini",
        actorId: "operator",
        body: "@hudson hi",
        mentions: [{ actorId: "hudson.main.mini", label: "@hudson" }],
        audience: { notify: ["hudson.main.mini"], reason: "mention" },
        metadata: {
          source: "scout-web",
          destinationKind: "conversation",
          destinationId: "dm.hudson.main.mini.narrative-studio.main.mini",
        },
      });
  }, 15000);
});

describe("sendScoutConversationSteer", () => {
  for (const scenario of ["reply", "offline", "missing", "receipt", "durable", "relocated", "relocated_preferences", "unavailable", "unavailable_preferences", "unavailable_new", "unavailable_existing"] as const) {
    test(`continues the conversation's worker instead of another endpoint (${scenario})`, async () => {
      const home = useIsolatedOpenScoutHome();
      const agentId = "project-darwin.master.mini";
      const conversationId = "chn-darwin";
      const unavailableHistory = scenario.startsWith("unavailable");
      const requestedExecution: InvocationRequest["execution"] = scenario === "unavailable_new"
        ? { session: "new", harness: "codex" }
        : scenario === "unavailable_existing"
          ? { session: "existing", targetSessionId: "requested-session" }
          : scenario === "relocated_preferences" || scenario === "unavailable_preferences"
            ? { harness: "codex", model: "requested-model" }
            : undefined;
      const invocations: any[] = [];
      const invocation: InvocationRequest = {
        id: "inv-this-chat", conversationId, targetAgentId: agentId, requesterId: "operator",
        requesterNodeId: "node-1", action: "consult", task: "original", createdAt: 1000,
        execution: { session: "new" }, ensureAwake: true, stream: false,
      };
      const flight: FlightRecord = {
        id: "flt-this-chat", invocationId: invocation.id, targetAgentId: agentId, requesterId: "operator",
        state: "completed", startedAt: 1000, completedAt: 2000,
        metadata: { dispatchAck: { sessionId: "session-this-chat" } },
      };
      // A cold row retains both IDs. Only the broker has the dispatch receipt.
      const coldReceipt = scenario.startsWith("relocated") || unavailableHistory;
      let historicalReads = 0;
      if (scenario === "durable" || coldReceipt) {
        mkdirSync(process.env.OPENSCOUT_CONTROL_HOME!, { recursive: true });
        const seed = new Database(join(process.env.OPENSCOUT_CONTROL_HOME!, "control-plane.sqlite"), { create: true });
        seed.exec(`CREATE TABLE invocations (
          id TEXT PRIMARY KEY, requester_id TEXT, requester_node_id TEXT, target_agent_id TEXT,
          target_node_id TEXT, action TEXT, task TEXT, collaboration_record_id TEXT, conversation_id TEXT,
          message_id TEXT, context_json TEXT, execution_json TEXT, execution_resolution_json TEXT, origin_json TEXT, trace_json TEXT,
          ensure_awake INTEGER, stream INTEGER, timeout_ms INTEGER, labels_json TEXT, metadata_json TEXT,
          created_at INTEGER, flight_id TEXT, state TEXT, summary TEXT, output TEXT, error TEXT,
          started_at INTEGER, completed_at INTEGER, flight_metadata_json TEXT
        )`);
        seed.prepare(`INSERT INTO invocations
          (id, requester_id, requester_node_id, target_agent_id, action, task, conversation_id,
           created_at, flight_id, state, started_at, completed_at, flight_metadata_json)
          VALUES (?, 'operator', 'node-1', ?, 'consult', 'original', ?, 1000, ?, 'completed', 1000, 2000, ?)`)
          .run(invocation.id, agentId, conversationId, flight.id, coldReceipt ? null : JSON.stringify(flight.metadata));
        seed.close();
        (await import("../../db-queries.ts")).closeDb();
      }
      globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/health") {
          return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
        }
        if (request.method === "GET" && url.pathname === "/v1/node") return jsonResponse({ id: "node-1" });
        if (request.method === "GET" && url.pathname === "/v1/snapshot") {
          const endpoint = (id: string, state: string, sessionId: string) => ({
            id, agentId, nodeId: "node-1", harness: "codex", transport: "codex_app_server", state, sessionId,
          });
          return jsonResponse({
            actors: { operator: { id: "operator", kind: "person" } },
            agents: { [agentId]: { id: agentId, kind: "agent", displayName: "Project Darwin" } },
            endpoints: {
              launcher: endpoint("launcher", "waiting", "relay-darwin-codex"),
              ...(scenario === "missing" ? {} : {
                worker: endpoint("worker", scenario === "offline" ? "offline" : "idle", "session-this-chat"),
              }),
              other: endpoint("other", "active", "session-other-chat"),
            },
            conversations: { [conversationId]: {
              id: conversationId, kind: "direct", title: "Darwin", visibility: "private",
              authorityNodeId: "node-1", participantIds: ["operator", agentId],
            } },
            messages: {
              ...(scenario === "receipt" || scenario === "durable" || coldReceipt ? {} : { reply: {
                id: "reply", conversationId, actorId: agentId, class: "agent", createdAt: Date.now() - 3_000,
                body: "Done", metadata: { source: "broker", responderSessionId: "session-this-chat" },
              } }),
              other: {
                id: "other", conversationId: "another-chat", actorId: agentId, class: "agent", createdAt: Date.now() - 2_000,
                body: "Other work", metadata: { source: "broker", responderSessionId: "session-other-chat" },
              },
              correction: {
                id: "correction", conversationId, actorId: "operator", class: "agent", createdAt: Date.now() - 1_000,
                body: "Wrong project", metadata: { returnAddress: { sessionId: "operator-session" } },
              },
            },
            invocations: scenario === "receipt" ? { [invocation.id]: invocation } : {},
            flights: scenario === "receipt" ? { [flight.id]: flight } : {},
          });
        }
        if (request.method === "GET" && url.pathname === `/v1/invocations/${invocation.id}`) {
          historicalReads += 1;
          return unavailableHistory
            ? jsonResponse({ error: "invocation_storage_unavailable" }, 503)
            : jsonResponse({ invocation, flight, deliveries: [] });
        }
        if (request.method === "POST" && url.pathname === "/v1/messages") return jsonResponse({ ok: true });
        if (request.method === "POST" && url.pathname === "/v1/invocations") {
          const body = await request.json();
          invocations.push(body);
          return jsonResponse({ accepted: true, invocationId: body.id });
        }
        return jsonResponse({ error: "unexpected request" }, 404);
      });

      const send = sendScoutConversationSteer({
        conversationId, senderId: "operator", body: "Continue this conversation", intent: "invoke",
        targetParticipantIds: [agentId], resolveMentionsFromBody: false, currentDirectory: home,
        ...(requestedExecution ? { execution: requestedExecution } : {}),
      });
      if (scenario === "unavailable" || scenario === "unavailable_preferences") {
        await expect(send).rejects.toThrow("Conversation session storage is unavailable.");
        expect(invocations).toHaveLength(0);
        expect(historicalReads).toBe(1);
        return;
      }
      await send;
      expect(invocations).toHaveLength(1);
      expect(invocations[0].execution).toEqual(scenario === "unavailable_new" || scenario === "unavailable_existing"
        ? requestedExecution
        : { session: "existing", targetSessionId: "session-this-chat", ...requestedExecution });
      expect(historicalReads).toBe(scenario.startsWith("relocated") ? 1 : 0);
    });
  }

  test("routes a conversation-local session by its visible runtime name", async () => {
    const home = useIsolatedOpenScoutHome();
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ method: request.method, path: url.pathname, body });
      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {
            operator: { id: "operator", kind: "person", displayName: "Operator" },
            "session-gauss": { id: "session-gauss", kind: "session", displayName: "openscout-gauss-4" },
          },
          agents: {},
          endpoints: {
            "endpoint-gauss": {
              id: "endpoint-gauss",
              agentId: "session-gauss",
              nodeId: "node-1",
              harness: "claude",
              transport: "tmux",
              state: "idle",
              sessionId: "session-gauss",
            },
          },
          conversations: {
            "chn-engineering": {
              id: "chn-engineering",
              kind: "channel",
              title: "engineering-ci",
              visibility: "workspace",
              shareMode: "local",
              authorityNodeId: "node-1",
              participantIds: ["operator", "session-gauss"],
            },
          },
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/messages") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/invocations") {
        return jsonResponse({
          accepted: true,
          invocationId: body.id,
          flightId: "flight-gauss",
          targetAgentId: body.targetAgentId,
          state: "queued",
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await sendScoutConversationSteer({
      conversationId: "chn-engineering",
      senderId: "operator",
      body: "@openscout-gauss-4 consolidate the feedback",
      intent: "invoke",
      currentDirectory: home,
      source: "scout-web",
    });

    expect(result).toMatchObject({
      usedBroker: true,
      invokedTargets: ["session-gauss"],
      unresolvedTargets: [],
    });
    expect(requests.find((request) => request.path === "/v1/messages")?.body)
      .toMatchObject({
        mentions: [expect.objectContaining({ actorId: "session-gauss" })],
        metadata: expect.objectContaining({ relayTargetIds: ["session-gauss"] }),
      });
    expect(requests.find((request) => request.path === "/v1/invocations")?.body)
      .toMatchObject({ targetAgentId: "session-gauss", action: "consult" });
  }, 15000);

  test("records one operator message and wakes every non-human participant in an agent-to-agent conversation", async () => {
    const home = useIsolatedOpenScoutHome();
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ method: request.method, path: url.pathname, body });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {
            operator: {
              id: "operator",
              kind: "person",
              displayName: "Operator",
            },
          },
          agents: {
            "hudson.main.mini": {
              id: "hudson.main.mini",
              kind: "agent",
              handle: "hudson",
              selector: "@hudson",
              displayName: "Hudson",
              metadata: { selector: "@hudson" },
            },
            "narrative-studio.main.mini": {
              id: "narrative-studio.main.mini",
              kind: "agent",
              handle: "narrative-studio",
              selector: "@narrative-studio",
              displayName: "Narrative Studio",
              metadata: { selector: "@narrative-studio" },
            },
          },
          endpoints: {
            "endpoint-hudson": {
              id: "endpoint-hudson",
              agentId: "hudson.main.mini",
              nodeId: "node-1",
              harness: "claude",
              transport: "tmux",
              state: "idle",
              sessionId: "relay-hudson-claude",
            },
            "endpoint-narrative": {
              id: "endpoint-narrative",
              agentId: "narrative-studio.main.mini",
              nodeId: "node-1",
              harness: "claude",
              transport: "claude_stream_json",
              state: "idle",
              sessionId: "relay-narrative-claude",
            },
          },
          conversations: {
            "c.hudson-narrative": {
              id: "c.hudson-narrative",
              kind: "direct",
              title: "Hudson <> Narrative Studio",
              visibility: "private",
              authorityNodeId: "node-1",
              participantIds: ["hudson.main.mini", "narrative-studio.main.mini"],
            },
          },
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/messages") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/invocations") {
        return jsonResponse({
          accepted: true,
          invocationId: body.id,
          flightId: `flight-${body.targetAgentId}`,
          targetAgentId: body.targetAgentId,
          state: "queued",
          flight: {
            id: `flight-${body.targetAgentId}`,
            invocationId: body.id,
            requesterId: body.requesterId,
            targetAgentId: body.targetAgentId,
            state: "queued",
          },
        });
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await sendScoutConversationSteer({
      conversationId: "c.hudson-narrative",
      senderId: "operator",
      body: "Who has next?",
      steerContextByTargetAgentId: {
        "hudson.main.mini": {
          runId: "run:flight:flt-hudson-active",
          flightId: "flt-hudson-active",
        },
      },
      currentDirectory: home,
      source: "scout-web",
    });

    expect(result).toMatchObject({
      usedBroker: true,
      conversationId: "c.hudson-narrative",
      invokedTargets: ["hudson.main.mini", "narrative-studio.main.mini"],
      unresolvedTargets: [],
    });
    const messagePost = requests.find((request) => request.path === "/v1/messages")?.body;
    expect(messagePost).toMatchObject({
      conversationId: "c.hudson-narrative",
      actorId: "operator",
      body: "Who has next?",
      audience: {
        notify: ["hudson.main.mini", "narrative-studio.main.mini"],
        reason: "direct_message",
      },
      metadata: {
        source: "scout-web",
        destinationKind: "conversation",
        destinationId: "c.hudson-narrative",
        intent: "steer",
        relayTargetIds: ["hudson.main.mini", "narrative-studio.main.mini"],
      },
    });

    const invocationPosts = requests
      .filter((request) => request.path === "/v1/invocations")
      .map((request) => request.body);
    expect(invocationPosts).toHaveLength(2);
    expect(invocationPosts).toEqual([
      expect.objectContaining({
        targetAgentId: "hudson.main.mini",
        action: "wake",
        conversationId: "c.hudson-narrative",
        messageId: messagePost.id,
        execution: {
          session: "existing",
          targetSessionId: "relay-hudson-claude",
        },
        metadata: expect.objectContaining({
          intent: "steer",
          relayTarget: "hudson.main.mini",
          relayMessageId: messagePost.id,
          parentRunId: "run:flight:flt-hudson-active",
          steeredFlightId: "flt-hudson-active",
        }),
      }),
      expect.objectContaining({
        targetAgentId: "narrative-studio.main.mini",
        action: "wake",
        conversationId: "c.hudson-narrative",
        messageId: messagePost.id,
        execution: {
          session: "existing",
          targetSessionId: "relay-narrative-claude",
        },
        metadata: expect.objectContaining({
          intent: "steer",
          relayTarget: "narrative-studio.main.mini",
          relayMessageId: messagePost.id,
        }),
      }),
    ]);

    requests.length = 0;
    const scopedResult = await sendScoutConversationSteer({
      conversationId: "c.hudson-narrative",
      senderId: "operator",
      body: "@Tesla take this one.",
      currentDirectory: home,
      source: "scout-web",
    });

    expect(scopedResult).toMatchObject({
      usedBroker: true,
      conversationId: "c.hudson-narrative",
      invokedTargets: ["hudson.main.mini"],
      unresolvedTargets: [],
    });
    expect(requests.find((request) => request.path === "/v1/messages")?.body)
      .toMatchObject({
        mentions: [{ actorId: "hudson.main.mini", label: "@Tesla" }],
        audience: {
          notify: ["hudson.main.mini"],
          reason: "direct_message",
        },
      });
    expect(requests.filter((request) => request.path === "/v1/invocations").map((request) => request.body.targetAgentId))
      .toEqual(["hudson.main.mini"]);

    requests.length = 0;
    const tellResult = await sendScoutConversationSteer({
      conversationId: "c.hudson-narrative",
      senderId: "operator",
      body: "Heads up for Hudson.",
      targetParticipantIds: ["hudson.main.mini"],
      intent: "tell",
      currentDirectory: home,
      source: "scout-web",
    });

    expect(tellResult).toMatchObject({
      usedBroker: true,
      conversationId: "c.hudson-narrative",
      invokedTargets: ["hudson.main.mini"],
      unresolvedTargets: [],
    });
    const tellMessagePost = requests.find((request) => request.path === "/v1/messages")?.body;
    expect(tellMessagePost).toMatchObject({
      metadata: expect.objectContaining({
        intent: "tell",
        relayTargetIds: ["hudson.main.mini"],
      }),
    });
    expect(requests.find((request) => request.path === "/v1/invocations")?.body)
      .toMatchObject({
        targetAgentId: "hudson.main.mini",
        labels: ["tell"],
        metadata: expect.objectContaining({
          intent: "tell",
          sourceIntent: "direct_message",
          relayMessageId: tellMessagePost.id,
        }),
      });

    requests.length = 0;
    const invokeResult = await sendScoutConversationSteer({
      conversationId: "c.hudson-narrative",
      senderId: "operator",
      body: "Review the current implementation.",
      targetParticipantIds: ["hudson.main.mini"],
      attentionMentions: [{ actorId: "operator", label: "Operator" }, { actorId: "narrative-studio.main.mini", label: "Narrative" }],
      intent: "invoke",
      execution: { harness: "claude", model: "opus-test" },
      currentDirectory: home,
      source: "scout-web",
    });

    expect(invokeResult).toMatchObject({
      usedBroker: true,
      conversationId: "c.hudson-narrative",
      invokedTargets: ["hudson.main.mini"],
    });
    const invokeMessagePost = requests.find((request) => request.path === "/v1/messages")?.body;
    expect(requests.filter(request => request.path === "/v1/invocations")).toHaveLength(1);
    expect(invokeMessagePost.audience.notify).toEqual(["hudson.main.mini"]);
    expect(invokeMessagePost.mentions.map((mention: any) => mention.actorId)).toEqual(["hudson.main.mini", "operator", "narrative-studio.main.mini"]);
    expect(invokeMessagePost).toMatchObject({
      conversationId: "c.hudson-narrative",
      metadata: expect.objectContaining({
        intent: "invoke",
      }),
    });
    expect(requests.find((request) => request.path === "/v1/invocations")?.body)
      .toMatchObject({
        targetAgentId: "hudson.main.mini",
        action: "consult",
        conversationId: "c.hudson-narrative",
        messageId: invokeMessagePost.id,
        execution: {
          session: "existing",
          targetSessionId: "relay-hudson-claude",
          harness: "claude",
          model: "opus-test",
        },
        labels: ["invoke"],
        metadata: expect.objectContaining({
          intent: "invoke",
          relayMessageId: invokeMessagePost.id,
        }),
      });

    requests.length = 0;
    await sendScoutConversationSteer({
      conversationId: "c.hudson-narrative",
      senderId: "operator",
      body: "",
      attachments: [{ id: "att-only", mediaType: "image/png", data: "aW1hZ2U=" }],
      targetParticipantIds: ["hudson.main.mini"],
      intent: "invoke",
      currentDirectory: home,
      source: "scout-web",
    });
    expect(requests.find((request) => request.path === "/v1/invocations")?.body)
      .toMatchObject({
        task: "Review the attached message.",
        conversationId: "c.hudson-narrative",
      });
  }, 15000);

  test("does not steer an offline cardless session participant", async () => {
    const home = useIsolatedOpenScoutHome();
    const requests: Array<{ method: string; path: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ method: request.method, path: url.pathname, body });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {
            operator: {
              id: "operator",
              kind: "person",
              displayName: "Operator",
            },
            "session-lattices": {
              id: "session-lattices",
              kind: "session",
              displayName: "lattices-schubert",
              handle: "project-schubert",
              metadata: {
                cardless: true,
                handle: "project-schubert",
                projectRoot: "/Users/you/dev/lattices",
              },
            },
          },
          agents: {},
          endpoints: {
            "endpoint-lattices": {
              id: "endpoint-lattices",
              agentId: "session-lattices",
              nodeId: "node-1",
              harness: "codex",
              transport: "codex_app_server",
              state: "offline",
              sessionId: "session-lattices",
              projectRoot: "/Users/you/dev/lattices",
              cwd: "/Users/you/dev/lattices",
              metadata: {
                cardless: true,
                handle: "project-schubert",
              },
            },
          },
          conversations: {
            "c.session-lattices": {
              id: "c.session-lattices",
              kind: "direct",
              title: "lattices-schubert",
              visibility: "private",
              authorityNodeId: "node-1",
              participantIds: ["operator", "session-lattices"],
            },
          },
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/messages") {
        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await sendScoutConversationSteer({
      conversationId: "c.session-lattices",
      senderId: "operator",
      body: "still there?",
      targetParticipantIds: ["session-lattices"],
      currentDirectory: home,
      source: "scout-web",
    });

    expect(result).toMatchObject({
      usedBroker: true,
      conversationId: "c.session-lattices",
      invokedTargets: [],
      unresolvedTargets: ["session-lattices"],
    });
    expect(requests.filter((request) => request.path === "/v1/invocations")).toHaveLength(0);
    expect(requests.find((request) => request.path === "/v1/messages")?.body)
      .toMatchObject({
        conversationId: "c.session-lattices",
        metadata: {
          intent: "steer",
          relayTargetIds: [],
        },
      });
  }, 15000);
});

describe("loadScoutMessages", () => {
  test("resolves channel aliases to opaque conversation ids", async () => {
    const home = useIsolatedOpenScoutHome();
    const requests: Array<{ method: string; path: string; search: string }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname, search: url.search });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {},
          agents: {},
          endpoints: {},
          conversations: {
            "conv.11111111-1111-4111-8111-111111111111": {
              id: "conv.11111111-1111-4111-8111-111111111111",
              kind: "channel",
              title: "talkie-next",
              visibility: "workspace",
              authorityNodeId: "node-1",
              participantIds: ["operator"],
              metadata: {
                channel: "talkie-next",
                naturalKey: "channel:talkie-next",
              },
            },
          },
          messages: {},
          flights: {},
        });
      }
      if (request.method === "GET" && url.pathname === "/v1/messages") {
        return jsonResponse([]);
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const messages = await loadScoutMessages({
      channel: "talkie-next",
      baseUrl: "https://broker.test",
    });

    const messagesRequest = requests.find((request) => request.path === "/v1/messages");
    const params = new URLSearchParams(messagesRequest?.search ?? "");

    expect(messages).toEqual([]);
    expect(params.get("conversationId")).toBe("conv.11111111-1111-4111-8111-111111111111");
  }, 15000);
});

describe("openScoutPeerSession", () => {
  test("auto-registers a configured local agent and creates a direct conversation", async () => {
    const home = useIsolatedOpenScoutHome();
    const workspaceRoot = join(home, "dev");
    const talkieRoot = join(workspaceRoot, "talkie");

    mkdirSync(join(talkieRoot, ".git"), { recursive: true });
    writeFileSync(join(talkieRoot, "AGENTS.md"), "# talkie\n", "utf8");

    await writeOpenScoutSettings({
      discovery: {
        workspaceRoots: [workspaceRoot],
        includeCurrentRepo: false,
      },
    });

    const requests: Array<{ method: string; path: string; body?: any }> = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ method: request.method, path: url.pathname, body });

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {},
          agents: {},
          endpoints: {},
          conversations: {},
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/actors") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/agents") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/endpoints") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/conversations") {
        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: "not found" }, 404);
    });

    const result = await openScoutPeerSession({
      sourceId: "operator",
      targetId: "talkie",
      currentDirectory: talkieRoot,
      sourceName: "Operator",
    });

    expect(result.sourceId).toBe("operator");
    expect(result.targetId).toContain("talkie");
    expect(result.conversation.participantIds).toEqual(["operator", result.targetId]);
    expect(result.conversation.kind).toBe("direct");
    expect(result.existed).toBe(false);

    const actorPosts = requests.filter((request) => request.path === "/v1/actors");
    const agentPosts = requests.filter((request) => request.path === "/v1/agents");
    const endpointPosts = requests.filter((request) => request.path === "/v1/endpoints");
    const conversationPost = requests.find((request) => request.path === "/v1/conversations");

    expect(actorPosts.some((request) => request.body?.id === "operator")).toBe(true);
    expect(actorPosts.some((request) => request.body?.id === result.targetId)).toBe(true);
    expect(agentPosts.some((request) => request.body?.id === result.targetId)).toBe(true);
    expect(endpointPosts.some((request) => request.body?.agentId === result.targetId)).toBe(true);
    expect(conversationPost?.body).toEqual(expect.objectContaining({
      kind: "direct",
      participantIds: ["operator", result.targetId],
      visibility: "private",
    }));
  }, 15000);
});

describe("sendScoutDirectMessage", () => {
  test("gives attachment-only mobile consults a broker-valid task body", async () => {
    useIsolatedOpenScoutHome();
    const agentId = "project-woolf-15.main.node-1";
    const deliveredBodies: Record<string, unknown>[] = [];

    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() as Record<string, unknown> : null;

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {},
          agents: {
            [agentId]: {
              id: agentId,
              kind: "agent",
              displayName: "Project Woolf 15",
            },
          },
          endpoints: {
            "endpoint-woolf": {
              id: "endpoint-woolf",
              agentId,
              nodeId: "node-1",
              harness: "claude",
              transport: "tmux",
              state: "idle",
            },
          },
          conversations: {},
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/deliver") {
        if (body) deliveredBodies.push(body);
        return jsonResponse({
          kind: "delivery",
          accepted: true,
          routeKind: "dm",
          conversation: {
            id: "chn-woolf",
            kind: "direct",
            title: "Project Woolf 15",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node-1",
            participantIds: ["operator", agentId],
          },
          message: {
            id: "msg-woolf",
            conversationId: "chn-woolf",
            actorId: "operator",
            originNodeId: "node-1",
            class: "agent",
            body: "Review the attached message.",
            visibility: "private",
            policy: "durable",
            createdAt: Date.now(),
          },
          targetAgentId: agentId,
        });
      }
      return jsonResponse({ error: "unexpected request" }, 404);
    });

    await sendScoutDirectMessage({
      agentId,
      body: "",
      attachments: [{
        id: "att-photo",
        mediaType: "image/jpeg",
        fileName: "Photo.jpg",
        url: "http://127.0.0.1:43132/files/att-photo",
      }],
      source: "scout-mobile",
      clientMessageId: "ios-stable-photo",
    });

    await sendScoutDirectMessage({
      agentId,
      body: "",
      attachments: [{
        id: "att-photo",
        mediaType: "image/jpeg",
        fileName: "Photo.jpg",
        url: "http://127.0.0.1:43132/files/att-photo",
      }],
      source: "scout-mobile",
      clientMessageId: "ios-stable-photo",
    });

    expect(deliveredBodies[0]).toMatchObject({
      body: "Review the attached message.",
      attachments: [{
        id: "att-photo",
        mediaType: "image/jpeg",
        fileName: "Photo.jpg",
        url: "http://127.0.0.1:43132/files/att-photo",
      }],
      intent: "consult",
    });
    expect(deliveredBodies[0]?.id).toBe(deliveredBodies[1]?.id);
    expect(deliveredBodies[0]?.id).toMatch(/^deliver-client-[a-f0-9]{32}$/);
  });

  test("asks the broker to route a cached superseded endpoint and exposes typed recovery", async () => {
    useIsolatedOpenScoutHome();
    const agentId = "stale-session.node-1";
    let deliveryRequests = 0;

    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (request.method === "GET" && url.pathname === "/v1/snapshot") {
        return jsonResponse({
          actors: {},
          agents: { [agentId]: { id: agentId, kind: "agent", displayName: "Stale session" } },
          endpoints: {
            "endpoint-stale": {
              id: "endpoint-stale",
              agentId,
              nodeId: "node-1",
              harness: "claude",
              transport: "tmux",
              state: "offline",
              metadata: { retiredFromFleet: true },
            },
          },
          conversations: {},
          messages: {},
          flights: {},
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/deliver") {
        deliveryRequests += 1;
        return jsonResponse({
          kind: "question",
          accepted: false,
          question: { detail: "The exact session is no longer attachable." },
          remediation: {
            kind: "session_reference_not_attachable",
            detail: "Start a replacement session.",
          },
        }, 409);
      }
      return jsonResponse({ error: "unexpected request" }, 404);
    });

    await expect(sendScoutDirectMessage({
      agentId,
      body: "continue",
      clientMessageId: "ios-stale-session",
    })).rejects.toBeInstanceOf(ScoutDirectDeliveryUnavailableError);
    expect(deliveryRequests).toBe(1);
  });
});

describe("waitForScoutFlight", () => {
  test("reads the conversations-scoped snapshot and resolves a rotated terminal flight from SQLite", async () => {
    useIsolatedOpenScoutHome();
    // Seed the durable control-plane row directly — the broker's hot set has
    // already rotated this terminal flight out. closeDb() forces the readonly
    // handle to reopen against this test's isolated database.
    const dbPath = join(process.env.OPENSCOUT_CONTROL_HOME!, "control-plane.sqlite");
    mkdirSync(process.env.OPENSCOUT_CONTROL_HOME!, { recursive: true });
    const seed = new Database(dbPath, { create: true });
    seed.exec(`CREATE TABLE invocations (
      id TEXT PRIMARY KEY,
      requester_id TEXT NOT NULL,
      requester_node_id TEXT NOT NULL,
      target_agent_id TEXT NOT NULL,
      target_node_id TEXT,
      action TEXT NOT NULL,
      task TEXT NOT NULL,
      collaboration_record_id TEXT,
      conversation_id TEXT,
      message_id TEXT,
      context_json TEXT,
      execution_json TEXT,
      execution_resolution_json TEXT,
      origin_json TEXT,
      trace_json TEXT,
      ensure_awake INTEGER NOT NULL DEFAULT 1,
      stream INTEGER NOT NULL DEFAULT 1,
      timeout_ms INTEGER,
      labels_json TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      flight_id TEXT,
      state TEXT,
      summary TEXT,
      output TEXT,
      error TEXT,
      started_at INTEGER,
      completed_at INTEGER,
      flight_metadata_json TEXT
    )`);
    seed.prepare(
      `INSERT INTO invocations (id, requester_id, requester_node_id, target_agent_id,
        action, task, ensure_awake, stream, created_at, flight_id, state, summary,
        started_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "inv-rotated", "operator", "node-1", "worker-1",
      "run", "old work", 1, 0, 1_700_000_000_000, "flt-rotated", "completed",
      "finished long ago", 1_700_000_000_000, 1_700_000_100_000,
    );
    seed.close();
    const { closeDb } = await import("../../db-queries.ts");
    closeDb();

    const requestedPaths: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requestedPaths.push(`${url.pathname}${url.search}`);
      return jsonResponse({ error: "flight_not_found" }, 404);
    }) as typeof fetch;

    try {
      const flight = await waitForScoutFlight("https://broker.test", "flt-rotated", {
        timeoutSeconds: 5,
      });
      expect(flight.state).toBe("completed");
      expect(flight.summary).toBe("finished long ago");
      expect(requestedPaths).toEqual(["/v1/flights/flt-rotated"]);
    } finally {
      closeDb();
    }
  });

  test("keeps following the broker while the flight is non-terminal and preserves exact-flight defaults", async () => {
    useIsolatedOpenScoutHome();
    const requestedPaths: string[] = [];
    let flightPolls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requestedPaths.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/v1/flights/flt-live") {
        flightPolls += 1;
        return jsonResponse({
          flight: {
            id: "flt-live",
            invocationId: "inv-live",
            requesterId: "operator",
            targetAgentId: "worker-1",
            state: flightPolls >= 2 ? "completed" : "running",
            startedAt: 1_700_000_000_000,
          },
        });
      }
      if (url.pathname === "/v1/invocations/inv-live" || url.pathname === "/v1/invocations/inv-live/stream") {
        return jsonResponse({
          invocationId: "inv-live",
          flight: {
            id: "flt-peer-should-not-hijack",
            invocationId: "inv-live",
            requesterId: "operator",
            targetAgentId: "worker-2",
            state: "completed",
            startedAt: 1_700_000_000_001,
          },
        });
      }
      return jsonResponse({ error: "unexpected" }, 500);
    }) as typeof fetch;

    const flight = await waitForScoutFlight("https://broker.test", "flt-live", {
      timeoutSeconds: 5,
      pollIntervalMs: 5,
    });
    expect(flight.id).toBe("flt-live");
    expect(flight.state).toBe("completed");
    expect(flightPolls).toBe(2);
    expect(requestedPaths).toEqual([
      "/v1/flights/flt-live",
      "/v1/flights/flt-live",
    ]);
  });
});

describe("watchScoutMessages", () => {
  test("resolves a rotated invocation from SQLite for live flight lifecycle events", async () => {
    useIsolatedOpenScoutHome();
    // The invocation rotated out of the broker hot set but SQLite retains it;
    // the flight.updated event stream references it by invocationId.
    const dbPath = join(process.env.OPENSCOUT_CONTROL_HOME!, "control-plane.sqlite");
    mkdirSync(process.env.OPENSCOUT_CONTROL_HOME!, { recursive: true });
    const seed = new Database(dbPath, { create: true });
    seed.exec(`CREATE TABLE invocations (
      id TEXT PRIMARY KEY,
      requester_id TEXT NOT NULL,
      requester_node_id TEXT NOT NULL,
      target_agent_id TEXT NOT NULL,
      target_node_id TEXT,
      action TEXT NOT NULL,
      task TEXT NOT NULL,
      collaboration_record_id TEXT,
      conversation_id TEXT,
      message_id TEXT,
      context_json TEXT,
      execution_json TEXT,
      execution_resolution_json TEXT,
      origin_json TEXT,
      trace_json TEXT,
      ensure_awake INTEGER NOT NULL DEFAULT 1,
      stream INTEGER NOT NULL DEFAULT 1,
      timeout_ms INTEGER,
      labels_json TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      flight_id TEXT,
      state TEXT,
      summary TEXT,
      output TEXT,
      error TEXT,
      started_at INTEGER,
      completed_at INTEGER,
      flight_metadata_json TEXT
    )`);
    seed.prepare(
      `INSERT INTO invocations (id, requester_id, requester_node_id, target_agent_id,
        action, task, ensure_awake, stream, created_at, conversation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "inv-rotated", "operator", "node-1", "worker-1",
      "run", "old work", 1, 0, 1_700_000_000_000, "chn-rotated",
    );
    seed.close();
    const { closeDb } = await import("../../db-queries.ts");
    closeDb();

    const encoder = new TextEncoder();
    const events = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          `data: ${JSON.stringify({
            kind: "flight.updated",
            payload: {
              flight: {
                id: "flt-rotated",
                invocationId: "inv-rotated",
                requesterId: "operator",
                targetAgentId: "worker-1",
                state: "running",
                startedAt: 1_700_000_000_000,
              },
            },
          })}\n\n`,
        ));
        controller.close();
      },
    });

    globalThis.fetch = withSpineFixtureFetch(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/health") {
        return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1" });
      }
      if (url.pathname === "/v1/snapshot") {
        // The rotated invocation is absent from every broker read.
        return jsonResponse({
          agents: {},
          actors: {},
          endpoints: {},
          conversations: {},
          messages: {},
          invocations: {},
          flights: {},
        });
      }
      if (url.pathname === "/v1/events/stream") {
        return new Response(events, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    try {
      const lifecycles: Array<Record<string, unknown>> = [];
      await watchScoutMessages({
        conversationId: "chn-rotated",
        onMessage: () => undefined,
        onLifecycle: (record) => lifecycles.push({ ...record }),
      });
      expect(lifecycles).toEqual([
        expect.objectContaining({
          conversationId: "chn-rotated",
          invocationId: "inv-rotated",
          flightId: "flt-rotated",
          state: "working",
        }),
      ]);
    } finally {
      closeDb();
    }
  });
});


describe("Chat cancellation broker contract", () => {
  test("only an acknowledged terminal result changes the client state", async () => {
    let response: unknown = { error: { code: -32004 } };
    globalThis.fetch = (async (_input, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ method: "CancelTask", params: { id: "flight-chat" } });
      return Response.json(response);
    }) as typeof fetch;
    expect(await cancelScoutChatFlight("flight-chat", "https://broker.test")).toMatchObject({ ok: false, status: 409 });
    response = { result: { status: { state: "TASK_STATE_WORKING" } } };
    expect(await cancelScoutChatFlight("flight-chat", "https://broker.test")).toMatchObject({ ok: false, status: 502 });
    response = { result: { status: { state: "TASK_STATE_CANCELED" } } };
    expect(await cancelScoutChatFlight("flight-chat", "https://broker.test")).toEqual({ ok: true, state: "cancelled" });
  });
});

test("retained question history queries both terminal states with broker scope and cursor", async () => {
  const urls: URL[] = [];
  globalThis.fetch = (async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url); urls.push(url);
    return jsonResponse([{ id: url.searchParams.get("state") }]);
  }) as typeof fetch;
  const result = await readScoutChatQuestionHistory("https://history.test", "room/a", { createdAt: 123, id: "q+2" });
  expect(result.map(row => row.id).sort()).toEqual(["closed", "declined"]);
  for (const url of urls) {
    expect(url.pathname).toBe("/v1/collaboration/records");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ conversationId: "room/a", kind: "question", includeThreads: "true", orderByCreatedAt: "true", afterCreatedAt: "123", afterId: "q+2", limit: "51" });
  }
});

describe("broker-owned live session replies", () => {
  function brokerWithCapability(supported = true, replacedByLegacyBeforePost = false) {
    const home = useIsolatedOpenScoutHome();
    let capabilities = supported ? ["session-input-receipts/1"] : [];
    const posts: ScoutDeliverRequest[] = [];
    let executions = 0;
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/health") return jsonResponse({ ok: true });
      if (path === "/v1/node") return jsonResponse({ id: "node-1", capabilities });
      if (path === "/v1/snapshot") return jsonResponse({ actors: { operator: { id: "operator", kind: "person", displayName: "Operator" } }, agents: {}, endpoints: {}, conversations: {}, messages: {}, flights: {} });
      if (path !== "/v1/deliver") throw new Error(`unexpected mutation: ${path}`);
      const command = await request.json() as ScoutDeliverRequest;
      posts.push(command);
      // The older broker only validates body+intent, passing unknown fields
      // through. Its enum must reject the command even after a fresh probe.
      if (replacedByLegacyBeforePost && !z.object({ body: z.string().min(1), intent: z.enum(["tell", "consult"]) }).passthrough().safeParse(command).success) {
        return jsonResponse({ error: "invalid intent" }, 400);
      }
      executions++;
      return jsonResponse({ kind: "delivery", accepted: true, routeKind: "dm", conversation: { id: "conversation" }, message: { id: "message" },
        targetSessionId: "native-session", receipt: { inputSubmitted: { kind: "in_place", state: "submitted", sessionId: "native-session", harness: "claude", via: "tmux", location: "%3" } } });
    });
    const input: Parameters<typeof askScoutQuestion>[0] = { senderId: "operator", target: { kind: "session_id", sessionId: "native-session", harness: "claude" },
      body: "preserve these words", currentDirectory: home, clientMessageId: "retained-reply", sessionDelivery: "in_place_or_resume" };
    return { posts, input, executions: () => executions, downgrade: () => { capabilities = []; } };
  }

  test("a retained mobile reply can release its key only for a matching recorded refusal", async () => {
    const broker = brokerWithCapability();
    const original = globalThis.fetch;
    const rejection = { kind: "rejected", accepted: false, reason: "invalid_target",
      rejection: { id: "dispatch-1", kind: "unknown", askedLabel: "native-session", sessionWakeReason: "sandbox_session_input_denied" } };
    let requestId: string | undefined;
    let matches = false;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/deliver") {
        requestId = (await request.json() as ScoutDeliverRequest).requestId;
        return jsonResponse(rejection, 422);
      }
      if (url.pathname === `/v1/request-receipts/${requestId}`) {
        return jsonResponse({ receipt: { state: "done", requestId, requesterId: url.searchParams.get("requesterId"),
          operation: url.searchParams.get("operation"), result: matches ? rejection
            : { ...rejection, rejection: { ...rejection.rejection, id: "other" } } } });
      }
      return original(input, init);
    }) as typeof fetch;
    const send = () => askMobileHarnessSession({ sessionId: "native-session", harness: "codex",
      body: broker.input.body, clientMessageId: broker.input.clientMessageId }, { senderId: "operator", ask: askScoutQuestion });
    const unproven = await send();
    expect(unproven).toMatchObject({ ok: false, code: "sandbox_session_input_denied" });
    expect(unproven).not.toHaveProperty("requestProvenUnaccepted");
    matches = true;
    expect(await send()).toMatchObject({ ok: false, code: "sandbox_session_input_denied", requestProvenUnaccepted: true });
  });

  test("requires broker support before submitting and does not trust stale cached capabilities", async () => {
    const unsupported = brokerWithCapability(false);
    await expect(askScoutQuestion(unsupported.input)).rejects.toThrow("session_input_unsupported");
    expect(unsupported.posts).toHaveLength(0);
    const broker = brokerWithCapability();
    await loadScoutBrokerContext();
    broker.downgrade();
    await expect(askScoutQuestion(broker.input)).rejects.toThrow("session_input_unsupported");
    expect(broker.posts).toHaveLength(0);
  });

  test("passes exact body bytes and stable identity through canonical deliver, exposing submission without a flight", async () => {
    const broker = brokerWithCapability();
    const first = await askScoutQuestion(broker.input);
    Date.now = () => 9_999_999_999_999;
    const second = await askScoutQuestion(broker.input);
    expect(broker.posts).toHaveLength(2);
    expect(broker.posts[0]).toEqual(broker.posts[1]);
    expect(broker.posts[0]).toMatchObject({ intent: "session_input", sessionDelivery: "in_place_or_resume", body: "preserve these words", requestId: expect.stringContaining("deliver-client-"), execution: { session: "existing" } });
    expect(broker.posts[0]!.createdAt).toBeUndefined();
    expect(first).toEqual(second);
    expect(first.inputSubmitted).toMatchObject({ state: "submitted", sessionId: "native-session" });
    expect(first.flight).toBeUndefined();
  });

  test("an older broker replacing the advertised one rejects the wire intent before execution", async () => {
    const broker = brokerWithCapability(true, true);
    await expect(askScoutQuestion(broker.input)).rejects.toThrow("invalid intent");
    expect(broker.posts).toHaveLength(1);
    expect(broker.executions()).toBe(0);
  });

  test("missing client identity cannot fall back to a random request", async () => {
    const broker = brokerWithCapability();
    await expect(askScoutQuestion({ ...broker.input, clientMessageId: undefined })).rejects.toThrow("request_id_required");
    expect(broker.posts).toHaveLength(0);
  });

  test("session replies across claude, codex and antigravity bypass full Spine collection scans", async () => {
    const home = useIsolatedOpenScoutHome();
    const seenPaths: string[] = [];
    const posts: ScoutDeliverRequest[] = [];
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      seenPaths.push(url.pathname);
      if (url.pathname === "/v1/head") return jsonResponse({ nodeId: "node-1", seq: 1, storeEpoch: "test:1" });
      if (url.pathname === "/v1/actor/operator") {
        return jsonResponse({ record: { id: "operator", kind: "person", displayName: "Operator" } });
      }
      if (url.pathname === "/v1/node") {
        return jsonResponse({ id: "node-1", capabilities: ["session-input-receipts/1"] });
      }
      if (url.pathname === "/v1/deliver") {
        const command = await request.json() as ScoutDeliverRequest;
        posts.push(command);
        const target = command.target;
        const harness = target?.kind === "session_id" ? target.harness : "claude";
        const sessionId = target?.kind === "session_id" ? target.sessionId : "native-session";
        return jsonResponse({
          kind: "delivery",
          accepted: true,
          routeKind: "dm",
          conversation: { id: `dm-${harness}` },
          message: { id: `msg-${harness}` },
          targetSessionId: sessionId,
          flight: { id: `flt-${harness}`, invocationId: `inv-${harness}`, state: "queued" },
        });
      }
      throw new Error(`unexpected full-spine scan during session reply: ${url.pathname}`);
    }) as typeof fetch;

    for (const harness of ["claude", "codex", "antigravity"] as const) {
      const result = await askScoutQuestion({
        senderId: "operator",
        target: { kind: "session_id", sessionId: `sess-${harness}`, harness, forkIfLive: harness === "codex" },
        body: `steer ${harness}`,
        currentDirectory: home,
        clientMessageId: `key-${harness}`,
        sessionDelivery: "in_place_or_resume",
        source: "scout-mobile",
      });
      expect(result).toMatchObject({
        usedBroker: true,
        conversationId: `dm-${harness}`,
        targetSessionId: `sess-${harness}`,
      });
    }
    expect(posts).toHaveLength(3);
    expect(seenPaths).not.toContain("/v1/actor");
    expect(seenPaths).not.toContain("/v1/message");
    expect(seenPaths).not.toContain("/v1/invocation");
    expect(seenPaths).not.toContain("/v1/flight");
    expect(seenPaths).not.toContain("/v1/conversation");
    expect(seenPaths).not.toContain("/v1/member");
  });

  test("watchScoutMessages with allConversations connects without full Spine scans and resolves invocations by point-get", async () => {
    useIsolatedOpenScoutHome();
    const seenPaths: string[] = [];
    const lifecycles: Array<Record<string, unknown>> = [];
    const controller = new AbortController();
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      seenPaths.push(url.pathname);
      if (url.pathname === "/v1/head") return jsonResponse({ nodeId: "node-1", seq: 1, storeEpoch: "test:1" });
      if (url.pathname === "/v1/invocation/inv-1") {
        return jsonResponse({ record: { id: "inv-1", conversationId: "chn-1", messageId: "msg-1", targetAgentId: "agent-1" } });
      }
      if (url.pathname === "/v1/message/msg-1") {
        return jsonResponse({ record: { id: "msg-1", conversationId: "chn-1", metadata: { clientMessageId: "client-1" } } });
      }
      if (url.pathname === "/v1/events/stream") {
        const payload = `event: flight.updated\ndata: ${JSON.stringify({
          kind: "flight.updated",
          payload: { flight: { id: "flt-1", invocationId: "inv-1", targetAgentId: "agent-1", state: "running" } },
        })}\n\n`;
        return new Response(new ReadableStream({
          start(streamController) {
            // Churn both indexes past their caps. The final event for the
            // oldest invocation must resolve through the durable point reads.
            const encoder = new TextEncoder();
            for (let i = 1; i <= 3000; i++) {
              const message = { id: "msg-" + i, conversationId: "chn-1", metadata: { clientMessageId: "x".repeat(300) } };
              const invocation = { id: "inv-" + i, messageId: message.id, conversationId: "chn-1" };
              streamController.enqueue(encoder.encode(
                'data: ' + JSON.stringify({ kind: "message.posted", payload: { message } }) + "\n\n" +
                'data: ' + JSON.stringify({ kind: "invocation.requested", payload: { invocation } }) + "\n\n",
              ));
            }
            streamController.enqueue(encoder.encode(payload));
            streamController.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      throw new Error(`unexpected full-spine scan during watchScoutMessages: ${url.pathname}`);
    }) as typeof fetch;

    await watchScoutMessages({
      allConversations: true,
      signal: controller.signal,
      onMessage: () => {},
      onLifecycle: (event) => lifecycles.push(event as unknown as Record<string, unknown>),
    });
    expect(lifecycles).toHaveLength(3001);
    expect(seenPaths).toContain("/v1/invocation/inv-1");
    expect(seenPaths).toContain("/v1/message/msg-1");
    expect(lifecycles.slice(-1)).toEqual([{
      conversationId: "chn-1",
      messageId: "msg-1",
      clientMessageId: "client-1",
      invocationId: "inv-1",
      flightId: "flt-1",
      targetAgentId: "agent-1",
      state: "working",
      summary: null,
      error: null,
    }]);
    expect(seenPaths).not.toContain("/v1/actor");
    expect(seenPaths).not.toContain("/v1/message");
    expect(seenPaths).not.toContain("/v1/invocation");
    expect(seenPaths).not.toContain("/v1/flight");
  });

  test("the last broker scope expires without another read", async () => {
    useIsolatedOpenScoutHome();
    clearDisposableCaches();
    globalThis.fetch = (async input => respondSpineSnapshot(new URL(new Request(input).url), {}, { id: "node-1" })) as typeof fetch;
    const schedule = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    try {
      globalThis.setTimeout = ((fn: () => void, ms: number, ...args: unknown[]) => {
        if (ms === 90_000) expire = fn;
        return schedule(fn, ms, ...args);
      }) as typeof setTimeout;
      let now = originalDateNow();
      Date.now = () => now;
      await loadScoutBrokerContext();
      expect(brokerContextCacheEntries()).toBe(1);
      now += 90_001;
      expire!();
      expect(brokerContextCacheEntries()).toBe(0);
      await loadScoutBrokerContext();
      expect(brokerContextCacheEntries()).toBe(1);
      clearDisposableCaches();
      expect(brokerContextCacheEntries()).toBe(0);
    } finally {
      globalThis.setTimeout = schedule;
      clearDisposableCaches();
    }
  });

  test("the day cutoff stops only time-ordered collections and keeps recent messages in later conversations", async () => {
    useIsolatedOpenScoutHome();
    const now = Date.now();
    const stale = now - 48 * 60 * 60 * 1_000;
    const requestedCursors: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(new Request(input, init).url);
      if (url.pathname === "/v1/message" || url.pathname === "/v1/invocation" || url.pathname === "/v1/flight") {
        const cursor = url.searchParams.get("before") ?? "first";
        requestedCursors.push(`${url.pathname}:${cursor}`);
        if (cursor === "first") {
          return jsonResponse({
            items: [
              { id: "recent-1", createdAt: now - 1_000, updatedAt: now - 1_000 },
              { id: "old-1", createdAt: stale, updatedAt: stale },
            ],
            hasMore: true,
            nextCursor: "older-page",
          });
        }
        if (url.pathname === "/v1/message" && cursor === "older-page") {
          return jsonResponse({ items: [{ id: "later-chat", createdAt: now }], hasMore: false });
        }
        throw new Error(`should have stopped before ${url.pathname}:${cursor}`);
      }
      return respondSpineSnapshot(url, {}) ?? jsonResponse({}, 404);
    }) as typeof fetch;

    const context = await loadScoutBrokerContext(undefined, { force: true });
    expect(context?.snapshot.invocations["recent-1"]?.id).toBe("recent-1");
    expect(context?.snapshot.flights["recent-1"]?.id).toBe("recent-1");
    expect(Object.keys(context!.snapshot.messages)).toEqual(["recent-1", "later-chat"]);
    expect(requestedCursors).toEqual(["/v1/message:first", "/v1/invocation:first", "/v1/flight:first", "/v1/message:older-page"]);
  });
});

describe("web delivery request receipts", () => {
  function receiptBroker(captureOnly = false) {
    const home = useIsolatedOpenScoutHome();
    // Exercise the real durable receipt ledger against the payload emitted by
    // the web service. Only HTTP and the downstream execution are simulated.
    const directory = join(home, "receipts");
    let ledger = new BrokerRequestReceipts(directory);
    let executions = 0;
    let loseNextResponse = false;
    const commands: ScoutDeliverRequest[] = [];
    globalThis.fetch = withSpineFixtureFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/health") return jsonResponse({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      if (path === "/v1/node") return jsonResponse({ id: "node-1" });
      if (path === "/v1/snapshot") return jsonResponse({
        actors: { operator: { id: "operator", kind: "person", displayName: "Operator" } },
        agents: { kepler: { id: "kepler", kind: "agent", handle: "kepler", displayName: "Kepler", authorityNodeId: "node-1", state: "idle" } },
        endpoints: {}, conversations: {}, messages: {}, flights: {},
      });
      if (path !== "/v1/deliver") throw new Error(`unexpected receipt test request: ${path}`);
      const command = await request.json() as ScoutDeliverRequest;
      commands.push(command);
      const execute = async () => {
        executions++;
        return {
          kind: "delivery", accepted: true, routeKind: "dm", targetAgentId: "kepler",
          conversation: { id: "conversation", kind: "direct", participantIds: [command.requesterId, "kepler"] },
          message: { id: `message-${executions}`, body: command.body },
          flight: { id: `flight-${executions}`, invocationId: `invocation-${executions}`, state: "queued" },
        };
      };
      let result: unknown;
      try {
        result = command.requestId && !captureOnly
          ? await ledger.run(command.requesterId!, command.requestId, "deliver", command, execute)
          : await execute();
      } catch (error) {
        return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
      if (loseNextResponse) {
        loseNextResponse = false;
        throw new Error("response lost after durable acceptance");
      }
      return jsonResponse(result, 202);
    });
    return {
      home, directory, commands,
      executions: () => executions,
      restart: () => { ledger = new BrokerRequestReceipts(directory); },
      loseResponse: () => { loseNextResponse = true; },
    };
  }

  test("delivery commands match the pre-extraction golden fixtures", async () => {
    const broker = receiptBroker(true);
    const attachments = [
      { mediaType: "  ", url: "invalid" },
      { mediaType: " image/png ", fileName: " evidence.png ", blobKey: " blob-original " },
      { id: " uploaded-explicit ", mediaType: " text/plain ", url: " https://example.com/evidence " },
    ];
    const shared = { body: "  Inspect this  ", attachments, clientMessageId: " golden-key ", currentDirectory: broker.home };
    await sendScoutDirectMessage({ ...shared, agentId: "kepler" });
    await askScoutQuestion({ ...shared, senderId: "operator", targetAgentId: "kepler" });
    await sendScoutMessage({ ...shared, senderId: "operator", explicitTargetAgentIds: ["kepler"] });
    await sendScoutMessage({ ...shared, senderId: "operator", body: "@kepler Inspect this" });
    // Capture values without accepting these different commands under one key.
    // The separate receipt tests exercise conflicts with the real ledger.
    const commands = broker.commands;
    const fetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname === "/v1/node") return jsonResponse({ id: "node-1", capabilities: ["session-input-receipts/1"] });
      return fetch(input, init);
    }) as typeof globalThis.fetch;
    await askScoutQuestion({ senderId: "operator", target: { kind: "session_id", sessionId: "native-session", harness: "codex", forkIfLive: true },
      body: "  keep going  ", clientMessageId: " session-key ", sessionDelivery: "in_place_or_resume", source: "scout-mobile", currentDirectory: broker.home });
    expect(commands).toEqual(await Bun.file(new URL("../../../../runtime/src/test-helpers/delivery-golden.json", import.meta.url)).json());
  });

  const attachment = { mediaType: "image/png", fileName: "evidence.png", blobKey: "blob-original" };
  const routes = {
    direct: (home: string, key?: string) => sendScoutDirectMessage({ agentId: "kepler", body: "Inspect this", attachments: [attachment], clientMessageId: key, currentDirectory: home }),
    ask: (home: string, key?: string) => askScoutQuestion({ senderId: "operator", targetAgentId: "kepler", body: "Inspect this", attachments: [attachment], clientMessageId: key, currentDirectory: home }),
    explicitMessage: (home: string, key?: string) => sendScoutMessage({ senderId: "operator", explicitTargetAgentIds: ["kepler"], body: "Inspect this", attachments: [attachment], clientMessageId: key, currentDirectory: home }),
    selectedMessage: (home: string, key?: string) => sendScoutMessage({ senderId: "operator", body: "@kepler Inspect this", attachments: [attachment], clientMessageId: key, currentDirectory: home }),
  };

  for (const [name, send] of Object.entries(routes)) {
    test(`${name} shares one receipt across concurrent retries, restart, and clock changes`, async () => {
      const broker = receiptBroker();
      let now = 100_000;
      Date.now = () => now;
      const first = await Promise.all([send(broker.home, "retained-client-key"), send(broker.home, "retained-client-key")]);
      expect(broker.executions()).toBe(1);
      expect(first[0]).toEqual(first[1]);
      broker.restart();
      now += 60_000;
      expect(await send(broker.home, "retained-client-key")).toEqual(first[0]);
      expect(broker.executions()).toBe(1);
      expect(broker.commands).toHaveLength(3);
      expect(broker.commands[0]?.requestId).toMatch(/^deliver-client-/);
      expect(broker.commands.every(command => command.createdAt === undefined)).toBe(true);
      expect(broker.commands[0]?.attachments?.[0]?.id).toMatch(/^att-client-/);
      expect(broker.commands[1]).toEqual(broker.commands[0]);
      expect(broker.commands[2]).toEqual(broker.commands[0]);
    });

    test(`${name} does not reserve a receipt for an unkeyed send`, async () => {
      const broker = receiptBroker();
      await send(broker.home);
      await send(broker.home);
      expect(broker.executions()).toBe(2);
      expect(broker.commands.every(command => command.requestId === undefined && typeof command.createdAt === "number")).toBe(true);
      expect(existsSync(broker.directory)).toBe(false);
    });
  }

  test("a lost response replays the accepted result after restart without another execution", async () => {
    const broker = receiptBroker();
    broker.loseResponse();
    await expect(routes.direct(broker.home, "lost-response")).rejects.toThrow("response lost");
    expect(broker.executions()).toBe(1);
    broker.restart();
    expect(await routes.direct(broker.home, "lost-response")).toMatchObject({ messageId: "message-1", flight: { id: "flight-1" } });
    expect(broker.executions()).toBe(1);
  });

  test("same-key body, target, attachment, and execution changes remain conflicts", async () => {
    const broker = receiptBroker();
    const input = { agentId: "kepler", body: "Inspect this", attachments: [attachment], clientMessageId: "semantic-key" };
    await sendScoutDirectMessage(input);
    for (const change of [
      { body: "Do something else" },
      { agentId: "another-agent" },
      { attachments: [{ ...attachment, blobKey: "different-content" }] },
      { executionModel: "different-model" },
    ]) {
      await expect(sendScoutDirectMessage({ ...input, ...change })).rejects.toThrow("different content");
    }
    expect(broker.executions()).toBe(1);
  });

  test("retained caller timestamps and explicit attachment IDs survive keyed asks", async () => {
    const broker = receiptBroker();
    const input = { senderId: "operator", targetAgentId: "kepler", body: "Inspect this", clientMessageId: "retained-fields", createdAtMs: 12_345,
      attachments: [{ ...attachment, id: "uploaded-attachment" }], currentDirectory: broker.home };
    await askScoutQuestion(input);
    broker.restart();
    await askScoutQuestion(input);
    expect(broker.commands[0]).toMatchObject({ createdAt: 12_345, attachments: [{ id: "uploaded-attachment" }] });
    expect(broker.executions()).toBe(1);
    await expect(askScoutQuestion({ ...input, createdAtMs: 12_346 })).rejects.toThrow("different content");
    expect(broker.executions()).toBe(1);
  });
});
