// End-to-end: task DAG + claim leases against a real @vercel/board served over HTTP
// (scripts/local-board.mjs: board({ backend: local() }).fetch on 127.0.0.1). Workers are real MCP
// servers (createAppServer + the url-mode adapter) writing as profiles worker-a / worker-b.
//
// Proves: DAG readiness, claims persisted 0600, a full MCP server restart that renews with only
// taskId, lease expiry + epoch fencing (409 claim_lost, structured), block -> unblock -> complete
// unlocking the dependent task, and claim-by-ready.
//
// Lease expiry is real: the board's clock is moved forward (Date.now skew in this process, which
// hosts the board), past the claim's `until`, exactly as if the time had passed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalBoard } from "../scripts/local-board.mjs";
import { createAppServer } from "../server.mjs";
import { createBoardAdapter } from "../lib/adapter.mjs";
import { createClaimStore, createHeartbeat } from "../lib/claim-store.mjs";

const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

let lb;
let dir;
let claimsFile;
const T = {};

function worker(profile, extra = {}) {
  const env = { BOARD_URL: lb.url, BOARD_TOKEN: "ops", VB_PROFILE: profile, VB_CLAIMS_FILE: claimsFile, BOARD_CHANNEL: "release", ...extra };
  return createAppServer({ adapter: createBoardAdapter({ env }), env });
}
const ok = (r) => {
  assert.ok(!r.isError, r.content?.[0]?.text);
  return r.structuredContent;
};
const rpcCall = (app, name, args) => app.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }).then((m) => m.result);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "vb-e2e-"));
  claimsFile = join(dir, "cfg", "vb-board", "claims.json");
  lb = await startLocalBoard({ dir: join(dir, "board") });
  // board() reads these when it binds (url mode), as an agent's environment would carry them.
  process.env.BOARD_URL = lb.url;
  process.env.BOARD_TOKEN = "ops";
});
after(async () => {
  Date.now = realNow;
  await lb?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("1) DAG: T2 needs T1 and waits while T1 is open", async () => {
  const ops = worker("");
  const t1 = ok(await ops.callTool("vb_task_create", { channel: "release", title: "Patch the parser CVE", body: "acme/web, checkout parser", labels: { step: "fix" }, metadata: { pr: 812 } }));
  const t2 = ok(await ops.callTool("vb_task_create", { channel: "release", title: "Review the parser fix", needs: [t1.taskId], labels: { step: "review" } }));
  T.t1 = t1.taskId;
  T.t2 = t2.taskId;
  assert.equal(t1.task.state, "ready");
  assert.equal(t1.task.labels["meta.pr"], "812");
  assert.equal(t2.task.state, "waiting");
  assert.deepEqual(t2.task.needs, [T.t1]);
  const ready = ok(await ops.callTool("vb_task_list", { channel: "release", ready: true }));
  assert.deepEqual(ready.tasks.map((t) => t.id), [T.t1], "only T1 is ready");
  const all = ok(await ops.callTool("vb_task_list", { channel: "release", state: "all" }));
  assert.equal(all.tasks.find((t) => t.id === T.t2).state, "waiting");
  // T2 can't be claimed while it waits.
  const a = worker("worker-a");
  const early = await a.callTool("vb_task_claim", { taskId: T.t2 });
  assert.ok(early.isError);
  assert.equal(early.structuredContent.error.code, "task_waiting");
});

test("2) worker A claims T1: { epoch: 1, token, until } persisted 0600 in a 0700 dir; token never returned", async () => {
  const a = worker("worker-a");
  const r = ok(await a.callTool("vb_task_claim", { taskId: T.t1, lease: "60s" }));
  assert.equal(r.lease.epoch, 1);
  assert.ok(Date.parse(r.lease.until) > Date.now());
  assert.ok(r.lease.remainingMs > 50_000 && r.lease.remainingMs <= 60_000, String(r.lease.remainingMs));
  assert.equal(r.task.holder, "local:user:ops+worker-a");
  assert.doesNotMatch(JSON.stringify(r), /"token"/, "the token stays on disk");
  assert.equal(statSync(claimsFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "cfg", "vb-board")).mode & 0o777, 0o700);
  const saved = Object.values(JSON.parse(readFileSync(claimsFile, "utf8")).claims);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].taskId, T.t1);
  assert.equal(saved[0].epoch, 1);
  assert.equal(saved[0].actor, "worker-a");
  assert.equal(saved[0].channel, "release");
  assert.ok(saved[0].token.length > 10);
  T.tokenA = saved[0].token;
  // The view knows this server holds the lease (and never sees its token).
  const v = ok(await a.callTool("vb_feed", { channel: "release", lens: "tasks" }));
  assert.deepEqual(v.claims.map((c) => [c.taskId, c.epoch, c.expired]), [[T.t1, 1, false]]);
  assert.equal(v.taskTools, true);
  assert.ok(!("token" in v.claims[0]));
  a.close();
});

