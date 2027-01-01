#!/usr/bin/env bun
/**
 * Times `scout hosts` against a simulated mesh, end to end.
 *
 * Two peers and one local runtime run as separate processes on this machine.
 * They use real node identities, post-quantum TLS, signed cards and the real
 * ingress gate. A proxy before each peer adds a network round trip. The real
 * `scout hosts` binary then runs as a new process each time. No installed
 * runtime, identity or peer is read.
 *
 *   bun scripts/mesh-hosts-benchmark.ts [--runs 15] [--rtt 10] [--idle 0]
 *     [--checkout <dir>] [--peers <dir>] [--local <dir>]
 *
 * `--checkout` measures another built checkout (its `packages/runtime/src` and
 * `packages/cli/bin/scout.mjs`), for a before and after comparison. `--peers`
 * and `--local` take only the peers or the local runtime from another
 * checkout, for a mesh of mixed versions. `--idle` waits that many seconds
 * before each run; from 6 on, no run finds a connection left open by the last.
 */
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createTcpServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const option = (name: string, fallback: string) => {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1]! : fallback;
};
const role = process.env.MESH_BENCH_ROLE;
const measured = resolve(option("checkout", join(import.meta.dir, "..")));
const checkout = role === "peer" ? resolve(option("peers", measured)) : role === "local" ? resolve(option("local", measured)) : measured;
const runtime = <T = any>(file: string): Promise<T> => import(join(checkout, "packages/runtime/src", file));
const optional = (file: string) => runtime(file).catch(() => null);

/** A registry the size of a busy machine. */
function registry(nodeId: string) {
  const agents: Record<string, unknown> = {}, endpoints: Record<string, unknown> = {}, flights: Record<string, unknown> = {};
  for (let i = 0; i < 560; i += 1) {
    agents[`agent-${i}`] = { id: `agent-${i}`, kind: "agent", displayName: `Agent ${i}`, homeNodeId: nodeId, authorityNodeId: nodeId, metadata: { projectRoot: `/bench/project-${i % 90}` } };
  }
  for (let i = 0; i < 3_800; i += 1) {
    endpoints[`endpoint-${i}`] = { id: `endpoint-${i}`, agentId: `agent-${i % 560}`, nodeId, harness: "codex", transport: "codex_app_server", state: i % 400 ? "offline" : "idle", projectRoot: `/bench/project-${i % 90}`, metadata: { lastSeenAt: Date.now() - i } };
  }
  for (let i = 0; i < 12_000; i += 1) {
    flights[`flight-${i}`] = { id: `flight-${i}`, targetAgentId: `agent-${i % 560}`, state: i % 6_000 ? "completed" : "running", summary: "Benchmark work", startedAt: Date.now() - i, metadata: {} };
  }
  return { agents, endpoints, flights, nodes: {}, actors: {}, invocations: {}, messages: {}, conversations: {}, bindings: {}, collaborationRecords: {} };
}

async function nodeState(nodeId: string) {
  const { readMeshNodeState } = await runtime("mesh-node-state.ts");
  const snapshot = registry(nodeId);
  const deps = { snapshot: () => snapshot, nodeId, meshId: "bench", actorDisplayName: (_: unknown, id: string) => id };
  return () => readMeshNodeState(deps);
}

async function cardFor(identity: unknown, fields: unknown): Promise<() => unknown> {
  const cached = await optional("signed-node-card-cache.ts");
  if (cached) { const card = cached.createSignedNodeCardCache(() => identity); return () => card(fields); }
  const { buildSignedNodeCard } = await runtime("node-identity.ts");
  return () => buildSignedNodeCard(identity, fields);
}

const send = (response: any, status: number, body: unknown) => {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
};
const listening = (server: any, ...at: unknown[]) => new Promise<void>((done) => server.listen(...at, done));
const counts = { cards: 0, signedReads: 0, connections: 0 };
const report = (value: unknown) => process.send!(value);
process.on("message", (message) => { if (message === "counts") { report({ counts: { ...counts } }); for (const key of Object.keys(counts)) counts[key as keyof typeof counts] = 0; } });

