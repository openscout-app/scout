import { issueTurnCredential, verifyTurnCredential } from "./turn-credentials.js";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { ScoutShow } from "@openscout/protocol";
import { BrokerShowStore, assertShowPath } from "./broker-show-store.js";
import { handleShowRoute, showByteRange } from "./broker-shows-http.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike, RuntimeRequestTransportContext } from "./portable-types.js";
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function fixture(limits = { fileBytes: 128, storeBytes: 256, records: 100 }) {
  const dir = await mkdtemp(join(tmpdir(), "scout-shows-")); dirs.push(dir);
  const workspace = join(dir, "workspace"); await mkdir(workspace);
  const store = new BrokerShowStore(join(dir, "store"), "node-test", limits);
  return { dir, workspace, store, input: { path: "result.txt", currentDirectory: workspace, agentId: "agent-test", sessionId: "session-test", harness: "codex" } };
}
test("keeps fixed bytes, versions and identity across restart, emits only committed records", async () => {
  const { dir, workspace, store, input } = await fixture();
  const events: string[] = []; store.subscribe(show => events.push(show.id));
  await writeFile(join(workspace, input.path), "first");
  const first = await store.show({ ...input, caption: "Review this" });
  await writeFile(join(workspace, input.path), "second");
  const second = await store.show(input);
  expect(second.itemId).toBe(first.itemId); expect(second.supersedes).toBe(first.id);
  expect(await readFile(store.blobPath(first.id), "utf8")).toBe("first");
  expect(second.sha256).not.toBe(first.sha256);
  expect(first).toMatchObject({ agentId: "agent-test", sessionId: "session-test", nodeId: "node-test", caption: "Review this", kind: "document" });
  const restarted = new BrokerShowStore(join(dir, "store"), "node-test");
  expect(await restarted.list(workspace, first.createdAt)).toEqual([second]);
  expect(events).toEqual([first.id, second.id]);
});
test("caps individual files and evicts only superseded versions, never newest", async () => {
  const { workspace, store, input } = await fixture({ fileBytes: 10, storeBytes: 12, records: 100 });
  await writeFile(join(workspace, input.path), "123456"); const first = await store.show(input);
  const second = await store.show(input);
  const third = await store.show(input);
  await expect(store.get(first.id)).rejects.toThrow("show_not_found");
  expect(await store.get(second.id)).toBeDefined(); expect(await store.get(third.id)).toBeDefined();
  await writeFile(join(workspace, "another.txt"), "123456");
  const another = await store.show({ ...input, path: "another.txt" });
  expect(await store.get(third.id)).toBeDefined(); expect(await store.get(another.id)).toBeDefined();
  await expect(store.show({ ...input, path: "another.txt" })).rejects.toThrow("show_store_full_newest_protected");
  await writeFile(join(workspace, input.path), "12345678901");
  await expect(store.show(input)).rejects.toThrow("show_file_too_large");
});
test("denies secret paths, symlink laundering, outside-workspace paths and directories", async () => {
  const { dir, workspace, store, input } = await fixture();
  for (const path of ["/project/.env", "/project/.env.local", "/project/.ssh/key", "/project/.codex/sessions/log", "/project/credentials.json", "/project/key.pem"]) expect(() => assertShowPath(path)).toThrow("show_path_forbidden");
  await writeFile(join(workspace, ".env"), "secret"); await symlink(join(workspace, ".env"), join(workspace, "safe.txt"));
  await expect(store.show({ ...input, path: "safe.txt" })).rejects.toThrow("show_path_forbidden");
  // The code stays the error; the detail names the part of the path that matched.
  const refusal = (path: string): { message: string; detail?: string } => {
    try { assertShowPath(path); } catch (error) { return error as { message: string; detail?: string }; }
    throw new Error(`${path} was not refused`);
  };
  expect(refusal("/home/me/.claude/jobs/1/tmp/shot.png")).toMatchObject({ message: "show_path_forbidden", detail: expect.stringContaining('".claude"') });
  expect(refusal("/project/token-usage.png").detail).toContain('"token-usage.png"');
  expect(refusal("/project/key.pem").detail).toContain("save it under a different path");
  await writeFile(join(dir, "outside.txt"), "outside");
  await expect(store.show({ ...input, path: "../outside.txt" })).rejects.toThrow("show_outside_worktree");
  await expect(store.show({ ...input, path: "." })).rejects.toThrow("show_requires_regular_file");
});
test("parses bounded, open-ended and suffix ranges; rejects invalid or multipart ranges", () => {
  expect(showByteRange(undefined, 10)).toBeUndefined();
  expect(showByteRange("bytes=2-5", 10)).toEqual([2, 5]);
  expect(showByteRange("bytes=2-", 10)).toEqual([2, 9]);
  expect(showByteRange("bytes=-3", 10)).toEqual([7, 9]);
  expect(showByteRange("bytes=0-100", 10)).toEqual([0, 9]);
  for (const range of ["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=0-1,3-4", "bytes=-", "words=1-2"]) expect(() => showByteRange(range, 10)).toThrow();
  expect(() => showByteRange("bytes=0-", 0)).toThrow();
});
async function http(store: BrokerShowStore | undefined, path: string, options: {
  method?: string; body?: unknown; range?: string; headers?: RuntimeHttpRequestLike["headers"];
  context?: RuntimeRequestTransportContext | null;
  verifyTurnCredential?: Parameters<typeof handleShowRoute>[3]["verifyTurnCredential"];
} = {}) {
  const req = new EventEmitter() as EventEmitter & RuntimeHttpRequestLike;
  Object.assign(req, {
    method: options.method || "GET", headers: { "content-type": "application/json", range: options.range, ...options.headers },
    transportContext: options.context === null ? undefined : options.context ?? { transport: "loopback" }, resume() {}, destroy() {},
  });
  const res = new EventEmitter() as EventEmitter & RuntimeHttpResponseLike;
  let status = 0; let headers: Record<string, unknown> = {}; const chunks: Buffer[] = [];
  Object.assign(res, { writeHead(code: number, values: Record<string, unknown>) { status = code; headers = values; }, write(chunk: string | Buffer) { chunks.push(Buffer.from(chunk)); return true; }, end(chunk?: string | Buffer) { if (chunk) chunks.push(Buffer.from(chunk)); }, getHeader(name: string) { return headers[name]; } });
  const pending = handleShowRoute(req, res, new URL(path, "http://localhost"), { store, verifyTurnCredential: options.verifyTurnCredential, snapshot: () => ({ agents: { "agent-test": { id: "agent-test" } } as never, endpoints: {} }) });
  if (options.body !== undefined) req.emit("data", Buffer.from(JSON.stringify(options.body)));
  req.emit("end");
  await pending;
  return { status, headers, bytes: Buffer.concat(chunks) };
}
function activePublication(agentId: string) {
  const pair = generateKeyPairSync("ed25519");
  const identity = {
    version: 1 as const, createdAt: Date.now(),
    publicKey: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
  const flight = { id: "flt-test", invocationId: "inv-test", targetAgentId: agentId };
  const { credential } = issueTurnCredential({ identity, nodeId: "node-test", flight, invocation: {
    id: flight.invocationId, requesterId: "operator", requesterNodeId: "node-test", targetAgentId: agentId,
    action: "consult", task: "publish", ensureAwake: true, stream: false, createdAt: Date.now(),
  } });
  return {
    context: { transport: "unix-socket" as const },
    headers: { "x-openscout-show-proof": credential },
    verifyTurnCredential: (token: unknown) => verifyTurnCredential(token, {
      publicKey: identity.publicKey, nodeId: "node-test", flight: () => ({ ...flight, state: "running" }),
    }),
  };
}

test("only the verified publishing turn links single and packet Shows to a flight", async () => {
  const { workspace, store, input } = await fixture();
  for (const file of [input.path, "second.txt"]) await writeFile(join(workspace, file), "evidence");
  const proof = activePublication(input.agentId);
  const caller = { actorId: input.agentId, currentDirectory: workspace };
  const body = { caller, path: input.path };
  for (const options of [
    { ...proof, context: { transport: "loopback" as const } },
    { ...proof, headers: {} },
    { ...proof, verifyTurnCredential: () => { throw new Error("turn_not_live"); } },
    activePublication("other-agent"),
  ]) {
    const reply = await http(store, "/v1/shows", { method: "POST", body, ...options });
    expect(reply.status).toBe(201);
    expect(JSON.parse(reply.bytes.toString()).show.flightId).toBeUndefined();
  }
  expect((await http(store, "/v1/shows", { method: "POST", body: { ...body, flightId: "flt-test" } })).status).toBe(400);
  for (const payload of [body, { caller, paths: [input.path, "second.txt"] }]) {
    const reply = await http(store, "/v1/shows", { method: "POST", body: payload, ...proof });
    expect(reply.status).toBe(201);
    expect(reply.bytes.toString().includes(proof.headers["x-openscout-show-proof"])).toBe(false);
  }
  const linked = await store.listForFlight("flt-test");
  expect(linked).toHaveLength(3);
  for (const show of linked) expect(show.invocationId).toBe("inv-test");
});

test("YAML files, including OpenAPI contracts, are stored as text documents", async () => {
  const { workspace, store, input } = await fixture();
  for (const path of ["shows.openapi.yaml", "config.yml"]) {
    await writeFile(join(workspace, path), "openapi: 3.1.0\n");
    expect(await store.show({ ...input, path })).toMatchObject({ kind: "document", mediaType: "text/yaml" });
  }
});
test("local create/list/capability and byte GET, remote refusal, range 206 and 416", async () => {
  const { workspace, store, input } = await fixture(); await writeFile(join(workspace, input.path), "abcdef");
  const created = await http(store, "/v1/shows", { method: "POST", body: { path: input.path, caption: "Look", caller: { actorId: input.agentId, currentDirectory: workspace } } });
  expect(created.status).toBe(201); const show = JSON.parse(created.bytes.toString()).show;
  expect(JSON.parse((await http(store, "/v1/shows/capability")).bytes.toString())).toMatchObject({ "shows.v1": true, "shows.visibility": true });
  expect(JSON.parse((await http(undefined, "/v1/shows/capability")).bytes.toString())["shows.visibility"]).toBe(false);
  expect((await http(store, `/v1/shows?projectRoot=${encodeURIComponent(workspace)}`)).bytes.toString()).toContain(show.id);
  const bytes = await http(store, `/v1/shows/${show.id}/bytes`, { range: "bytes=1-3" });
  expect(bytes.status).toBe(206); expect(bytes.bytes.toString()).toBe("bcd");
  expect(bytes.headers["content-range"]).toBe("bytes 1-3/6");
  expect(bytes.headers["content-disposition"]).toBe("attachment");
  expect((await http(store, `/v1/shows/${show.id}/bytes`, { range: "bytes=99-" })).status).toBe(416);
  expect((await http(store, "/v1/shows/capability", { context: { transport: "remote" } })).status).toBe(403);
  expect((await http(store, `/v1/shows/${show.id}/bytes`, { context: { transport: "remote" } })).status).toBe(403);
});

test("removal follows the selected packet and survives restarts without breaking its link or removing later submissions", async () => {
  const { dir, workspace, store, input } = await fixture();
  await writeFile(join(workspace, input.path), "before");
  await writeFile(join(workspace, "other.txt"), "after");
  const packet = await store.showPacket({ ...input, paths: [input.path, "other.txt"], requestId: "pair" });
  const id = packet.show.id;
  const sibling = packet.shows[1]!.id;
  const metadata = join(store.directory, `${id}.json`);
  const original = await readFile(metadata);
  const index = join(dir, "store.removed.json");
  const events: string[] = [];
  store.subscribe(show => events.push(show.id));
  const visibility: string[] = [];
  const stop = store.subscribeVisibility((show, removed) => { if (removed) visibility.push(show.id); });
  const route = `/v1/shows/${sibling}/visibility`;
  const change = (body: unknown) => http(store, route, { method: "POST", body });
  const preview = await change({ removed: true, dryRun: true });
  expect(JSON.parse(preview.bytes.toString())).toEqual({ id: sibling, count: 2, removed: true, dryRun: true, changed: true });
  await expect(stat(index)).rejects.toMatchObject({ code: "ENOENT" });
  expect(JSON.parse((await http(store, "/v1/shows")).bytes.toString())).toEqual({ shows: packet.shows, removed: false });
  const applied = await change({ removed: true });
  expect(applied.status).toBe(200);
  expect(JSON.parse(applied.bytes.toString())).toEqual({ id: sibling, count: 2, removed: true, dryRun: false, changed: true });
  const stamp = await stat(index);
  expect(stamp.mode & 0o777).toBe(0o600);
  expect((await store.setRemoved(id, true)).changed).toBe(false);
  expect((await store.setRemoved(id, false, true)).changed).toBe(true);
  expect(visibility.sort()).toEqual([id, sibling].sort());
  stop();
  expect((await stat(index)).ino).toBe(stamp.ino);
  expect(await store.list(workspace)).toEqual([]);
  expect((await store.showPacket({ ...input, paths: [input.path, "other.txt"], requestId: "pair" })).replayed).toBe(true);
  expect(await store.listAll()).toEqual([]);
  const next = await store.show(input);
  const restarted = new BrokerShowStore(store.directory, "node-test");
  expect(await restarted.listAll()).toEqual([next]);
  expect(await restarted.list(workspace, 0, true)).toEqual(packet.shows);
  expect(await restarted.list(workspace, packet.show.createdAt, true)).toEqual([packet.shows[1]!]);
  expect(await restarted.list(dir, 0, true)).toEqual([]);
  const removed = await http(restarted, "/v1/shows?removed=1");
  expect(JSON.parse(removed.bytes.toString())).toEqual({ removed: true, shows: packet.shows });
  const detail = JSON.parse((await http(restarted, `/v1/shows/${id}`)).bytes.toString());
  expect(detail).toMatchObject({ removed: true, show: { id }, url: expect.stringContaining(`/show/${id}`) });
  expect(detail.packet).toEqual(packet.shows);
  expect(detail.revisions).toEqual([packet.show, next]);
  expect((await http(restarted, `/v1/shows/${id}/bytes`)).bytes.toString()).toBe("before");
  expect(await readFile(join(workspace, "other.txt"), "utf8")).toBe("after");
  const undo = await http(restarted, `/v1/shows/${id}/visibility`, {
    method: "POST", context: { transport: "unix-socket" }, body: { removed: false },
  });
  expect(JSON.parse(undo.bytes.toString())).toEqual({ id, removed: false, count: 2, changed: true, dryRun: false });
  expect((await restarted.setRemoved(id, false)).changed).toBe(false);
  expect((await restarted.detail(sibling)).removed).toBe(false);
  expect(await restarted.listAll()).toEqual([...packet.shows, next]);
  expect((await restarted.setRemoved(next.id, true)).count).toBe(1);
  expect(await restarted.listAll()).toEqual(packet.shows);
  expect(await readFile(metadata)).toEqual(original);
  expect(events).toEqual([next.id]);
});

test("visibility leaves lineage live, never revives an eviction and prunes only unretained publications", async () => {
  const { dir, workspace, store, input } = await fixture({ fileBytes: 128, storeBytes: 256, records: 3 });
  await writeFile(join(workspace, input.path), "one");
  const first = await store.show({ ...input, flightId: "flight", invocationId: "invocation" });
  const redacted = await store.redactedVersion(first.id);
  const pending = store.setRemoved(first.id, true);
  await expect(store.show(input)).rejects.toThrow("show_busy_retry");
  await pending;
  expect(await store.listAll()).toEqual([]);
  expect(await store.listForFlight("flight")).toEqual([first]);
  expect(await store.redactedVersion(first.id)).toEqual(redacted);
  await writeFile(join(workspace, "asset.txt"), "asset");
  const pair = await store.showPacket({ ...input, paths: [input.path, "asset.txt"] });
  await store.setRemoved(pair.show.id, true);
  const next = await store.show(input);
  const tombstone = await store.tombstone(first.id);
  expect(tombstone).toMatchObject({ sha256: first.sha256, flightId: "flight", invocationId: "invocation" });
  await expect(store.setRemoved(first.id, false)).rejects.toThrow("show_not_found");
  await store.setRemoved(next.id, true);
  const restarted = new BrokerShowStore(store.directory, store.nodeId);
  expect(await restarted.listAll(0, true)).toEqual([...pair.shows, next]);
  expect(JSON.parse(await readFile(join(dir, "store.removed.json"), "utf8"))).toEqual([pair.show.packetId, next.id]);
  expect(await restarted.tombstone(first.id)).toEqual(tombstone);
});

test("an unreadable visibility list cannot be overwritten or silently bring back removed cards", async () => {
  const { dir, workspace, store, input } = await fixture();
  await writeFile(join(workspace, input.path), "local");
  const show = await store.show(input);
  await store.setRemoved(show.id, true);
  const path = join(dir, "store.removed.json");
  for (const corrupt of ["invalid", '["not-a-show"]']) {
    await writeFile(path, corrupt);
    await expect(store.listAll()).rejects.toThrow("show_visibility_unavailable");
    const undo = await http(store, `/v1/shows/${show.id}/visibility`, { method: "POST", body: { removed: false } });
    expect(undo.status).toBe(503);
    expect(await readFile(path, "utf8")).toBe(corrupt);
  }
  expect(await store.get(show.id)).toEqual(show);
});

test("show visibility rejects unauthorized and invalid writes without changing the card", async () => {
  const { workspace, store, input } = await fixture();
  await writeFile(join(workspace, input.path), "local");
  const show = await store.show(input);
  const path = `/v1/shows/${show.id}/visibility`;
  const post = { method: "POST", body: { removed: true } };
  const denied: (RuntimeRequestTransportContext | null)[] = [
    null, { transport: "remote" },
    { transport: "loopback", peer: { keyId: "peer", tier: "control" } },
    { transport: "loopback", guest: { keyId: "guest", grantId: "grant" } },
    { transport: "unix-socket", scoped: {} as NonNullable<RuntimeRequestTransportContext["scoped"]> },
    { transport: "loopback", principal: { kind: "mesh_peer", keyId: "peer", tier: "control" } },
  ];
  for (const context of denied) {
    expect((await http(store, path, { ...post, context })).status).toBe(403);
    expect((await http(store, "/v1/shows?removed=1", { context })).status).toBe(403);
  }
  for (const headers of [{ origin: "https://example.test" }, { origin: "null" }, { "x-openscout-forwarded-node-id": "peer" }]) {
    expect((await http(store, path, { ...post, headers })).status).toBe(403);
  }
  for (const body of [null, {}, { removed: "true" }, { removed: true, dryRun: "true" }, { removed: true, all: true }, { removed: true, caller: {} }]) {
    expect((await http(store, path, { ...post, body })).status).toBe(400);
  }
  expect((await http(store, path, { ...post, body: { removed: true, pad: "x".repeat(1024) } })).status).toBe(413);
  for (const type of [undefined, "text/plain"]) {
    expect((await http(store, path, { ...post, headers: { "content-type": type } })).status).toBe(415);
  }
  expect((await http(store, path + "?dryRun=true", post)).status).toBe(400);
  expect((await http(store, "/v1/shows?removed=1&removed=0")).status).toBe(400);
  expect((await http(undefined, path, post)).status).toBe(503);
  expect((await http(store, `/v1/shows/${randomUUID()}/visibility`, post)).status).toBe(404);
  expect((await http(store, `/v1/shows/${show.itemId}/visibility`, post)).status).toBe(404);
  const copying = store.showRequest({ ...input, requestId: "copying" });
  expect((await http(store, path, post)).status).toBe(409);
  const copy = await copying;
  expect(await store.listAll()).toEqual([show, copy.show]);
});

test("event stream filters by canonical project and only publishes committed shows", async () => {
  const { workspace, store, input } = await fixture();
  const req = new EventEmitter() as EventEmitter & RuntimeHttpRequestLike;
  Object.assign(req, { method: "GET", headers: {}, transportContext: { transport: "loopback" }, resume() {}, destroy() {} });
  const res = new EventEmitter() as EventEmitter & RuntimeHttpResponseLike;
  let text = ""; let status = 0;
  Object.assign(res, { writeHead(code: number) { status = code; }, write(chunk: string) { text += chunk; return true; }, end() {} });
  await handleShowRoute(req, res, new URL(`/v1/shows/events?visibility=1&projectRoot=${encodeURIComponent(workspace)}`, "http://localhost"), { store, snapshot: () => ({ agents: {}, endpoints: {} }) });
  try {
    expect(status).toBe(200);
    await writeFile(join(workspace, input.path), "finished"); const show = await store.show(input);
    expect(text).toContain("event: show.created"); expect(text).toContain(show.id);
    expect(text).toContain("event: show.coverage\ndata: 0");
    const opened = text;
    await store.setRemoved(show.id, true, true);
    expect(text).toBe(opened);
    await store.setRemoved(show.id, true);
    expect(text).toContain("event: show.visibility");
    expect(text).toContain('"removed":true');
    const hidden = text;
    await store.setRemoved(show.id, true);
    expect(text).toBe(hidden);
    await store.setRemoved(show.id, false);
    expect(text).toContain('"removed":false');
    expect(text.match(/event: show.created/g)).toHaveLength(1);
    expect(text.match(/event: show.visibility/g)).toHaveLength(2);
    const outside = await fixture();
    await writeFile(join(outside.workspace, outside.input.path), "other");
    const unrelated = await store.show(outside.input);
    await store.setRemoved(unrelated.id, true);
    expect(text).not.toContain(unrelated.id);
    const before = text;
    await writeFile(join(workspace, input.path), "x".repeat(129));
    await expect(store.show(input)).rejects.toThrow("show_file_too_large"); expect(text).toBe(before);
  } finally { res.emit("close"); }
  const after = text;
  await store.setRemoved((await store.list(workspace))[0]!.id, true);
  expect(text).toBe(after);
});

test("linked worktrees join one canonical project while preserving worktree and branch", async () => {
  const { execSystemFile } = await import("./system-probes/exec.js");
  const { dir, workspace, store, input } = await fixture();
  const git = (args: string[]) => execSystemFile("git", args, { cwd: workspace, timeoutMs: 3000 });
  await git(["init"]);
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Initial fixture"]);
  const linked = join(dir, "linked"); await git(["worktree", "add", "-b", "show-fixture", linked]);
  await writeFile(join(linked, input.path), "linked");
  const show = await store.show({ ...input, currentDirectory: linked });
  const { realpath } = await import("node:fs/promises");
  expect(show.projectRoot).toBe(await realpath(workspace)); expect(show.worktree).toBe(await realpath(linked)); expect(show.branch).toBe("show-fixture");
  expect(await store.list(workspace)).toEqual([show]);
});

test("concurrent copies fail boundedly and hardlinks cannot launder source provenance", async () => {
  const { workspace, store, input } = await fixture();
  await writeFile(join(workspace, input.path), "result");
  const pending = store.show(input);
  await expect(store.show(input)).rejects.toThrow("show_busy_retry"); await pending;
  const { link } = await import("node:fs/promises");
  await link(join(workspace, input.path), join(workspace, "linked.txt"));
  await expect(store.show({ ...input, path: "linked.txt" })).rejects.toThrow("show_hardlink_forbidden");
});
test("a repeated request id returns the first show, per agent, and refuses other content", async () => {
  const { dir, workspace, store, input } = await fixture();
  await writeFile(join(workspace, input.path), "first");
  const first = await store.showRequest({ ...input, caption: "Look", requestId: "req-1" });
  expect(first.replayed).toBe(false); expect(first.show.requestId).toBe("req-1");
  await writeFile(join(workspace, input.path), "second");
  const again = await store.showRequest({ ...input, caption: "Look", requestId: "req-1" });
  expect(again).toEqual({ show: first.show, replayed: true });
  expect(await new BrokerShowStore(join(dir, "store"), "node-test").showRequest({ ...input, caption: "Look", requestId: "req-1" })).toEqual({ show: first.show, replayed: true });
  expect(await store.list(workspace)).toHaveLength(1);
  await expect(store.show({ ...input, caption: "Other", requestId: "req-1" })).rejects.toThrow("show_request_id_reused_with_other_content");
  await writeFile(join(workspace, "another.txt"), "x");
  await expect(store.show({ ...input, path: "another.txt", caption: "Look", requestId: "req-1" })).rejects.toThrow("show_request_id_reused_with_other_content");
  const otherAgent = await store.showRequest({ ...input, agentId: "agent-other", caption: "Look", requestId: "req-1" });
  expect(otherAgent.replayed).toBe(false); expect(otherAgent.show.supersedes).toBe(first.show.id);
  const plain = await store.show(input);
  expect(plain.requestId).toBeUndefined();
});
test("POST /v1/shows replays a removed source and rejects changes to the original path or caption", async () => {
  const { workspace, store, input } = await fixture(); await writeFile(join(workspace, input.path), "abc");
  await symlink(input.path, join(workspace, "preview.txt"));
  const body = { path: "preview.txt", requestId: "req-http", caller: { actorId: input.agentId, currentDirectory: workspace } };
  const created = await http(store, "/v1/shows", { method: "POST", body });
  expect(created.status).toBe(201); const show = JSON.parse(created.bytes.toString()).show;
  await rm(join(workspace, input.path));
  await rm(join(workspace, body.path));
  const repeated = await http(store, "/v1/shows", { method: "POST", body });
  expect(repeated.status).toBe(200); expect(JSON.parse(repeated.bytes.toString())).toEqual({ show, replayed: true, url: `http://127.0.0.1:43120/show/${show.id}` });
  for (const change of [{ path: input.path }, { caption: "changed" }]) {
    const conflict = await http(store, "/v1/shows", { method: "POST", body: { ...body, ...change } });
    expect(conflict.status).toBe(409);
    expect(JSON.parse(conflict.bytes.toString())).toEqual({ error: "show_request_id_reused_with_other_content" });
  }
  expect((await http(store, "/v1/shows", { method: "POST", body: { ...body, requestId: "x".repeat(257) } })).status).toBe(400);
  expect(JSON.parse((await http(store, "/v1/shows/capability")).bytes.toString())["shows.requestId"]).toBe(true);
});

test("multi-file show packet returns clickable URL, detail lookup with revisions and siblings, and projectRoot-free list", async () => {
  const { workspace, store, input } = await fixture({ fileBytes: 4096, storeBytes: 65536, records: 100 });
  await writeFile(join(workspace, "brief.md"), "# Memory design\n");
  await writeFile(join(workspace, "diagram.html"), "<html><body>svg</body></html>");

  const created = await http(store, "/v1/shows", {
    method: "POST",
    body: {
      paths: ["brief.md", "diagram.html"],
      title: "Memory architecture",
      caption: "Review the two-plane design",
      questions: ["Canonical write source: SQLite or Markdown?", "Ship Slice 1 first?"],
      caller: { actorId: input.agentId, currentDirectory: workspace },
    },
  });
  expect(created.status).toBe(201);
  const createdBody = JSON.parse(created.bytes.toString()) as {
    show: { id: string; title?: string; questions?: string[]; packetId?: string; packetIndex?: number };
    shows: Array<{ id: string; packetId?: string; packetIndex?: number }>;
    url: string;
  };
  expect(createdBody.shows).toHaveLength(2);
  expect(createdBody.show.title).toBe("Memory architecture");
  expect(createdBody.show.questions).toEqual(["Canonical write source: SQLite or Markdown?", "Ship Slice 1 first?"]);
  expect(createdBody.show.packetId).toBeTruthy();
  expect(createdBody.shows[1]!.packetId).toBe(createdBody.show.packetId);
  expect(createdBody.shows[1]!.packetIndex).toBe(1);
  expect(createdBody.url).toBe(`http://127.0.0.1:43120/show/${createdBody.show.id}`);

  // Global list without projectRoot succeeds.
  const globalList = await http(store, "/v1/shows?since=0");
  expect(globalList.status).toBe(200);
  expect(JSON.parse(globalList.bytes.toString()).shows).toHaveLength(2);

  // Single-show detail returns show, revisions, packet exhibits, and URL.
  const detailRes = await http(store, `/v1/shows/${createdBody.show.id}`);
  expect(detailRes.status).toBe(200);
  const detail = JSON.parse(detailRes.bytes.toString()) as {
    show: { id: string };
    revisions: Array<{ id: string }>;
    packet: Array<{ id: string }>;
    url: string;
  };
  expect(detail.show.id).toBe(createdBody.show.id);
  expect(detail.revisions).toHaveLength(1);
  expect(detail.packet.map((s) => s.id)).toEqual(createdBody.shows.map((s) => s.id));
  expect(detail.url).toBe(createdBody.url);

  // Unknown show returns 404.
  expect((await http(store, "/v1/shows/00000000-0000-0000-0000-000000000000")).status).toBe(404);
});

test("showing a file inside a child Git repo from a non-git parent directory attributes projectRoot to the child repo", async () => {
  const { execSystemFile } = await import("./system-probes/exec.js");
  const { workspace, store, input } = await fixture();
  const childRepo = join(workspace, "child-repo");
  await mkdir(childRepo);
  await execSystemFile("git", ["init"], { cwd: childRepo, timeoutMs: 3000 });
  await execSystemFile("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Init"], { cwd: childRepo, timeoutMs: 3000 });
  await writeFile(join(childRepo, "spec.md"), "hello");
  const show = await store.show({ ...input, path: "child-repo/spec.md", currentDirectory: workspace });
  const { realpath } = await import("node:fs/promises");
  expect(show.projectRoot).toBe(await realpath(childRepo));
  expect(show.revision?.head).toMatch(/^[a-f0-9]{40}$/);
  expect(show.revision?.dirty).toBe(true);
});

