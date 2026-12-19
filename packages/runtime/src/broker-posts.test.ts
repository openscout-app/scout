import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { AgentEndpoint, ScoutShow } from "@openscout/protocol";
import { BrokerShowStore } from "./broker-show-store.js";
import { BrokerPostStore } from "./broker-post-store.js";
import { handlePostRoute, listPosts, resolveCallerSession, type PostHttpDeps } from "./broker-posts-http.js";
import { handleShowRoute } from "./broker-shows-http.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

const endpoint = (agentId: string, sessionId: string, metadata: Record<string, unknown> = {}, harness = "claude") =>
  ({ id: `endpoint.${sessionId}`, agentId, nodeId: "node-test", harness, transport: "tmux", state: "idle", sessionId, metadata }) as unknown as AgentEndpoint;

async function fixture(endpoints: Record<string, AgentEndpoint> = {}, records = 100) {
  const dir = await mkdtemp(join(tmpdir(), "scout-posts-")); dirs.push(dir);
  const workspace = join(dir, "workspace"); await mkdir(workspace);
  const shows = new BrokerShowStore(join(dir, "shows"), "node-test");
  const store = new BrokerPostStore(join(dir, "posts"), "node-test", { records });
  const deps: PostHttpDeps = { store, shows, snapshot: () => ({ agents: {}, endpoints }), authorName: ({ agentId }) => `name of ${agentId}` };
  return { dir, workspace, shows, store, deps };
}

