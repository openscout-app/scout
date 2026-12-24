import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { InMemoryLinearCommentLedger, LinearAdapter, linearCommentFingerprint, linearRef, type LinearAdapterOptions } from "./linear-adapter.js";

type Call = { query: string; variables: Record<string, unknown>; authorization: string | null };
type Reply = Response | Error | (() => Response | Promise<Response>);

const issueNode = (id = "iss-1", overrides: Record<string, unknown> = {}) => ({
  id, identifier: "ENG-1", title: "Fix the bridge", url: `https://linear.app/acme/issue/${id}`, priority: 2,
  createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-02T10:00:00.000Z",
  state: { name: "In Progress", type: "started" }, assignee: { id: "user-1", name: "Operator" },
  team: { id: "team-1", key: "ENG", name: "Engineering" }, parent: null, ...overrides,
});
const commentNode = (id: string, createdAt: string, body = `comment ${id}`) => ({
  id, body, url: `https://linear.app/acme/comment/${id}`, createdAt, updatedAt: createdAt, parent: null, user: { id: "user-2", name: "Teammate" },
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fixture(replies: Reply[] = [], options: Partial<LinearAdapterOptions> = {}) {
  const calls: Call[] = [];
  let now = 1_000_000;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ query: body.query, variables: body.variables, authorization: new Headers(init.headers).get("authorization") });
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected request");
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? reply() : reply;
  }) as unknown as typeof fetch;
  const adapter = new LinearAdapter({ authorization: () => "lin_api_test", instance: "acme", fetch: fetchImpl, now: () => now, cacheTtlMs: 1_000, ledger: new InMemoryLinearCommentLedger(), ...options });
  return { adapter, calls, replies, advance: (ms: number) => { now += ms; } };
}
const issuesReply = (nodes = [issueNode()]) => json({ data: { issues: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });

test("pulls issues over GraphQL with the caller's authorization and caches them briefly", async () => {
  const f = fixture([issuesReply(), issuesReply(), issuesReply()]);
  const page = await f.adapter.listIssues({ teamId: "team-1" });
  expect(page).toEqual({ items: [expect.objectContaining({ id: "iss-1", identifier: "ENG-1", parentId: null })], next: null });
  expect(f.calls[0]).toMatchObject({ authorization: "lin_api_test", variables: { first: 50, filter: { team: { id: { eq: "team-1" } } } } });
  await f.adapter.listIssues({ teamId: "team-1" });
  expect(f.calls).toHaveLength(1);
  await f.adapter.listIssues({ teamId: "team-1", refresh: true });
  expect(f.calls).toHaveLength(2);
  f.advance(1_001);
  await f.adapter.listIssues({ teamId: "team-1" });
  expect(f.calls).toHaveLength(3);
});

test("evicts a failed read at once so the next read tries again", async () => {
  const f = fixture([new Error("socket hang up"), issuesReply()]);
  await expect(f.adapter.listIssues()).rejects.toMatchObject({ code: "linear_unreachable" });
  expect(f.adapter.cacheSize).toBe(0);
  expect(f.adapter.bridge()).toMatchObject({ state: "offline", stale: true, reason: "Linear could not be read." });
  await f.adapter.listIssues();
  expect(f.calls).toHaveLength(2);
  expect(f.adapter.bridge()).toMatchObject({ state: "current", stale: false, observedAt: 1_000_000 });
});

test("concurrent reads share one request", async () => {
  const f = fixture([issuesReply()]);
  const [a, b] = await Promise.all([f.adapter.listIssues(), f.adapter.listIssues()]);
  expect(a).toBe(b);
  expect(f.calls).toHaveLength(1);
});

test("bounds the cache by evicting the least recently used read", async () => {
  const f = fixture([json({ data: { issue: issueNode("a") } }), json({ data: { issue: issueNode("b") } }), json({ data: { issue: issueNode("c") } }), json({ data: { issue: issueNode("a") } })], { cacheMaxEntries: 2 });
  await f.adapter.getIssue("a");
  await f.adapter.getIssue("b");
  await f.adapter.getIssue("c");
  expect(f.adapter.cacheSize).toBe(2);
  await f.adapter.getIssue("c");
  expect(f.calls).toHaveLength(3);
  await f.adapter.getIssue("a");
  expect(f.calls).toHaveLength(4);
});

test("GraphQL errors and malformed replies fail the read without caching", async () => {
  const f = fixture([json({ errors: [{ message: "Authentication required" }] }), json({ data: { issues: { nodes: "nope" } } }), json({}, 503)]);
  await expect(f.adapter.listIssues()).rejects.toMatchObject({ code: "linear_graphql_error" });
  await expect(f.adapter.listIssues()).rejects.toMatchObject({ code: "linear_unexpected_reply" });
  await expect(f.adapter.listIssues()).rejects.toMatchObject({ code: "linear_http_error", status: 503 });
  expect(f.adapter.cacheSize).toBe(0);
});

test("projects an issue as an external coordination item with observed links and no invented state", async () => {
  const f = fixture([], { viewerId: "user-1" });
  const item = f.adapter.item({ ...issueFromNode(issueNode("iss-1", { parent: { id: "iss-0" } })) });
  expect(item).toMatchObject({
    ref: linearRef("acme", "issue", "iss-1"), source: "linear", reach: "outside", authority: "external", authorityNodeId: null,
    executionMode: null, title: "ENG-1 Fix the bridge", group: "yours", state: null, sourceState: "In Progress",
    acceptanceState: null, ownerId: null, nextMoveOwnerId: null, parentRef: linearRef("acme", "issue", "iss-0"),
    evidenceRefs: ["https://linear.app/acme/issue/iss-1"], actions: ["open", "read"], stale: false,
    updatedAt: Date.parse("2026-12-02T10:00:00.000Z"),
  });
  expect(item.externalRefs).toEqual([
    { provider: "linear", kind: "issue", id: "iss-1", key: "ENG-1", url: "https://linear.app/acme/issue/iss-1" },
    { provider: "linear", kind: "team", id: "team-1", key: "ENG" },
  ]);
  expect(item.version).toMatch(/^[\w-]{43}$/);
  expect(f.adapter.item(issueFromNode(issueNode("iss-2", { assignee: { id: "someone", name: "x" } }))).group).toBe("working");
  expect(f.adapter.item(issueFromNode(issueNode("iss-3", { state: { name: "Done", type: "completed" } }))).group).toBe("done");
  expect(f.adapter.item(issueFromNode(issueNode("iss-4", { state: { name: "Canceled", type: "canceled" } }))).group).toBe("done");
});

test("projects comments as a chat that carries refs but no bodies or sequence numbers", async () => {
  const f = fixture([json({ data: { issue: { comments: { nodes: [commentNode("c1", "2026-12-03T00:00:00.000Z", "SECRET_BODY_ONE"), commentNode("c2", "2026-12-04T00:00:00.000Z", "SECRET_BODY_TWO")], pageInfo: { hasNextPage: true, endCursor: "cur" } } } } })]);
  const page = await f.adapter.listComments("iss-1");
  expect(page.next).toBe("cur");
  expect(page.items[1]).toMatchObject({ id: "c2", issueId: "iss-1", body: "SECRET_BODY_TWO" });
  const chat = f.adapter.chat(issueFromNode(issueNode()), page.items);
  expect(chat).toMatchObject({ source: "linear", reach: "outside", authority: "external", readSeq: null, unread: null,
    lastMessageRef: linearRef("acme", "comment", "c2"), conversationId: linearRef("acme", "issue-comments", "iss-1"),
    updatedAt: Date.parse("2026-12-04T00:00:00.000Z") });
  expect(JSON.stringify(chat)).not.toContain("SECRET_BODY");
  expect(f.adapter.item(issueFromNode(issueNode())).chatRef).toBe(chat.conversationId);
});

test("confirms a comment once and replays the confirmed remote ID without posting again", async () => {
  const f = fixture([json({ data: { commentCreate: { success: true, comment: { id: "remote-1" } } } })]);
  const input = { operationKey: "op-1", issueId: "iss-1", parentCommentId: "c1", body: "Ship it" };
  const first = await f.adapter.postLinearComment(input);
  expect(first).toMatchObject({ outcome: "confirmed", remoteId: "remote-1", replayed: false });
  expect(f.calls[0]!.variables).toEqual({ input: { issueId: "iss-1", body: "Ship it", parentId: "c1" } });
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "confirmed", remoteId: "remote-1", replayed: true });
  expect(f.calls).toHaveLength(1);
  const entry = f.adapter.commentAttempt(linearCommentFingerprint(input))!;
  expect(entry).toEqual({ operationFingerprint: linearCommentFingerprint(input), targetIssueId: "iss-1", parentCommentId: "c1", outcome: "confirmed", confirmedRemoteId: "remote-1" });
  expect(JSON.stringify(entry)).not.toContain("Ship it");
});