import rootPackageJson from "../package.json";
const BENCH_VERSION = rootPackageJson.version;

async function runPeer(input: { nodeId: string; directory: string; caller: { publicKey: string; pqPublicKey: string; keyId: string } }) {
  const { loadOrCreateNodeIdentity, nodeKeyId, nodeFingerprint } = await runtime("node-identity.ts");
  const { loadOrCreateTlsIdentity } = await runtime("node-tls-identity.ts");
  const { createMeshIngressGate } = await runtime("mesh-ingress-gate.ts");
  const { PeerNonceCache } = await runtime("mesh-peer-auth.ts");
  const { meshTlsEcdhCurve, meshTlsMinVersion } = await runtime("post-quantum-policy.ts");
  const identity = loadOrCreateNodeIdentity(input.directory);
  const tls = await loadOrCreateTlsIdentity(input.directory, { algorithm: "ec-p256" });
  const statesTier = Boolean(await optional("mesh-peer-read.ts"));
  const capabilities = ["broker", "mesh", ...(statesTier ? ["node-state-caller-tier/1"] : [])];
  const card = await cardFor(identity, { nodeId: input.nodeId, label: input.nodeId, version: BENCH_VERSION, capabilities, endpoints: [], tls: { spkiFingerprint: tls.spkiFingerprint } });
  const state = await nodeState(input.nodeId);
  const gate = createMeshIngressGate({
    mode: "enforce", destinationKeyId: nodeKeyId(identity.publicKey), bootedAt: Date.now() - 1_000, nonceClaim: new PeerNonceCache(),
    lookupPeer: (keyId: string) => keyId === input.caller.keyId ? { ...input.caller, tier: "control" } : undefined,
  });
  const server = createHttpsServer({
    key: tls.keyPair.privateKey.export({ type: "pkcs8", format: "pem" }) as string, cert: tls.certificatePem,
    minVersion: meshTlsMinVersion(), ecdhCurve: meshTlsEcdhCurve(),
  }, (request, response) => {
    // The simulated peer is not on loopback for the gate: only signatures admit a caller.
    Object.defineProperty(request.socket, "remoteAddress", { value: "192.0.2.10", configurable: true });
    const path = new URL(request.url!, "https://peer").pathname;
    if (path === "/v1/node") counts.cards += 1; else counts.signedReads += 1;
    void gate.gateHttpRequest(request, response, async (admitted: any) => {
      if (path === "/v1/node") return send(response, 200, { id: input.nodeId, capabilities, card: card() });
      if (path === "/v1/mesh/observers") return send(response, 200, { nodeId: input.nodeId, observers: [] });
      const tier = admitted.transportContext?.peer?.tier;
      return send(response, 200, statesTier && tier ? { ...state(), callerTier: tier } : state());
    });
  });
  await listening(server, 0, "127.0.0.1");
  const target = (server.address() as { port: number }).port;
  const oneWay = Number(option("rtt", "10")) / 2;
  const proxy = createTcpServer((client) => {
    counts.connections += 1;
    const queue: Buffer[] = []; let upstream: ReturnType<typeof connect> | undefined;
    // One round trip for the TCP handshake, then half of one per direction.
    client.on("data", (chunk) => { if (upstream) setTimeout(() => upstream!.write(chunk), oneWay); else queue.push(chunk as Buffer); });
    setTimeout(() => {
      upstream = connect(target, "127.0.0.1");
      upstream.setNoDelay(true);
      upstream.on("data", (chunk) => setTimeout(() => client.write(chunk), oneWay));
      upstream.on("close", () => setTimeout(() => client.destroy(), oneWay));
      upstream.on("error", () => client.destroy());
      for (const chunk of queue) setTimeout(() => upstream!.write(chunk), oneWay);
    }, oneWay * 2);
    client.on("close", () => upstream?.destroy());
    client.on("error", () => {});
  });
  await listening(proxy, 0, "127.0.0.1");
  report({
    node: { id: input.nodeId, meshId: "bench", name: input.nodeId, capabilities, advertiseScope: "mesh", registeredAt: 1, lastSeenAt: Date.now(), brokerUrl: `https://127.0.0.1:${(proxy.address() as { port: number }).port}` },
    trusted: { keyId: nodeKeyId(identity.publicKey), publicKey: identity.publicKey, fingerprint: nodeFingerprint(identity.publicKey), nodeId: input.nodeId, label: input.nodeId, tier: "control", grantedVia: "sas", grantedAt: 1, tlsSpkiFingerprint: tls.spkiFingerprint },
  });
}

