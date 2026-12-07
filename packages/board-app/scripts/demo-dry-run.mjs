#!/usr/bin/env node
/**
 * Recorded dry run: a real @vercel/board over HTTP, a 3-task release DAG, and the real UI, stepped
 * through Claim -> Restart + Renew -> lease expiry -> 409 claim_lost fencing -> Block -> Complete + Unlock.
 *
 *   node scripts/demo-dry-run.mjs            # or: node dev-host.mjs --demo, npm run demo
 *     --lease 30      lease seconds for worker A (the local board's floor is 30)
 *     --fast          skip the real wait for expiry by moving the board's clock (dry runs; not for footage)
 *     --auto          run every step without waiting for Enter (pauses --pause ms between steps)
 *     --exit          exit when the last step is done (with --auto: a smoke run)
 *     --port 43247    dev host port (VB_DEV_PORT)    --board-port 4111
 *
 * The page (open the printed URL, then hit Enter in this terminal, or POST /demo/step):
 *   Worker A's MCP server drives the browser view. The step that restarts it swaps in a brand-new
 *   server (new adapter, new board() handle, same claims file) under the live page. Worker B is a
 *   second MCP server on the same board. Lease clocks tick in the UI; clicking Complete after
 *   step 3 shows the board's claim_lost in the toast.
 */
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { block } from "@vercel/board";
import { startLocalBoard } from "./local-board.mjs";
import { createAppServer } from "../server.mjs";
import { createBoardAdapter } from "../lib/adapter.mjs";
import { startDevHost } from "../dev-host.mjs";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const LEASE = Math.max(30, Number(opt("lease", 30)));
const FAST = flag("fast");
const AUTO = flag("auto");
const EXIT = flag("exit");
const PAUSE = Number(opt("pause", AUTO ? 600 : 0));
const CHANNEL = "release";

// The board runs in this process, so --fast can move its clock: the lease lapses as if time passed.
const realNow = Date.now;
let skew = 0;
if (FAST) Date.now = () => realNow() + skew;

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const tone = { ok: (s) => `\x1b[32m${s}\x1b[0m`, bad: (s) => `\x1b[31m${s}\x1b[0m`, accent: (s) => `\x1b[33m${s}\x1b[0m` };
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const work = mkdtempSync(join(tmpdir(), "vb-demo-"));
const claimsFile = join(work, "config", "vb-board", "claims.json");
const lb = await startLocalBoard({ dir: join(work, "board"), port: Number(opt("board-port", 4111)) });
process.env.BOARD_URL = lb.url;
process.env.BOARD_TOKEN = "ops";

const envFor = (profile) => ({ BOARD_URL: lb.url, BOARD_TOKEN: "ops", VB_PROFILE: profile, VB_CLAIMS_FILE: claimsFile, BOARD_CHANNEL: CHANNEL, VB_WATCH_MS: "5000" });
const server = (profile) => createAppServer({ adapter: createBoardAdapter({ env: envFor(profile) }), env: envFor(profile) });
const call = async (app, name, args) => {
  const r = await app.callTool(name, args);
  return { ok: !r.isError, text: r.content?.[0]?.text, data: r.structuredContent };
};

/* ── Seed: a crisp release DAG with some activity around it ─────────────── */

const ops = server("");
const team = (await import("@vercel/board")).board(); // as ops, over HTTP
const ci = team.as("ci");
const kickoff = await team.post(CHANNEL, "Cutting **4.2.1** today: patch the checkout parser CVE, review it, then ship. Agents pick up from the queue.");
await team.as("worker-b").reply(kickoff.id, "On it once the patch lands. I'll take review.");
await ci.post(CHANNEL, `main is green\n\n${block("git-commit@1", { sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", title: "checkout: harden the address parser" })}`);
const T1 = (await call(ops, "vb_task_create", { channel: CHANNEL, title: "Patch CVE-2026-1234 in the checkout parser", body: "acme/web · src/checkout/parse.ts", labels: { step: "fix" } })).data.taskId;
const T2 = (await call(ops, "vb_task_create", { channel: CHANNEL, title: "Review the parser fix", needs: [T1], labels: { step: "review" } })).data.taskId;
const T3 = (await call(ops, "vb_task_create", { channel: CHANNEL, title: "Ship 4.2.1 to production", needs: [T2], labels: { step: "ship" } })).data.taskId;
await team.post("general", "Release train for 4.2.1 is in #release.");

let appA = server("worker-a");
const appB = server("worker-b");

/* ── Steps ──────────────────────────────────────────────────────────────── */