test("never retries an ambiguous comment automatically", async () => {
  const timeout = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
  const f = fixture([timeout, json({ data: { commentCreate: { success: true, comment: { id: "remote-2" } } } })]);
  const input = { operationKey: "op-2", issueId: "iss-1", body: "Hello" };
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "unknown", replayed: false });
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "unknown", replayed: true });
  expect(f.calls).toHaveLength(1);

  const fingerprint = linearCommentFingerprint(input);
  expect(f.adapter.reconcileComment(fingerprint, { posted: true, remoteId: "remote-found" })).toMatchObject({ outcome: "confirmed", confirmedRemoteId: "remote-found" });
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "confirmed", remoteId: "remote-found", replayed: true });
  expect(() => f.adapter.reconcileComment(fingerprint, { posted: false })).toThrow(expect.objectContaining({ code: "linear_comment_conflict" }));
});

test("classifies comment replies: refusals fail and may retry, server errors stay unknown", async () => {
  const f = fixture([
    json({ errors: [{ message: "Argument Validation Error" }] }, 400),
    json({ errors: [{ message: "Variable $input is invalid" }] }),
    json({ data: { commentCreate: { success: false, comment: null } } }),
    json({ data: { commentCreate: { success: true, comment: { id: "remote-3" } } } }),
    json({}, 502),
    json({ data: { commentCreate: null }, errors: [{ message: "Internal error" }] }),
  ]);
  const input = { operationKey: "op-3", issueId: "iss-1", body: "Retry me" };
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "failed" });
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "failed" });
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "failed" });
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "confirmed", remoteId: "remote-3" });
  expect(await f.adapter.postLinearComment({ ...input, operationKey: "op-4" })).toMatchObject({ outcome: "unknown" });
  expect(await f.adapter.postLinearComment({ ...input, operationKey: "op-5" })).toMatchObject({ outcome: "unknown" });
  expect(f.calls).toHaveLength(6);
});