async function runLocal(input: { directory: string; socket: string; peers: Array<{ node: any; trusted: any }> }) {
  const { loadOrCreateNodeIdentity } = await runtime("node-identity.ts");
  const { createMeshPeerFetch, trustedMeshPeersForBrokerUrl } = await runtime("mesh-peer-client.ts");
  const identity = loadOrCreateNodeIdentity(input.directory);
  const local = { id: "bench-local", meshId: "bench", name: "bench-local", capabilities: ["broker", "mesh"], advertiseScope: "local", registeredAt: 1 };
  const nodes = Object.fromEntries([local, ...input.peers.map((peer) => peer.node)].map((node) => [node.id, node]));
  const trusted = input.peers.map((peer) => peer.trusted);
  const card = await cardFor(identity, { nodeId: local.id, label: local.name, version: BENCH_VERSION, capabilities: local.capabilities, endpoints: [] });
  const state = await nodeState(local.id);
  const relay = await optional("mesh-peer-read.ts");
  const peerFetch = createMeshPeerFetch({ loadIdentity: () => identity, log: () => {}, trustedPeers: (url: string) => trustedMeshPeersForBrokerUrl(url, Object.values(nodes), trusted) });
  const read = relay?.createMeshPeerRead({ nodes: () => Object.values(nodes), localNodeId: local.id, peerFetch });
  // The runtime's discovery does this each minute: cards and pins are warm, connections are not.
  if (read) for (const peer of input.peers) for (let i = 0; i < 20; i += 1) await (await peerFetch(peer.node.brokerUrl, "/v1/node")).text();
  const server = createHttpServer(async (request, response) => {
    const url = new URL(request.url!, "http://local");
    switch (url.pathname) {
      case "/v1/node": return send(response, 200, { ...local, card: card(), gateMode: "enforce" });
      case "/v1/mesh/nodes": return send(response, 200, nodes);
      case "/v1/trust/peers": return send(response, 200, { peers: trusted, held: [] });
      case "/v1/mesh/node-state": return send(response, 200, state());
      case "/v1/mesh/peer-read":
        if (read) return send(response, 200, await read({ url: url.searchParams.get("url"), path: url.searchParams.get("path") }));
    }
    return send(response, 404, { error: "not_found" });
  });
  await listening(server, input.socket);
  report({ ready: true });
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "scout-mesh-bench-"));
  const children: Array<ReturnType<typeof Bun.spawn>> = [];
  const waiting = new Map<unknown, (value: any) => void>();
  const start = (name: string, input: object) => new Promise<{ child: any; value: any }>((done) => {
    const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2)], {
      env: { PATH: process.env.PATH, HOME: root, MESH_BENCH_ROLE: name, OPENSCOUT_SUPPORT_DIRECTORY: join(root, "local") },
      stdout: "ignore", stderr: "inherit",
      ipc: (value, from) => { const next = waiting.get(from); waiting.delete(from); next?.(value); },
    });
    children.push(child);
    waiting.set(child, (value) => done({ child, value }));
    child.send(input);
  });
  // A child that fails to start must not leave the benchmark waiting.
  const deadline = setTimeout(() => { console.error("benchmark did not finish in 60 s"); for (const child of children) child.kill(); rmSync(root, { recursive: true, force: true }); process.exit(1); }, 60_000);
  const ask = (child: any) => new Promise<any>((done) => { waiting.set(child, done); child.send("counts"); });
  try {
    process.env.HOME = root;
    const { loadOrCreateNodeIdentity, nodeKeyId } = await runtime("node-identity.ts");
    const directory = join(root, "local");
    const identity = loadOrCreateNodeIdentity(directory);
    const caller = { publicKey: identity.publicKey, pqPublicKey: identity.pqSigning.publicKey, keyId: nodeKeyId(identity.publicKey) };
    const peers = await Promise.all(["bench-a", "bench-b"].map((nodeId) => start("peer", { nodeId, directory: join(root, nodeId), caller })));
    const socket = join(root, "broker.sock"), alone = join(root, "alone.sock");
    await Promise.all([
      start("local", { directory, socket, peers: peers.map((peer) => peer.value) }),
      start("local", { directory, socket: alone, peers: [] }),
    ]);
    const env = (at: string) => ({
      PATH: process.env.PATH, HOME: root, NO_COLOR: "1", OPENSCOUT_SUPPORT_DIRECTORY: directory, OPENSCOUT_CONTROL_HOME: join(root, "control"),
      OPENSCOUT_BROKER_URL: "http://127.0.0.1:43110", OPENSCOUT_BROKER_PORT: "43110", OPENSCOUT_BROKER_SOCKET_PATH: at,
    });
    const hosts = async (at: string) => {
      const began = performance.now();
      const child = Bun.spawn([process.execPath, join(checkout, "packages/cli/bin/scout.mjs"), "hosts", "--json"], { env: env(at), stdout: "pipe", stderr: "inherit" });
      const text = await new Response(child.stdout).text();
      await child.exited;
      return { ms: performance.now() - began, machines: JSON.parse(text).machines };
    };
    const runs = Number(option("runs", "15"));
    const median = (values: number[]) => Math.round([...values].sort((a, b) => a - b)[values.length >> 1]!);
    await hosts(socket); await hosts(alone);
    for (const peer of peers) await ask(peer.child);
    const mesh: number[] = [], single: number[] = [];
    let machines: any[] = [];
    const idle = Number(option("idle", "0"));
    for (let i = 0; i < runs; i += 1) {
      if (idle > 0) await Bun.sleep(idle * 1_000);
      const result = await hosts(socket);
      mesh.push(result.ms); machines = result.machines;
      single.push((await hosts(alone)).ms);
    }
    const total = (await Promise.all(peers.map((peer) => ask(peer.child)))).map((value) => value.counts);
    const perPeer = (key: string) => Number((total.reduce((sum, value) => sum + value[key], 0) / runs / peers.length).toFixed(1));
    console.log(JSON.stringify({
      runs, rttMs: Number(option("rtt", "10")), idleSeconds: idle,
      twoPeersMs: { median: median(mesh), min: Math.round(Math.min(...mesh)), max: Math.round(Math.max(...mesh)) },
      thisMachineOnlyMs: { median: median(single), min: Math.round(Math.min(...single)), max: Math.round(Math.max(...single)) },
      perPeerPerRun: { cardReads: perPeer("cards"), signedReads: perPeer("signedReads"), connections: perPeer("connections") },
      answers: machines.map((machine) => `${machine.host}: ${machine.reach}${machine.ask ? `, ask ${machine.ask.status}` : ""}`),
    }, null, 2));
  } finally {
    clearTimeout(deadline);
    for (const child of children) child.kill();
    rmSync(root, { recursive: true, force: true });
  }
}

if (role) process.once("message", (input: any) => void (role === "peer" ? runPeer(input) : runLocal(input)));
else await main();