async function http(deps: PostHttpDeps, path: string, options: { method?: string; body?: unknown; origin?: string; remote?: boolean } = {}, route = handlePostRoute) {
  const req = new EventEmitter() as EventEmitter & RuntimeHttpRequestLike;
  Object.assign(req, { method: options.method || "GET", headers: { "content-type": "application/json", ...(options.origin ? { origin: options.origin } : {}) }, transportContext: { transport: options.remote ? "remote" : "loopback" }, resume() {}, destroy() {} });
  const res = new EventEmitter() as EventEmitter & RuntimeHttpResponseLike;
  let status = 0; const chunks: Buffer[] = [];
  Object.assign(res, { writeHead(code: number) { status = code; }, write(chunk: string | Buffer) { chunks.push(Buffer.from(chunk)); return true; }, end(chunk?: string | Buffer) { if (chunk) chunks.push(Buffer.from(chunk)); }, getHeader() { return undefined; } });
  const pending = route(req, res, new URL(path, "http://localhost"), deps as never);
  if (options.body) { req.emit("data", Buffer.from(JSON.stringify(options.body))); req.emit("end"); }
  await pending;
  return { status, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") };
}

test("a native harness id matches the endpoint that stores it under any session key", () => {
  // Endpoints keep the harness id as externalSessionId, threadId or observedSessionId, never harnessSessionId.
  const endpoints = { a: endpoint("agent-a", "session-scout-a", { externalSessionId: "native-a" }), b: endpoint("agent-a", "session-scout-b", { threadId: "native-b" }, "codex") };
  const snapshot = { endpoints };
  expect(resolveCallerSession(snapshot, { actorId: "agent-a", currentDirectory: "/", metadata: { sessionId: "native-a", harness: "claude" } }, "show").endpoint?.id).toBe("endpoint.session-scout-a");
  expect(resolveCallerSession(snapshot, { actorId: "agent-a", currentDirectory: "/", metadata: { sessionId: "native-b" } }, "show")).toMatchObject({ sessionId: "native-b", harness: "codex" });
  // A session the runtime has not recorded yet is the caller's own word, not a mismatch.
  expect(resolveCallerSession(snapshot, { actorId: "agent-a", currentDirectory: "/", metadata: { sessionId: "native-new", harness: "claude" } }, "show")).toEqual({ sessionId: "native-new", harness: "claude" });
  expect(() => resolveCallerSession({ endpoints: { ...endpoints, c: endpoint("agent-c", "session-c", { externalSessionId: "native-c" }) } }, { actorId: "agent-a", currentDirectory: "/", metadata: { sessionId: "native-c" } }, "post")).toThrow("post_session_mismatch_check_caller");
  expect(() => resolveCallerSession(snapshot, { actorId: "agent-a", currentDirectory: "/", metadata: { sessionId: "native-a", harness: "codex" } }, "show")).toThrow("show_harness_mismatch_check_caller");
});

test("show accepts a caller whose native id lives in endpoint metadata", async () => {
  const { workspace, shows } = await fixture();
  await writeFile(join(workspace, "shot.png"), "png");
  const deps = { store: shows, snapshot: () => ({ agents: {}, endpoints: { a: endpoint("agent-a", "session-scout-a", { externalSessionId: "native-a" }) } }) };
  const created = await http(deps as never, "/v1/shows", { method: "POST", body: { path: "shot.png", caller: { actorId: "agent-a", currentDirectory: workspace, metadata: { sessionId: "native-a", harness: "claude" } } } }, handleShowRoute as never);
  expect(created.status).toBe(201);
  expect(created.body.show).toMatchObject({ agentId: "agent-a", sessionId: "native-a", harness: "claude" });
});

test("posts text with links and a file, keeps the author, and survives restart", async () => {
  const { dir, workspace, deps } = await fixture({ a: endpoint("agent-a", "session-scout-a", { externalSessionId: "native-a" }) });
  await writeFile(join(workspace, "shot.png"), "png");
  const caller = { actorId: "agent-a", currentDirectory: workspace, metadata: { sessionId: "native-a", harness: "claude" } };
  const text = await http(deps, "/v1/posts", { method: "POST", body: { text: "  Found the stall: the cache never expires.  ", links: [{ url: "https://example.test/pr/1", title: "PR" }], caller } });
  expect(text.status).toBe(201);
  expect(text.body.post).toMatchObject({ source: "post", text: "Found the stall: the cache never expires.", links: [{ url: "https://example.test/pr/1", title: "PR" }], author: { agentId: "agent-a", sessionId: "native-a", harness: "claude", name: "name of agent-a", nodeId: "node-test" }, project: "workspace" });
  const withFile = await http(deps, "/v1/posts", { method: "POST", body: { text: "The new header", file: "shot.png", milestone: true, caller } });
  expect(withFile.body.post).toMatchObject({ milestone: true, file: { kind: "image", mediaType: "image/png", name: "shot.png" } });
  // The file is a show too, so the Canvas keeps working; the list folds it into the post.
  expect(await deps.shows!.list(workspace)).toHaveLength(1);
  // A carried file remains attached to the explicit post, even off the gallery.
  await deps.shows!.setRemoved(withFile.body.post.file.showId, true);
  expect(await deps.shows!.list(workspace)).toEqual([]);
  const listed = await http(deps, "/v1/posts");
  expect(listed.body.posts[1].file).toEqual(withFile.body.post.file);
  expect(listed.body.posts.map((p: { id: string }) => p.id)).toEqual([text.body.post.id, withFile.body.post.id]);
  const restarted = new BrokerPostStore(join(dir, "posts"), "node-test");
  expect((await restarted.list()).map(p => p.id)).toEqual([text.body.post.id, withFile.body.post.id]);
  expect(await restarted.list(text.body.post.createdAt)).toHaveLength(1);
});

test("a show no post carries reads as a post, with since and limit", async () => {
  const { workspace, shows, deps } = await fixture();
  await writeFile(join(workspace, "clip.mp4"), "mp4");
  const show = await shows.show({ path: "clip.mp4", caption: "The flow works", currentDirectory: workspace, agentId: "agent-b", harness: "codex" });
  const posted = await http(deps, "/v1/posts", { method: "POST", body: { text: "Later", caller: { actorId: "agent-b", currentDirectory: workspace } } });
  const listed = await http(deps, "/v1/posts");
  expect(listed.body.posts[0]).toMatchObject({ id: show.id, source: "show", text: "The flow works", author: { agentId: "agent-b", harness: "codex", name: "name of agent-b" }, file: { showId: show.id, kind: "video" } });
  expect((await http(deps, "/v1/posts?limit=1")).body.posts.map((p: { id: string }) => p.id)).toEqual([posted.body.post.id]);
  expect((await http(deps, `/v1/posts?since=${show.createdAt}`)).body.posts).toHaveLength(1);
  expect((await http(deps, "/v1/posts?limit=0")).status).toBe(400);
  await shows.setRemoved(show.id, true);
  expect((await http(deps, "/v1/posts")).body.posts).toEqual([posted.body.post]);
  await shows.setRemoved(show.id, false);
  expect((await http(deps, "/v1/posts")).body.posts).toEqual(listed.body.posts);
});

test("refuses remote, browser-origin, empty, oversized and non-http posts", async () => {
  const { workspace, deps } = await fixture();
  const caller = { actorId: "agent-a", currentDirectory: workspace };
  expect((await http(deps, "/v1/posts", { remote: true })).status).toBe(403);
  expect((await http(deps, "/v1/posts", { method: "POST", origin: "https://example.test", body: { text: "x", caller } })).status).toBe(403);
  expect((await http(deps, "/v1/posts", { method: "POST", body: { text: "   ", caller } })).body.error).toBe("post_text_required");
  expect((await http(deps, "/v1/posts", { method: "POST", body: { text: "x".repeat(2001), caller } })).body.error).toBe("invalid_post_request");
  expect((await http(deps, "/v1/posts", { method: "POST", body: { text: "x", links: [{ url: "file:///etc/passwd" }], caller } })).body.error).toBe("post_link_must_be_http");
  await writeFile(join(workspace, ".env"), "SECRET=1");
  const forbidden = await http(deps, "/v1/posts", { method: "POST", body: { text: "x", file: ".env", caller } });
  expect(forbidden.body.error).toBe("show_path_forbidden");
  expect(forbidden.body.detail).toContain('".env"');
  expect(await deps.store!.list()).toEqual([]);
});

test("keeps the newest records past the cap and recovers from a torn line", async () => {
  const { dir, workspace, store } = await fixture({}, 2);
  const author = { agentId: "agent-a" };
  const first = await store.post({ text: "one", currentDirectory: workspace, author });
  await store.post({ text: "two", currentDirectory: workspace, author });
  await store.post({ text: "three", currentDirectory: workspace, author });
  expect((await store.list()).map(p => p.text)).toEqual(["two", "three"]);
  expect((await store.list()).some(p => p.id === first.id)).toBe(false);
  await appendFile(join(dir, "posts", "posts.jsonl"), '{"id":"torn');
  const restarted = new BrokerPostStore(join(dir, "posts"), "node-test", { records: 10 });
  expect((await restarted.list()).map(p => p.text)).toEqual(["two", "three"]);
  await restarted.post({ text: "four", currentDirectory: workspace, author });
  expect((await new BrokerPostStore(join(dir, "posts"), "node-test").list()).map(p => p.text)).toEqual(["two", "three", "four"]);
});

test("a refused post that carries a file stores no show", async () => {
  const { workspace, deps } = await fixture();
  await writeFile(join(workspace, "shot.png"), "png");
  const caller = { actorId: "agent-a", currentDirectory: workspace };
  const badLink = await http(deps, "/v1/posts", { method: "POST", body: { text: "The header", file: "shot.png", links: [{ url: "ftp://example.test/file" }], caller } });
  expect(badLink).toMatchObject({ status: 400, body: { error: "post_link_must_be_http" } });
  const blank = await http(deps, "/v1/posts", { method: "POST", body: { text: " \n\t ", file: "shot.png", caller } });
  expect(blank).toMatchObject({ status: 400, body: { error: "post_text_required" } });
  expect(await deps.shows!.listAll()).toEqual([]);
  expect((await http(deps, "/v1/posts")).body.posts).toEqual([]);
  // The corrected retry stores exactly one show, carried by its post.
  expect((await http(deps, "/v1/posts", { method: "POST", body: { text: "The header", file: "shot.png", caller } })).status).toBe(201);
  expect(await deps.shows!.listAll()).toHaveLength(1);
  expect((await http(deps, "/v1/posts")).body.posts.map((p: { source: string }) => p.source)).toEqual(["post"]);
});

test("refuses the same message repeated past the limit and says why", async () => {
  const { workspace, deps } = await fixture();
  const caller = { actorId: "agent-a", currentDirectory: workspace };
  const send = (body: Record<string, unknown>, who = caller) => http(deps, "/v1/posts", { method: "POST", body: { ...body, caller: who } });
  for (const text of ["Build is green", "  build IS   green ", "Build is green"]) expect((await send({ text })).status).toBe(201);
  const repeated = await send({ text: "Build is green" });
  expect(repeated.status).toBe(429);
  expect(repeated.body.error).toBe("post_repeated");
  expect(repeated.body.detail).toContain("already posted this message 3 times in the last 60 minutes");
  // A milestone flag does not launder a repeat.
  expect((await send({ text: "Build is green", milestone: true })).body.error).toBe("post_repeated");
  // A different link, another agent, or new text is a different message.
  expect((await send({ text: "Build is green", links: [{ url: "https://example.test/run/2" }] })).status).toBe(201);
  expect((await send({ text: "Build is green" }, { actorId: "agent-b", currentDirectory: workspace })).status).toBe(201);
  expect((await send({ text: "Build is red" })).status).toBe(201);
  expect(await deps.store!.list()).toHaveLength(6);
});

test("the same text with the same file repeats; with another file it does not", async () => {
  const { workspace, deps } = await fixture();
  await writeFile(join(workspace, "a.png"), "a");
  await writeFile(join(workspace, "b.png"), "b");
  const caller = { actorId: "agent-a", currentDirectory: workspace };
  const send = (file?: string) => http(deps, "/v1/posts", { method: "POST", body: { text: "New screenshot", ...(file ? { file } : {}), caller } });
  for (let i = 0; i < 3; i++) expect((await send("a.png")).status).toBe(201);
  expect((await send("a.png")).body.error).toBe("post_repeated");
  expect((await send("b.png")).status).toBe(201);
  expect((await send()).status).toBe(201);
  // The refused copy left no show behind.
  expect(await deps.shows!.listAll()).toHaveLength(4);
});

test("distinct posts are never capped, milestones included", async () => {
  const { workspace, store } = await fixture({}, 1000);
  const author = { agentId: "agent-a" };
  for (let i = 0; i < 20; i++) await store.post({ text: `Step ${i} shipped`, milestone: i % 2 === 0, currentDirectory: workspace, author });
  expect(await store.list()).toHaveLength(20);
}, 30_000);

test("a repeat outside the window goes through", async () => {
  const { dir, workspace } = await fixture();
  const store = new BrokerPostStore(join(dir, "short"), "node-test", { records: 100, repeatMax: 1, repeatWindowMs: 50 });
  const author = { agentId: "agent-a" };
  await store.post({ text: "Same", currentDirectory: workspace, author });
  await expect(store.post({ text: "Same", currentDirectory: workspace, author })).rejects.toThrow("post_repeated");
  await new Promise(resolve => setTimeout(resolve, 80));
  expect((await store.post({ text: "Same", currentDirectory: workspace, author })).text).toBe("Same");
});

test("listPosts slices before naming shows and indexes endpoints once across 500 shows and 2,000 endpoints", async () => {
  const { dir, workspace, shows, store } = await fixture({}, 100);
  await mkdir(shows.directory, { recursive: true });
  const baseTime = 1_700_000_000_000;
  const seededShows: ScoutShow[] = [];
  for (let i = 0; i < 500; i++) {
    const id = randomUUID();
    const record: ScoutShow = {
      id,
      itemId: `item-${i}`,
      agentId: `agent-${i}`,
      sessionId: `native-${i}`,
      harness: "claude",
      nodeId: "node-test",
      projectRoot: workspace,
      worktree: workspace,
      sourcePath: join(workspace, `shot-${i}.png`),
      kind: "image",
      mediaType: "image/png",
      byteSize: 42,
      sha256: "0".repeat(64),
      caption: `Show ${i}`,
      createdAt: baseTime + i * 10,
    };
    seededShows.push(record);
    await writeFile(join(shows.directory, `${id}.json`), JSON.stringify(record), "utf8");
  }

  // Carry one of the newest shows (index 495) inside a post and add one plain post near the tail.
  const carriedShow = seededShows[495]!;
  const carriedPostId = randomUUID();
  const plainPostId = randomUUID();
  await mkdir(store.directory, { recursive: true });
  await writeFile(
    join(store.directory, "posts.jsonl"),
    [
      JSON.stringify({
        id: carriedPostId,
        source: "post",
        author: { agentId: "agent-495", sessionId: "native-495", harness: "claude", name: "Carried Author", nodeId: "node-test" },
        projectRoot: workspace,
        project: "workspace",
        worktree: workspace,
        text: "Post carrying show 495",
        file: { showId: carriedShow.id, kind: "image", mediaType: "image/png", byteSize: 42, name: "shot-495.png" },
        createdAt: baseTime + 495 * 10 + 5,
      }),
      JSON.stringify({
        id: plainPostId,
        source: "post",
        author: { agentId: "agent-plain", nodeId: "node-test" },
        projectRoot: workspace,
        project: "workspace",
        worktree: workspace,
        text: "Plain tail post",
        createdAt: baseTime + 499 * 10 + 5,
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const endpoints: Record<string, AgentEndpoint> = {};
  for (let i = 0; i < 2000; i++) {
    endpoints[`ep-${i}`] = endpoint(`agent-${i}`, `scout-session-${i}`, { externalSessionId: `native-${i}` });
  }

  // Warm the show store cache so the timing assertion covers listPosts itself.
  expect(await shows.listAll(0)).toHaveLength(500);

  let authorNameCalls = 0;
  let createAuthorNameCalls = 0;
  let snapshotCalls = 0;
  const matchedEndpoints = new Map<string, string | undefined>();
  const deps: PostHttpDeps = {
    store,
    shows,
    snapshot: () => {
      snapshotCalls += 1;
      return { agents: {}, endpoints };
    },
    createAuthorName: () => {
      createAuthorNameCalls += 1;
      return ({ agentId, endpoint: matched }) => {
        authorNameCalls += 1;
        matchedEndpoints.set(agentId, matched?.id);
        return `named:${agentId}`;
      };
    },
  };

  const startedAt = performance.now();
  const page = await listPosts(deps, 0, 20);
  const elapsedMs = performance.now() - startedAt;

  expect(page).toHaveLength(20);
  expect(authorNameCalls).toBeLessThanOrEqual(20);
  // 20 items total: 1 plain post + 1 carried-show post + 18 uncarried shows.
  expect(authorNameCalls).toBe(18);
  expect(createAuthorNameCalls).toBe(1);
  expect(snapshotCalls).toBe(1);
  expect(elapsedMs).toBeLessThan(50);

  // Carried show is folded into its post, never emitted twice as a show.
  expect(page.some(item => item.id === carriedShow.id)).toBe(false);
  expect(page.some(item => item.id === carriedPostId && item.source === "post")).toBe(true);
  expect(page.at(-1)?.id).toBe(plainPostId);

  // Exact oldest-first ordering parity across the newest 20 items.
  const expectedIds = [
    ...seededShows.slice(481).filter(s => s.id !== carriedShow.id).map(s => ({ id: s.id, createdAt: s.createdAt })),
    { id: carriedPostId, createdAt: baseTime + 495 * 10 + 5 },
    { id: plainPostId, createdAt: baseTime + 499 * 10 + 5 },
  ]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .slice(-20)
    .map(item => item.id);
  expect(page.map(item => item.id)).toEqual(expectedIds);

  // Every selected show received its matching endpoint.
  for (const item of page) {
    if (item.source === "show") {
      expect(item.author.name).toBe(`named:${item.author.agentId}`);
      const index = item.author.agentId.replace("agent-", "");
      expect(matchedEndpoints.get(item.author.agentId)).toBe(`endpoint.scout-session-${index}`);
    }
  }

  // A page containing only plain posts skips snapshot and author naming completely.
  authorNameCalls = 0;
  createAuthorNameCalls = 0;
  snapshotCalls = 0;
  const tailOnly = await listPosts(deps, baseTime + 499 * 10, 20);
  expect(tailOnly.map(item => item.id)).toEqual([plainPostId]);
  expect(authorNameCalls).toBe(0);
  expect(createAuthorNameCalls).toBe(0);
  expect(snapshotCalls).toBe(0);
});
