import { describe, expect, test } from "bun:test";
import {
  EventBus,
  Registry,
  RoutingPipeline,
  ScoutStore,
  startServer,
  type AdapterHandle,
  type AdapterOpenInput,
  type AdapterProbeResult,
  type AdapterSendInput,
  type AdapterSendResult,
  type DeliveryAdapter,
  type HarnessIdentity,
  type HarnessProvider,
  type Session,
  type TurnEventSink,
} from "@openscout/core";
import {
  createMeshHttpHandler,
  generateMeshIdentity,
  MeshForwarder,
  meshPlugin,
  NonceReplayGuard,
  signMeshRequest,
  startMeshServer,
  verifyMeshRequest,
} from "./index.js";

function makeEchoHarness(harness: string): { provider: HarnessProvider; adapter: DeliveryAdapter; receivedSenders: string[] } {
  const receivedSenders: string[] = [];
  const provider: HarnessProvider = {
    harness,
    async identify(session: Session): Promise<HarnessIdentity | null> {
      if (session.harness && session.harness !== harness) return null;
      return {
        harness,
        confidence: "explicit",
        nativeId: session.nativeId,
        nativeHome: null,
        resumable: Boolean(session.nativeId),
        livePids: [],
        externalLivePids: [],
      };
    },
  };
  const adapter: DeliveryAdapter = {
    id: `${harness}-proto`,
    harness,
    surfaceTier: "protocol",
    priority: 10,
    capabilities: {
      canResume: true,
      canSpawn: true,
      canFork: false,
      canSteer: false,
      canQueue: false,
      canDraft: false,
      canAnswer: false,
      canInterrupt: false,
      canClose: false,
    },
    async probe(): Promise<AdapterProbeResult> {
      return { state: "cold" };
    },
    async open(input: AdapterOpenInput): Promise<AdapterHandle> {
      return {
        adapterId: `${harness}-proto`,
        harness,
        surfaceTier: "protocol",
        sessionId: input.session.id,
        nativeId: input.identity.nativeId ?? `nat_${input.session.id}`,
        location: "remote-proto",
        activity: "idle",
      };
    },
    async send(handle: AdapterHandle, input: AdapterSendInput, sink: TurnEventSink): Promise<AdapterSendResult> {
      receivedSenders.push(input.senderId);
      await input.beforeWrite();
      queueMicrotask(() => {
        sink({ type: "ended", status: "completed", output: `beta-reply:${input.body}`, nativeId: handle.nativeId });
      });
      return { accepted: true, nativeId: handle.nativeId };
    },
  };
  return { provider, adapter, receivedSenders };
}