test("a confirmed comment invalidates cached reads", async () => {
  const f = fixture([issuesReply(), json({ data: { commentCreate: { success: true, comment: { id: "remote-4" } } } }), issuesReply()]);
  await f.adapter.listIssues();
  await f.adapter.postLinearComment({ operationKey: "op-6", issueId: "iss-1", body: "Hi" });
  await f.adapter.listIssues();
  expect(f.calls).toHaveLength(3);
});

test("the ledger is bounded and never evicts an unresolved attempt", async () => {
  const ledger = new InMemoryLinearCommentLedger(2);
  const f = fixture([new Error("reset"), new Error("reset"), json({ data: { commentCreate: { success: true, comment: { id: "r" } } } })], { ledger });
  await f.adapter.postLinearComment({ operationKey: "a", issueId: "iss-1", body: "x" });
  await f.adapter.postLinearComment({ operationKey: "b", issueId: "iss-1", body: "x" });
  await expect(f.adapter.postLinearComment({ operationKey: "c", issueId: "iss-1", body: "x" })).rejects.toMatchObject({ code: "linear_comment_ledger_full" });
  expect(f.calls).toHaveLength(2);

  f.adapter.reconcileComment(linearCommentFingerprint({ operationKey: "a", issueId: "iss-1", body: "x" }), { posted: false });
  expect(await f.adapter.postLinearComment({ operationKey: "c", issueId: "iss-1", body: "x" })).toMatchObject({ outcome: "confirmed" });
  expect(ledger.size).toBe(2);
  expect(ledger.get(linearCommentFingerprint({ operationKey: "b", issueId: "iss-1", body: "x" }))?.outcome).toBe("unknown");
});