test("records Git revision head and dirty state on file shows inside a Git worktree", async () => {
  const { execSystemFile } = await import("./system-probes/exec.js");
  const { workspace, store, input } = await fixture({ fileBytes: 1024, storeBytes: 8192, records: 100 });
  const git = (args: string[]) => execSystemFile("git", args, { cwd: workspace, timeoutMs: 3000 });
  await git(["init"]);
  await writeFile(join(workspace, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]));
  await git(["add", "shot.png"]);
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Commit shot"]);
  const head = (await git(["rev-parse", "HEAD"])).stdout.trim();

  const cleanShow = await store.show({ ...input, path: "shot.png" });
  expect(cleanShow.revision).toEqual({ head, dirty: false });

  await writeFile(join(workspace, "extra.txt"), "dirty");
  const dirtyShow = await store.show({ ...input, path: "shot.png" });
  expect(dirtyShow.revision).toEqual({ head, dirty: true });
});

test("publishes inline scout.checkpoint/v1 exhibits and asset packets over /v1/shows with idempotency and preflight guards", async () => {
  const { CHECKPOINT_SCHEMA, CHECKPOINT_SHOW_MEDIA_TYPE } = await import("@openscout/protocol");
  const { workspace, store, input } = await fixture({ fileBytes: 16_384, storeBytes: 65_536, records: 100 });
  await writeFile(join(workspace, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  await writeFile(join(workspace, ".env"), "SECRET=1");

  const cap = JSON.parse((await http(store, "/v1/shows/capability")).bytes.toString()) as Record<string, unknown>;
  expect(cap["shows.revision"]).toBe(true);
  expect(cap["shows.checkpoint"]).toBe(true);

  const head = "049929c7a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const checkpoint = {
    schema: CHECKPOINT_SCHEMA,
    createdAt: 1764790000000,
    subject: {
      vcs: "git",
      objectFormat: "sha1",
      head,
      base: null,
      remotes: ["github.com/openscout-app/scout"],
      branch: "feat-checkpoint",
      dirty: false,
    },
    checks: [
      { command: "bun test", cwd: ".", exitCode: 0, revision: head, evidence: "observed", durationMs: 320 },
    ],
    assets: [],
    source: null,
    note: "Verified on HEAD",
    missing: ["base_unknown"],
  };

  // Invalid checkpoint rejected cleanly
  const badRes = await http(store, "/v1/shows", {
    method: "POST",
    body: {
      checkpoint: { schema: "wrong" },
      caller: { actorId: input.agentId, currentDirectory: workspace },
    },
  });
  expect(badRes.status).toBe(400);
  expect(JSON.parse(badRes.bytes.toString()).error).toBe("invalid_checkpoint_manifest");

  // Forbidden attachment fails preflight without leaving a partial checkpoint exhibit
  const forbiddenRes = await http(store, "/v1/shows", {
    method: "POST",
    body: {
      checkpoint,
      paths: [".env"],
      caller: { actorId: input.agentId, currentDirectory: workspace },
    },
  });
  expect(forbiddenRes.status).toBe(403);
  const forbiddenBody = JSON.parse(forbiddenRes.bytes.toString()) as { error: string; detail?: string };
  expect(forbiddenBody.error).toBe("show_path_forbidden");
  expect(forbiddenBody.detail).toContain('".env"');
  expect(await store.listAll()).toHaveLength(0);

  // Valid inline checkpoint + attached asset lands as a 2-exhibit Show packet
  const created = await http(store, "/v1/shows", {
    ...activePublication(input.agentId),
    method: "POST",
    body: {
      checkpoint,
      paths: ["shot.png"],
      title: "Core PR B checkpoint",
      caption: "Verified on HEAD",
      audience: "review",
      requestId: "req-cp-1",
      caller: { actorId: input.agentId, currentDirectory: workspace },
    },
  });
  expect(created.status).toBe(201);
  const body = JSON.parse(created.bytes.toString()) as {
    show: { id: string; mediaType: string; sourcePath: string; revision?: { head: string; dirty: boolean }; packetId?: string; packetIndex?: number };
    shows: Array<{ id: string; mediaType: string; packetIndex?: number }>;
    url: string;
  };
  expect(body.show.mediaType).toBe(CHECKPOINT_SHOW_MEDIA_TYPE);
  expect(body.show.sourcePath).toBe("checkpoint.json");
  expect(body.show.revision).toEqual({ head, dirty: false });
  expect(body.show.packetId).toBeTruthy();
  expect(body.shows).toHaveLength(2);
  expect(body.shows[1]!.mediaType).toBe("image/png");
  expect(body.shows[1]!.packetIndex).toBe(1);
  expect(await store.listForFlight("flt-test")).toHaveLength(2);

  // Blob bytes return exact canonical checkpoint JSON
  const blobRes = await http(store, `/v1/shows/${body.show.id}/bytes`);
  expect(blobRes.status).toBe(200);
  expect(JSON.parse(blobRes.bytes.toString()).subject.head).toBe(head);

  // A checkpoint and its asset are one publication. Replay doesn't restore it.
  expect((await store.setRemoved(body.shows[1]!.id, true)).count).toBe(2);
  expect(await store.listAll()).toEqual([]);
  const replay = await http(store, "/v1/shows", {
    method: "POST",
    body: {
      checkpoint,
      paths: ["shot.png"],
      title: "Core PR B checkpoint",
      caption: "Verified on HEAD",
      audience: "review",
      requestId: "req-cp-1",
      caller: { actorId: input.agentId, currentDirectory: workspace },
    },
  });
  expect(replay.status).toBe(200);
  const replayBody = JSON.parse(replay.bytes.toString()) as { show: { id: string }; shows: Array<{ id: string }>; replayed: boolean };
  expect(replayBody.replayed).toBe(true);
  expect(replayBody.show.id).toBe(body.show.id);
  expect(replayBody.shows).toHaveLength(2);
  expect(await store.listAll()).toEqual([]);
  expect((await store.setRemoved(body.show.id, false)).count).toBe(2);
  expect(await store.listAll()).toEqual(body.shows);
});

test("caches show records in memory across repeated reads, updates on write/eviction, and invalidates on external disk edits", async () => {
  const limits = { fileBytes: 32, storeBytes: 12, records: 100 };
  const { workspace, store, input } = await fixture(limits);
  await writeFile(join(workspace, input.path), "123456");
  const first = await store.show({ ...input, caption: "rev 1" });
  const second = await store.show({ ...input, caption: "rev 2" });

  const restarted = new BrokerShowStore(store.directory, "node-test", limits);
  const loadSpy = spyOn(restarted as unknown as { loadRecordsFromDisk: () => Promise<ScoutShow[]> }, "loadRecordsFromDisk");

  // Concurrent cold reads coalesce into a single disk load.
  const [allA, allB, byProject] = await Promise.all([
    restarted.listAll(),
    restarted.listAll(),
    restarted.list(workspace),
  ]);
  expect(allA.map(s => s.id)).toEqual([first.id, second.id]);
  expect(allB.map(s => s.id)).toEqual([first.id, second.id]);
  expect(byProject.map(s => s.id)).toEqual([first.id, second.id]);
  expect(loadSpy).toHaveBeenCalledTimes(1);

  // Neither warm reads nor an independent visibility write reload the snapshots.
  await restarted.setRemoved(first.id, true);
  expect(await restarted.list(workspace)).toEqual([second]);
  await restarted.setRemoved(first.id, false);
  for (let i = 0; i < 5; i++) {
    expect((await restarted.listAll()).map(s => s.id)).toEqual([first.id, second.id]);
    expect((await restarted.list(workspace)).map(s => s.id)).toEqual([first.id, second.id]);
  }
  expect(loadSpy).toHaveBeenCalledTimes(1);

  // A new write that evicts `first` updates the cache in place without a disk reload.
  const third = await restarted.show({ ...input, caption: "rev 3" });
  expect((await restarted.listAll()).map(s => s.id)).toEqual([second.id, third.id]);
  expect((await restarted.list(workspace)).map(s => s.id)).toEqual([second.id, third.id]);
  expect((await restarted.get(third.id)).id).toBe(third.id);
  await expect(restarted.get(first.id)).rejects.toThrow("show_not_found");
  expect(loadSpy).toHaveBeenCalledTimes(1);

  // External deletion on disk changes directory stat and invalidates the cache.
  await rm(join(restarted.directory, `${second.id}.json`));
  expect((await restarted.listAll()).map(s => s.id)).toEqual([third.id]);
  expect(loadSpy).toHaveBeenCalledTimes(2);
  expect((await restarted.listAll()).map(s => s.id)).toEqual([third.id]);
  expect(loadSpy).toHaveBeenCalledTimes(2);

  // External addition on disk changes directory stat and is picked up automatically.
  const externalId = randomUUID();
  const canonicalWorkspace = await realpath(workspace);
  const externalShow: ScoutShow = {
    ...third,
    id: externalId,
    itemId: "external-item",
    supersedes: undefined,
    caption: "added externally",
    projectRoot: canonicalWorkspace,
    worktree: canonicalWorkspace,
    createdAt: third.createdAt + 10,
  };
  await writeFile(join(restarted.directory, `${externalId}.json`), JSON.stringify(externalShow), "utf8");
  expect((await restarted.listAll()).map(s => s.id)).toEqual([third.id, externalId]);
  expect((await restarted.list(workspace)).map(s => s.id)).toEqual([third.id, externalId]);
  expect(loadSpy).toHaveBeenCalledTimes(3);
  expect((await restarted.listAll()).map(s => s.id)).toEqual([third.id, externalId]);
  expect(loadSpy).toHaveBeenCalledTimes(3);
});