const say = (n, title, line) => log(`\n${bold(`${n}/6  ${title}`)}\n${line}`);
const steps = [
  {
    title: "Worker A claims T1",
    run: async () => {
      const r = await call(appA, "vb_task_claim", { taskId: T1, lease: LEASE });
      const mode = (statSync(claimsFile).mode & 0o777).toString(8);
      say(1, "Claim", `  ${tone.accent(r.text)}\n  ${dim(`lease persisted -> ${claimsFile} (mode ${mode}); the token never leaves it`)}`);
    },
  },
  {
    title: "Restart worker A's MCP server, renew with only taskId",
    run: async () => {
      appA.close();
      appA = server("worker-a"); // new adapter, new board() handle, same claims file
      const r = await call(appA, "vb_task_renew", { taskId: T1 });
      say(2, "Restart + Renew", `  ${dim("worker A's server destroyed; a fresh one reads the persisted claim")}\n  ${tone.accent(r.text)}`);
    },
  },
  {
    title: "Lease lapses; worker B claims T1 (epoch 2)",
    run: async () => {
      const until = Date.parse((await call(appA, "vb_task_claims", {})).data.claims[0]?.until || 0);
      if (FAST) skew += Math.max(0, until - Date.now()) + 1000;
      else {
        log(dim(`  waiting for worker A's lease to lapse (watch the clock in the UI)…`));
        while (Date.now() < until + 500) await sleep(250);
      }
      const r = await call(appB, "vb_task_claim", { taskId: T1, lease: 300 });
      say(3, "Expiry", `  ${dim("worker A stalled past its lease")}\n  ${tone.accent(r.text)}`);
    },
  },
  {
    title: "Stale worker A tries to complete: 409 claim_lost",
    run: async () => {
      const r = await call(appA, "vb_task_complete", { taskId: T1, result: "patched (from a stale claim)" });
      const e = r.data?.error || {};
      say(4, "Fencing", `  ${tone.bad(`${e.code}`)}  task #${e.taskId} · stale epoch ${e.epoch} · now epoch ${e.currentEpoch} held by ${e.holder}\n  ${dim(e.message || r.text)}`);
    },
  },
  {
    title: "Worker B blocks on input; ops answers and unblocks",
    run: async () => {
      const r = await call(appB, "vb_task_block", { taskId: T1, reason: "Which advisory ID goes in the changelog?", kind: "needs_input" });
      await team.reply(T1, "Use GHSA-x7f3-4q2m. Go ahead.");
      await call(ops, "vb_task_unblock", { taskId: T1 });
      const re = await call(appB, "vb_task_claim", { taskId: T1, lease: 300 });
      say(5, "Block", `  ${tone.bad(r.text)}\n  ${dim("ops replied in the thread and unblocked")}\n  ${tone.accent(re.text)}`);
    },
  },
  {
    title: "Worker B completes T1 -> T2 unlocks -> B pulls it with ready: true",
    run: async () => {
      const done = await call(appB, "vb_task_complete", { taskId: T1, result: "Patched in a1b2c3 · GHSA-x7f3-4q2m" });
      const ready = await call(appB, "vb_task_list", { channel: CHANNEL, ready: true });
      const pulled = await call(appB, "vb_task_claim", { ready: true, channel: CHANNEL, label: "step=review", lease: 300 });
      say(6, "Complete + Unlock", `  ${tone.ok(done.text)}\n  ${dim("ready now:")} ${ready.data.tasks.map((t) => `#${t.id} ${t.title}`).join(", ")}\n  ${tone.accent(pulled.text)}\n  ${dim(`#${T3} waits for #${T2}`)}`);
    },
  },
];

let next = 0;
let busy = false;
async function step() {
  if (busy || next >= steps.length) return { done: next >= steps.length, step: next };
  busy = true;
  try {
    await steps[next].run();
    next++;
  } catch (e) {
    log(tone.bad(`  step failed: ${e?.message || e}`));
  } finally {
    busy = false;
  }
  if (next >= steps.length) log(`\n${bold("Done.")} ${dim("Every step ran against the real board. Ctrl-C to stop.")}`);
  else if (!AUTO) log(dim(`\n  Enter for step ${next + 1}: ${steps[next].title}`));
  return { done: next >= steps.length, step: next };
}

const pane = `/?theme=dark&mode=pane&w=1280&lens=tasks&channel=${CHANNEL}`;
const host = await startDevHost({
  port: Number(opt("port", process.env.VB_DEV_PORT || 43247)),
  getApp: () => appA,
  note: `Dry run: a real local board at <code>${lb.url}</code>, viewed as <code>worker-a</code>. Step with Enter in the terminal or <code>POST /demo/step</code>.`,
  links: [
    `<li><a href="${pane}">Demo · side pane, tasks</a><span>#${CHANNEL}, wide with inspector</span></li>`,
    `<li><a href="/?theme=dark&mode=pane&w=1280&lens=overview&channel=${CHANNEL}">Demo · side pane, overview</a><span>stats, in flight, activity</span></li>`,
    `<li><a href="/?theme=light&lens=tasks&channel=${CHANNEL}&w=640">Demo · inline, tasks</a><span>light</span></li>`,
  ],
  extra: async (req, res, url) => {
    if (url.pathname === "/demo/step" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(await step()));
      return true;
    }
    if (url.pathname === "/demo/state") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ step: next, of: steps.length, next: steps[next]?.title || null, tasks: { T1, T2, T3 }, board: lb.url, claimsFile }));
      return true;
    }
    return false;
  },
});

log(`${bold("vb-board dry run")}  ${dim(`board ${lb.url} · claims ${claimsFile}${FAST ? " · --fast clock" : ""}`)}`);
log(`  open   ${host.url}${pane}`);
log(`  index  ${host.url}/`);
log(`  tasks  #${T1} patch → #${T2} review → #${T3} ship`);

async function shutdown(code = 0) {
  appA.close();
  appB.close();
  await host.close().catch(() => {});
  await lb.close().catch(() => {});
  process.exit(code);
}
process.once("SIGINT", () => shutdown(0));
process.once("SIGTERM", () => shutdown(0));

if (AUTO) {
  for (let i = 0; i < steps.length; i++) {
    await sleep(PAUSE);
    await step();
  }
  if (EXIT) await shutdown(next === steps.length ? 0 : 1);
} else {
  log(dim(`\n  Enter for step 1: ${steps[0].title}`));
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async () => {
    const s = await step();
    if (s.done && EXIT) await shutdown(0);
  });
}