test("rejects a comment without an operation key, issue or body", async () => {
  const f = fixture();
  await expect(f.adapter.postLinearComment({ operationKey: "", issueId: "iss-1", body: "x" })).rejects.toMatchObject({ code: "invalid_linear_comment" });
  await expect(f.adapter.postLinearComment({ operationKey: "k", issueId: "iss-1", body: "  " })).rejects.toMatchObject({ code: "invalid_linear_comment" });
  expect(f.calls).toHaveLength(0);
});

function issueFromNode(node: ReturnType<typeof issueNode>) {
  return {
    id: node.id, identifier: node.identifier, title: node.title, url: node.url, priority: node.priority, createdAt: node.createdAt,
    updatedAt: node.updatedAt, state: node.state as { name: string; type: string }, assignee: node.assignee as { id: string; name: string },
    team: node.team, parentId: (node.parent as { id: string } | null)?.id ?? null,
  };
}

test("credential failures never send or poison retries; external diagnostics stay private", async () => {
  const secret = "Authorization: Bearer raw-secret token=lin_api_private";
  let credential = "";
  const f = fixture([new Error(secret), json({ errors: [{ message: secret }] })], {
    authorization: () => { if (!credential) throw new Error(secret); return credential; },
  });
  const input = { operationKey: "event", issueId: "i", body: "hello" };
  for (credential of ["", " ", "Bearer ", "Bearer token\nextra", "not-a-key"]) {
    expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "failed", reason: "Linear credentials are missing or invalid." });
  }
  expect(f.calls).toHaveLength(0);
  credential = "Bearer valid";
  expect(await f.adapter.postLinearComment(input)).toMatchObject({ outcome: "unknown", reason: "Linear request failed." });
  await expect(f.adapter.listIssues()).rejects.toMatchObject({ message: "Linear refused the query." });
  expect(f.adapter.bridge().reason).toBe("Linear refused the query.");
});

test("SQLite claims survive restart and prevent key reuse even with edited text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "linear-ledger-"));
  try {
    const options = { ledger: undefined, ledgerPath: join(dir, "ledger.db") };
    const input = { operationKey: "event", issueId: "i", body: "hello" };
    const first = fixture([json({}, 401), json({ data: { commentCreate: { success: true, comment: { id: "r" } } } }), new Error("reset")], options);
    const pending = first.adapter.postLinearComment(input);
    expect((await fixture([], options).adapter.postLinearComment(input)).outcome).toBe("in_flight");
    expect((await pending).outcome).toBe("failed");
    expect((await first.adapter.postLinearComment(input)).outcome).toBe("confirmed");
    const ambiguous = { ...input, operationKey: "other" };
    expect((await first.adapter.postLinearComment(ambiguous)).outcome).toBe("unknown");
    const restarted = fixture([], options);
    expect(await restarted.adapter.postLinearComment(input)).toMatchObject({ outcome: "confirmed", replayed: true, remoteId: "r" });
    expect(await restarted.adapter.postLinearComment(ambiguous)).toMatchObject({ outcome: "unknown", replayed: true });
    await expect(restarted.adapter.postLinearComment({ ...input, body: "changed" })).rejects.toMatchObject({ code: "linear_comment_conflict" });
    expect(restarted.calls).toHaveLength(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