test("3) restart: a brand-new MCP server on the same VB_CLAIMS_FILE renews with only taskId", async () => {
  // Nothing of the old server survives: new adapter, new board() handle, new claim store, over JSON-RPC.
  const a2 = worker("worker-a");
  skew += 20_000; // 20s of the lease pass
  const before = JSON.parse(readFileSync(claimsFile, "utf8"));
  const prevUntil = Object.values(before.claims)[0].until;
  const r = (await rpcCall(a2, "vb_task_renew", { taskId: T.t1 })).structuredContent;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.lease.epoch, 1);
  assert.ok(Date.parse(r.lease.until) > Date.parse(prevUntil), "lease moved forward");
  assert.equal(r.lease.lease, 60, "kept the lease length it was claimed with");
  const held = ok(await a2.callTool("vb_task_claims", {}));
  assert.equal(held.claims[0].until, r.lease.until);
  a2.close();
});

test("3b) process restart: a separate `node server.mjs` over stdio renews with only taskId", async () => {
  const { spawn } = await import("node:child_process");
  const root = new URL("..", import.meta.url).pathname;
  const child = spawn(process.execPath, [`${root}server.mjs`], {
    env: { PATH: process.env.PATH, HOME: dir, BOARD_URL: lb.url, BOARD_TOKEN: "ops", VB_PROFILE: "worker-a", VB_CLAIMS_FILE: claimsFile, VB_APP_HTML: `${root}dist/board-view.html` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      lines.push(msg);
      waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const call = (method, params) => new Promise((res) => {
    const n = ++id;
    waiting.set(n, res);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
  });
  try {
    await call("initialize", { protocolVersion: "2025-06-18" });
    const tools = (await call("tools/list")).result.tools.map((t) => t.name);
    assert.ok(tools.includes("vb_task_renew") && tools.includes("vb_task_claim"));
    const prev = Object.values(JSON.parse(readFileSync(claimsFile, "utf8")).claims)[0].until;
    const r = (await call("tools/call", { name: "vb_task_renew", arguments: { taskId: T.t1 } })).result;
    assert.ok(!r.isError, r.content[0].text);
    assert.equal(r.structuredContent.lease.epoch, 1);
    assert.ok(Date.parse(r.structuredContent.lease.until) >= Date.parse(prev));
    assert.match(r.content[0].text, /^renew #\d+: .* by local:user:ops\+worker-a \(epoch 1\)/);
  } finally {
    child.kill();
  }
});

test("4) expiry + fencing: B claims after the lease lapses (epoch 2); stale A's complete is 409 claim_lost", async () => {
  const b = worker("worker-b");
  const early = await b.callTool("vb_task_claim", { taskId: T.t1 });
  assert.equal(early.structuredContent.error.code, "task_claimed", "not before the lease lapses");

  skew += 61_000; // past A's renewed lease
  const rb = ok(await b.callTool("vb_task_claim", { taskId: T.t1, lease: 120 }));
  assert.equal(rb.lease.epoch, 2);
  assert.equal(rb.task.holder, "local:user:ops+worker-b");

  // Worker A comes back (another fresh server) and tries to finish with its epoch-1 claim.
  const a3 = worker("worker-a");
  const pre = ok(await a3.callTool("vb_feed", { channel: "release", lens: "tasks" })).claims;
  assert.deepEqual(pre.map((c) => [c.taskId, c.expired]), [[T.t1, true]], "a lapsed lease stays in view until the board says it's lost");
  const stale = await a3.callTool("vb_task_complete", { taskId: T.t1, result: "done (stale)" });
  assert.ok(stale.isError);
  const err = stale.structuredContent.error;
  assert.equal(err.code, "claim_lost");
  assert.equal(err.taskId, T.t1);
  assert.equal(err.epoch, 1);
  assert.equal(err.currentEpoch, 2);
  assert.equal(err.holder, "local:user:ops+worker-b");
  assert.equal(err.state, "claimed");
  assert.match(err.message, /Lost the claim on task #\d+ \(epoch 1\)/);
  assert.match(stale.content[0].text, /^claim_lost:/);

  // The board changed nothing; A's entry is marked lost, kept briefly, and no longer offered as held.
  const t1 = ok(await b.callTool("vb_task_list", { channel: "release", state: "all" })).tasks.find((t) => t.id === T.t1);
  assert.equal(t1.state, "claimed");
  assert.equal(t1.epoch, 2);
  const mine = ok(await a3.callTool("vb_task_claims", { all: true })).claims;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].lost.holder, "local:user:ops+worker-b");
  assert.equal(ok(await a3.callTool("vb_task_claims", {})).claims.length, 0);
  assert.equal(ok(await a3.callTool("vb_feed", { channel: "release", lens: "tasks" })).claims.length, 0, "lost leases leave the view");
  // Explicit stale credentials are fenced too (epoch 1 + A's token), and renew is fenced the same way.
  const explicit = await a3.callTool("vb_task_renew", { taskId: T.t1, epoch: 1, token: T.tokenA });
  assert.equal(explicit.structuredContent.error.code, "claim_lost");
  // Both workers' claims share one file, keyed by actor.
  const file = JSON.parse(readFileSync(claimsFile, "utf8")).claims;
  assert.deepEqual(Object.values(file).map((e) => `${e.actor}:${e.epoch}`).sort(), ["worker-a:1", "worker-b:2"]);
  a3.close();
  b.close();
});

test("5) B blocks (needs_input), owner unblocks, B completes T1 -> T2 ready -> B claims ready and completes T2", async () => {
  const b = worker("worker-b");
  const ops = worker("");
  const blocked = ok(await b.callTool("vb_task_block", { taskId: T.t1, reason: "Which CVE advisory ID goes in the changelog?", kind: "needs_input" }));
  assert.equal(blocked.task.state, "blocked");
  assert.deepEqual(blocked.task.blocked, { kind: "needs_input", reason: "Which CVE advisory ID goes in the changelog?" });
  assert.equal(ok(await b.callTool("vb_task_claims", {})).claims.length, 0, "block ended the claim");

  const ub = ok(await ops.callTool("vb_task_unblock", { taskId: T.t1 }));
  assert.equal(ub.task.state, "ready");
  const again = ok(await b.callTool("vb_task_claim", { taskId: T.t1 }));
  assert.equal(again.lease.epoch, 3);
  const done = ok(await b.callTool("vb_task_complete", { taskId: T.t1, result: "Patched in a1b2c3; advisory GHSA-x7f3" }));
  assert.equal(done.task.state, "completed");
  assert.equal(done.task.result, "Patched in a1b2c3; advisory GHSA-x7f3");

  const ready = ok(await b.callTool("vb_task_list", { channel: "release", ready: true }));
  assert.deepEqual(ready.tasks.map((t) => t.id), [T.t2], "T2 unlocked");
  const pulled = ok(await b.callTool("vb_task_claim", { ready: true, channel: "release", label: "step=review" }));
  assert.equal(pulled.taskId, T.t2);
  assert.equal(pulled.lease.epoch, 1);
  const fin = ok(await b.callTool("vb_task_complete", { taskId: T.t2, result: "LGTM" }));
  assert.equal(fin.task.state, "completed");
  const none = ok(await b.callTool("vb_task_claim", { ready: true, channel: "release" }));
  assert.equal(none.nothingReady, true);
  const all = ok(await ops.callTool("vb_task_list", { channel: "release", state: "all" }));
  assert.deepEqual(all.tasks.map((t) => t.state), ["completed", "completed"]);
  b.close();
});

test("owner ops: needs, cancel, release with reason, fail + reopen; errors stay structured", async () => {
  const ops = worker("");
  const b = worker("worker-b");
  const a = ok(await ops.callTool("vb_task_create", { channel: "release", title: "A" }));
  const c = ok(await ops.callTool("vb_task_create", { channel: "release", title: "C", needs: [a.taskId] }));
  assert.equal(c.task.state, "waiting");
  assert.equal(ok(await ops.callTool("vb_task_needs", { taskId: c.taskId, needs: [] })).task.state, "ready");
  ok(await b.callTool("vb_task_claim", { taskId: c.taskId, leaseMs: 45_000 }));
  const rel = ok(await b.callTool("vb_task_release", { taskId: c.taskId, reason: "handing to a human" }));
  assert.equal(rel.task.state, "ready");
  const th = ok(await ops.callTool("vb_thread", { messageId: c.taskId }));
  assert.match(th.thread.replies.map((r) => r.text).join("\n"), /released: handing to a human/);
  ok(await b.callTool("vb_task_claim", { taskId: c.taskId, ttl: "2m" }));
  assert.equal(ok(await b.callTool("vb_task_fail", { taskId: c.taskId, reason: "flaky" })).task.state, "failed");
  assert.equal(ok(await ops.callTool("vb_task_reopen", { taskId: c.taskId })).task.state, "ready");
  assert.equal(ok(await ops.callTool("vb_task_cancel", { taskId: a.taskId, reason: "superseded" })).task.state, "canceled");
  const nh = await b.callTool("vb_task_complete", { taskId: a.taskId });
  assert.equal(nh.structuredContent.error.code, "claim_not_held");
  const bad = await b.callTool("vb_task_claim", { taskId: c.taskId, lease: 5 });
  assert.equal(bad.structuredContent.error.code, "invalid_request");
  b.close();
});

test("auto-heartbeat (VB_AUTO_RENEW=1) renews held claims before `until` and stops on claim_lost", async () => {
  const ops = worker("");
  const h = worker("worker-h", { VB_AUTO_RENEW: "1", VB_AUTO_RENEW_MS: "1000" });
  assert.ok(h.tasks.heartbeat, "heartbeat on");
  const t = ok(await ops.callTool("vb_task_create", { channel: "release", title: "heartbeat" }));
  const c = ok(await h.callTool("vb_task_claim", { taskId: t.taskId, lease: 30 }));
  assert.equal(h.tasks.heartbeat.size, 1);
  skew += 25_000; // 5s left: inside the renew margin
  await h.tasks.heartbeat.tick();
  const after1 = ok(await h.callTool("vb_task_claims", {})).claims[0];
  assert.ok(Date.parse(after1.until) > Date.parse(c.lease.until), "renewed");
  // Another worker takes the task after expiry: the next beat sees claim_lost and stops.
  skew += 31_000;
  const z = worker("worker-z");
  ok(await z.callTool("vb_task_claim", { taskId: t.taskId }));
  await h.tasks.heartbeat.tick();
  assert.equal(h.tasks.heartbeat.size, 0);
  assert.equal(h.tasks.heartbeat.running, false);
  h.close();
});

test("claim store: atomic 0600 writes, expired entries kept then pruned, corrupt file tolerated", async () => {
  let now = 1_000_000;
  const f = join(dir, "unit", "claims.json");
  const s = createClaimStore({ file: f, now: () => now, keepMs: 5000 });
  s.put({ board: "b", taskId: "1", epoch: 1, token: "tok", until: now + 1000, actor: "w" });
  assert.equal(statSync(f).mode & 0o777, 0o600);
  now += 2000;
  const e = s.get({ board: "b", taskId: "1", actor: "w" });
  assert.equal(e.expired, true);
  assert.equal(e.token, "tok", "expired entries keep their token so the board can say claim_lost");
  assert.equal(s.list({ includeEnded: false }).length, 0);
  now += 10_000;
  s.prune();
  assert.equal(s.get({ board: "b", taskId: "1", actor: "w" }), null);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(f, "{nope");
  assert.deepEqual(s.list(), []);
  s.put({ board: "b", taskId: "2", epoch: 1, token: "t2", until: now + 1000 });
  assert.equal(s.list().length, 1);
  const hb = createHeartbeat({ store: s, renew: async () => ({}), intervalMs: 50 });
  hb.track({ board: "b", taskId: "2" });
  assert.equal(hb.running, true);
  hb.stop();
  assert.equal(hb.running, false);
});