describe("@openscout/mesh Ed25519 signing, replay protection, and async cross-host routing", () => {
  test("Ed25519 verification binds destinationNodeId, query string, and enforces pre-boot replay floor", () => {
    const idA = generateMeshIdentity("alpha");
    const guard = new NonceReplayGuard(Date.now());
    const headers = new Headers(
      signMeshRequest({
        identity: idA,
        destinationNodeId: "beta",
        method: "POST",
        path: "/v2/mesh/dispatch",
        query: "?v=2",
        body: "{\"ok\":true}",
      }),
    );

    const lookup = (nodeId: string, keyId: string) =>
      nodeId === "alpha" && keyId === idA.keyId ? { publicKey: idA.publicKey, trusted: true } : null;

    // Wrong destination rejected (blocks reflection attacks).
    const wrongDest = verifyMeshRequest({
      headers,
      expectedDestinationNodeId: "gamma",
      method: "POST",
      path: "/v2/mesh/dispatch",
      query: "?v=2",
      body: "{\"ok\":true}",
      lookupPeerKey: lookup,
      replayGuard: guard,
    });
    expect(wrongDest.ok).toBe(false);
    expect(wrongDest.reason).toBe("mesh_destination_mismatch");

    // Valid request passes once, replay is blocked.
    const valid = verifyMeshRequest({
      headers,
      expectedDestinationNodeId: "beta",
      method: "POST",
      path: "/v2/mesh/dispatch",
      query: "?v=2",
      body: "{\"ok\":true}",
      lookupPeerKey: lookup,
      replayGuard: guard,
    });
    expect(valid.ok).toBe(true);

    const replay = verifyMeshRequest({
      headers,
      expectedDestinationNodeId: "beta",
      method: "POST",
      path: "/v2/mesh/dispatch",
      query: "?v=2",
      body: "{\"ok\":true}",
      lookupPeerKey: lookup,
      replayGuard: guard,
    });
    expect(replay.ok).toBe(false);
    expect(replay.reason).toBe("mesh_nonce_replayed");

    // Pre-boot timestamp rejected across restart.
    const preBootGuard = new NonceReplayGuard(Date.now() + 60_000);
    const oldHeaders = new Headers(
      signMeshRequest({
        identity: idA,
        destinationNodeId: "beta",
        method: "POST",
        path: "/v2/mesh/dispatch",
        query: "",
        body: "{}",
        timestamp: Date.now(),
      }),
    );
    const preBoot = verifyMeshRequest({
      headers: oldHeaders,
      expectedDestinationNodeId: "beta",
      method: "POST",
      path: "/v2/mesh/dispatch",
      query: "",
      body: "{}",
      lookupPeerKey: lookup,
      replayGuard: preBootGuard,
      now: Date.now() + 60_000,
    });
    expect(preBoot.ok).toBe(false);
    expect(preBoot.reason).toBe("mesh_pre_boot_replay");
  });

  test("alpha -> beta async dispatch works via MeshSessionResolver (no StoreSessionResolver shadow!), qualifies senderId, and exposes no secrets on /v2/peers", async () => {
    const idAlpha = generateMeshIdentity("alpha");
    const idBeta = generateMeshIdentity("beta");

    // Node Beta
    const storeBeta = new ScoutStore();
    const regBeta = new Registry();
    const betaHarness = makeEchoHarness("codex");
    regBeta.registerProvider(betaHarness.provider);
    regBeta.registerAdapter(betaHarness.adapter);
    const pipeBeta = new RoutingPipeline({ store: storeBeta, registry: regBeta, localNodeId: "beta" });
    const betaSess = storeBeta.upsertSession({
      id: "sess_beta_1",
      authorityNode: "beta",
      harness: "codex",
      nativeId: "thr_beta_1",
      projectDir: "/tmp/beta",
    });

    // Separate mesh listener on Beta!
    const betaMeshServer = startMeshServer({ pipeline: pipeBeta, identity: idBeta, port: 0 });
    storeBeta.upsertPeer({
      nodeId: "alpha",
      label: "alpha",
      baseUrl: "http://127.0.0.1:1",
      keyId: idAlpha.keyId,
      publicKey: idAlpha.publicKey,
      trustState: "trusted",
    });

    // Node Alpha
    const storeAlpha = new ScoutStore();
    const regAlpha = new Registry();
    regAlpha.use(meshPlugin(storeAlpha));
    const forwarderAlpha = new MeshForwarder({ identity: idAlpha });
    const pipeAlpha = new RoutingPipeline({
      store: storeAlpha,
      registry: regAlpha,
      events: new EventBus(),
      localNodeId: "alpha",
      forwarder: forwarderAlpha,
    });
    storeAlpha.upsertPeer({
      nodeId: "beta",
      label: "beta",
      baseUrl: betaMeshServer.url,
      keyId: idBeta.keyId,
      publicKey: idBeta.publicKey,
      trustState: "trusted",
    });
    const alphaControlServer = await startServer({ pipeline: pipeAlpha, port: 0 });

    try {
      // 1. Dispatch to `sess_beta_1@beta` reaches Beta cleanly via MeshSessionResolver,
      // AND alpha can await completion directly via `pipeAlpha.waitForFlight(res.flight.id)`!
      const res = await pipeAlpha.dispatch({
        target: { kind: "session", id: `${betaSess.id}@beta` },
        body: "ping from alpha",
        senderId: "art",
        requestId: "mesh-req-1",
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        const done = await pipeAlpha.waitForFlight(res.flight.id, 2_000);
        expect(done?.state).toBe("completed");
        expect(done?.output).toBe("beta-reply:ping from alpha");
      }
      // SenderId on Beta MUST be qualified with verified peer nodeId!
      expect(betaHarness.receivedSenders[0]).toBe("mesh:alpha:art");

      // 2. Remote inspect works cleanly without mutating alpha's SQLite store.
      const beforeAlphaSessions = storeAlpha.getCounts().sessions;
      const insp = await pipeAlpha.inspect({ kind: "session", id: `${betaSess.id}@beta` });
      expect(insp.ok).toBe(true);
      expect(storeAlpha.getCounts().sessions).toBe(beforeAlphaSessions);

      // 3. GET /v2/peers never returns secrets / private keys.
      const peersRes = await fetch(`${alphaControlServer.url}/v2/peers`);
      const peersJson = (await peersRes.json()) as { peers: Array<Record<string, unknown>> };
      expect(peersJson.peers.length).toBe(1);
      expect("publicKey" in peersJson.peers[0]!).toBe(false);
      expect("privateKey" in peersJson.peers[0]!).toBe(false);

      // 4. Hop-loop guard rejects packets with local node already in x-scout-mesh-visited.
      const loopHandler = createMeshHttpHandler({ pipeline: pipeBeta, identity: idBeta });
      const loopRes = await loopHandler({
        req: new Request("http://127.0.0.1/v2/mesh/dispatch", {
          method: "POST",
          headers: { "x-scout-mesh-hop": "1", "x-scout-mesh-visited": "alpha,beta" },
          body: "{}",
        }),
        url: new URL("http://127.0.0.1/v2/mesh/dispatch"),
        method: "POST",
        pathname: "/v2/mesh/dispatch",
      });
      expect(loopRes?.status).toBe(403);
    } finally {
      await alphaControlServer.stop();
      await betaMeshServer.stop();
      storeAlpha.close();
      storeBeta.close();
    }
  });
});
