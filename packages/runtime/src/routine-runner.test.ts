import { contractedWork, probe } from "./test-helpers/contracted-work.js";
import { describe, expect, test } from "bun:test";

import {
  readScoutRoutineOfferLedger,
  scoutRoutineAttentionDecision,
  validateScoutRoutineAttentionBudget,
  runContractProbeKey,
  type DurableAction,
  type DurableAttempt,
  type ScoutRoutineRun,
} from "@openscout/protocol";

import type { BrokerJournalEntry } from "./broker-mutations.js";
import { nextDueAt, RoutineRunner, type RoutineRunnerDeps } from "./routine-runner.js";

const MINUTE = 60_000;

function harness(
  facts: () => Record<string, unknown> = () => ({ agents: 2 }),
  second?: ReturnType<typeof contractedWork> | RoutineRunnerDeps["runCode"],
) {
  const runCode = typeof second === "function" ? second : undefined;
  const work = typeof second === "function" ? undefined : second;
  let now = 1_000_000;
  const actions = new Map<string, DurableAction>();
  const attempts: DurableAttempt[] = [];
  const posts: Array<{ text: string; title: unknown }> = [];
  const timers: Array<{ at: number; run: () => void }> = [];
  const runner = new RoutineRunner({
    nodeId: "node-a",
    getWorkItem: id => work?.id === id ? work : undefined,
    applyWorkItem: async record => { if (work) Object.assign(work, record); },
    listActions: () => actions.values(),
    getAction: id => actions.get(id) ?? null,
    runDurableWrite: work => work(),
    commitEntries: async (entries: BrokerJournalEntry | BrokerJournalEntry[], apply) => {
      const list = Array.isArray(entries) ? entries : [entries];
      for (const entry of list) {
        if (entry.kind === "durable.action.record") actions.set(entry.action.id, entry.action);
        if (entry.kind === "durable.attempt.record") attempts.push(entry.attempt);
      }
      await apply(list);
      return [];
    },
    post: async ({ routine, text }) => {
      posts.push({ text, title: routine.metadata?.title });
      return { id: `post-${posts.length}` };
    },
    facts, runCode,
    now: () => now,
    setTimer: (run, ms) => { const timer = { at: now + ms, run }; timers.push(timer); return timer; },
    clearTimer: handle => { const index = timers.indexOf(handle as never); if (index >= 0) timers.splice(index, 1); },
  });
  return {
    runner, actions, attempts, posts,
    advance: async (ms: number) => { now += ms; await runner.fireDue(); },
    nextTimerAt: () => Math.min(...timers.map(timer => timer.at)),
    get now() { return now; },
  };
}

const CODE = `export default async ({ routine, runtime, scout }) => {
  await scout.post("Run " + routine.run + " of " + routine.title + "; agents " + runtime.agents);
};`;

describe("RoutineRunner", () => {
  test("a recurring routine posts each time it comes due and moves on by its interval", async () => {
    const h = harness();
    h.runner.start();
    const routine = await h.runner.create({ title: "Check-in", code: CODE, dueAt: h.now + MINUTE, everyMs: 15 * MINUTE });
    expect(h.nextTimerAt()).toBe(h.now + MINUTE);

    await h.advance(MINUTE);
    expect(h.posts.map(post => post.text)).toEqual(["Run 1 of Check-in; agents 2"]);
    const after = h.actions.get(routine.id)!;
    expect(after.state).toBe("pending");
    expect(after.metadata?.dueAt).toBe(routine.metadata!.dueAt as number + 15 * MINUTE);
    expect(after.metadata?.lastRun).toMatchObject({ ok: true, posts: ["post-1"] });
    expect(h.attempts.map(attempt => attempt.state)).toEqual(["completed"]);
    expect(h.nextTimerAt()).toBe(after.metadata?.dueAt as number);

    // Not due yet: nothing fires.
    await h.advance(MINUTE);
    expect(h.posts).toHaveLength(1);
    await h.advance(14 * MINUTE);
    expect(h.posts).toHaveLength(2);
  });

  test("a one-time routine ends after it fires, and a failing module is recorded", async () => {
    const h = harness();
    h.runner.start();
    const once = await h.runner.create({ title: "Once", code: CODE });
    const broken = await h.runner.create({ title: "Broken", code: "export default () => { throw new Error('no'); };" });
    await h.advance(0);
    expect(h.actions.get(once.id)!.state).toBe("completed");
    expect(h.actions.get(broken.id)!.state).toBe("failed");
    expect(String(h.actions.get(broken.id)!.metadata?.lastRun && (h.actions.get(broken.id)!.metadata!.lastRun as { error: string }).error)).toContain("no");
    await h.advance(60 * MINUTE);
    expect(h.posts).toHaveLength(1);
  });

  test("a cancelled routine does not fire, and short intervals are refused", async () => {
    const h = harness();
    h.runner.start();
    const routine = await h.runner.create({ title: "Later", code: CODE, dueAt: h.now + MINUTE, everyMs: MINUTE });
    await h.runner.cancel(routine.id);
    await h.advance(5 * MINUTE);
    expect(h.posts).toHaveLength(0);
    await expect(h.runner.create({ title: "Fast", code: CODE, everyMs: 1_000 })).rejects.toThrow("routine_every_too_short");
  });

  test("a routine whose run was cut off fires again once its lease runs out", async () => {
    const h = harness();
    const routine = await h.runner.create({ title: "Crash", code: CODE, everyMs: 15 * MINUTE });
    h.actions.set(routine.id, { ...routine, state: "running", leaseOwner: "routines@node-a", leaseGeneration: 1, leaseExpiresAt: h.now + MINUTE });
    h.runner.start();
    await h.advance(30_000);
    expect(h.posts).toHaveLength(0);
    await h.advance(30_000);
    expect(h.posts).toHaveLength(1);
    expect(h.actions.get(routine.id)!.state).toBe("pending");
  });

  test("missed slots are skipped, not replayed", () => {
    expect(nextDueAt(0, 10, 35)).toBe(40);
    expect(nextDueAt(0, 10, 40)).toBe(50);
    expect(nextDueAt(100, 10, 35)).toBe(100);
  });

  test("a routine without a budget or fingerprint records the same run as before, plus quiet on a run with no post", async () => {
    const h = harness();
    h.runner.start();
    const routine = await h.runner.create({ title: "Plain", code: CODE, everyMs: 15 * MINUTE });
    expect(routine.metadata).not.toHaveProperty("attentionBudget");
    expect(routine.metadata).not.toHaveProperty("offerLedger");
    for (let i = 0; i < 3; i += 1) await h.advance(15 * MINUTE);
    expect(h.posts.map(post => post.text)).toEqual([
      "Run 1 of Plain; agents 2", "Run 2 of Plain; agents 2", "Run 3 of Plain; agents 2",
    ]);
    const lastRun = h.actions.get(routine.id)!.metadata!.lastRun as ScoutRoutineRun;
    expect(Object.keys(lastRun).sort()).toEqual(["at", "ok", "posts"]);
    expect(h.actions.get(routine.id)!.metadata).not.toHaveProperty("lastFingerprint");

    const silent = await h.runner.create({ title: "Silent", code: "export default () => {};" });
    await h.advance(0);
    expect(h.actions.get(silent.id)!.metadata!.lastRun).toMatchObject({ ok: true, posts: [], quiet: true });
    expect(h.actions.get(silent.id)!.metadata!.lastRun).not.toHaveProperty("suppressedPosts");
  });

  test("an unchanged state fingerprint holds back the post and records a quiet run", async () => {
    // The state is whatever the runtime reports; the module posts whenever it is woken.
    let agents = 2;
    const h = harness(() => ({ agents }));
    h.runner.start();
    const code = `export default async ({ runtime, routine, scout }) => {
      const { unchanged } = await scout.fingerprint("agents:" + runtime.agents);
      const result = await scout.post("Agents now " + runtime.agents + " (unchanged " + unchanged + ")");
      return result;
    };`;
    const routine = await h.runner.create({ title: "Watch", code, everyMs: 15 * MINUTE });
    const fire = (ms: number) => h.advance(ms);
    await fire(0);
    expect(h.posts.map(post => post.text)).toEqual(["Agents now 2 (unchanged false)"]);
    expect(h.actions.get(routine.id)!.metadata!.lastFingerprint).toBe("agents:2");

    await fire(15 * MINUTE);
    expect(h.posts).toHaveLength(1);
    expect(h.actions.get(routine.id)!.metadata!.lastRun).toMatchObject({
      ok: true, posts: [], quiet: true, suppressedPosts: 1, suppressionReason: "unchanged_fingerprint", fingerprint: "agents:2",
    });
    expect(h.attempts.at(-1)!.metadata).toMatchObject({ quiet: true, suppressedPosts: 1, suppressionReason: "unchanged_fingerprint" });

    agents = 3;
    await fire(15 * MINUTE);
    expect(h.posts.map(post => post.text)).toEqual(["Agents now 2 (unchanged false)", "Agents now 3 (unchanged false)"]);
    expect(h.actions.get(routine.id)!.metadata!.lastFingerprint).toBe("agents:3");
    expect(h.actions.get(routine.id)!.metadata!.lastRun).not.toHaveProperty("quiet");
  });

  test("a partly offered fingerprint does not repeat its first post every window", async () => {
    const h = harness(undefined, async ({ scout }) => {
      await scout.fingerprint!("same");
      await scout.post!("a");
      await scout.post!("b");
      return { ok: true, logs: [] };
    });
    h.runner.start();
    await h.runner.create({
      title: "Partial", code: CODE, everyMs: MINUTE, attentionBudget: { maxPostsPerWindow: 1, windowMs: MINUTE },
    });
    await h.advance(0);
    await h.advance(MINUTE);
    expect(h.posts.map(post => post.text)).toEqual(["a"]);
  });

  test("parallel posts share one attention budget within a run", async () => {
    const h = harness(undefined, async ({ scout }) => {
      await Promise.all([scout.post!("a"), scout.post!("b")]);
      return { ok: true, logs: [] };
    });
    h.runner.start();
    const routine = await h.runner.create({
      title: "Parallel", code: CODE, attentionBudget: { maxPostsPerWindow: 1, windowMs: MINUTE },
    });
    await h.advance(0);
    expect(h.posts).toHaveLength(1);
    expect(h.actions.get(routine.id)!.metadata!.lastRun).toMatchObject({ ok: true, suppressedPosts: 1 });
  });

  test("a rolling attention budget caps unsolicited posts across firings and opens again when the window passes", async () => {
    const h = harness();
    h.runner.start();
    const routine = await h.runner.create({
      title: "Budgeted", code: CODE, everyMs: 15 * MINUTE,
      attentionBudget: { maxPostsPerWindow: 2, windowMs: 60 * MINUTE },
    });
    expect(routine.metadata).toMatchObject({ attentionBudget: { maxPostsPerWindow: 2, windowMs: 60 * MINUTE }, offerLedger: { posts: [] } });
    await h.advance(0); // run 1 at t0: posts
    await h.advance(15 * MINUTE); // run 2 at t0+15: posts
    await h.advance(15 * MINUTE); // run 3 at t0+30: held
    await h.advance(15 * MINUTE); // run 4 at t0+45: held
    expect(h.posts.map(post => post.text)).toEqual(["Run 1 of Budgeted; agents 2", "Run 2 of Budgeted; agents 2"]);
    expect(h.actions.get(routine.id)!.metadata!.lastRun).toMatchObject({
      ok: true, posts: [], quiet: true, suppressedPosts: 1, suppressionReason: "attention_budget",
    });
    await h.advance(15 * MINUTE); // run 5 at t0+60: run 1's post has left the window
    expect(h.posts.map(post => post.text).at(-1)).toBe("Run 5 of Budgeted; agents 2");
    await h.advance(15 * MINUTE); // run 6 at t0+75: run 2's post has left the window
    expect(h.posts).toHaveLength(4);
    await h.advance(15 * MINUTE); // run 7 at t0+90: runs 5 and 6 fill the window
    expect(h.posts).toHaveLength(4);
    const ledger = readScoutRoutineOfferLedger(h.actions.get(routine.id)!.metadata!.offerLedger)!;
    expect(ledger.posts).toHaveLength(2);
  });

  test("a cooldown holds back a post until it has passed", async () => {
    const h = harness();
    h.runner.start();
    const routine = await h.runner.create({ title: "Cool", code: CODE, everyMs: 10 * MINUTE, attentionBudget: { cooldownMs: 25 * MINUTE } });
    await h.advance(0);
    await h.advance(10 * MINUTE);
    await h.advance(10 * MINUTE);
    expect(h.posts).toHaveLength(1);
    expect(h.actions.get(routine.id)!.metadata!.lastRun).toMatchObject({ suppressionReason: "cooldown" });
    await h.advance(10 * MINUTE);
    expect(h.posts).toHaveLength(2);
  });

  test("a budgeted routine with a missing or unreadable offer ledger stays quiet for one window, then starts over", async () => {
    for (const offerLedger of [undefined, { posts: "corrupt" }, { posts: [1e15] }, { posts: [], heldUntil: 1e15 }]) {
      const h = harness(undefined, async ({ scout }) => {
        await scout.post!("news");
        return { ok: true, logs: [] };
      });
      const routine = await h.runner.create({
        title: "Unknown", code: CODE, everyMs: 15 * MINUTE,
        attentionBudget: { maxPostsPerWindow: 1, windowMs: 30 * MINUTE },
      });
      const metadata = { ...routine.metadata! } as Record<string, unknown>;
      if (offerLedger === undefined) delete metadata.offerLedger; else metadata.offerLedger = offerLedger;
      h.actions.set(routine.id, { ...routine, metadata: metadata as DurableAction["metadata"] });
      h.runner.start();
      await h.advance(0);
      expect(h.posts).toHaveLength(0);
      expect(h.actions.get(routine.id)!.metadata!.lastRun).toMatchObject({
        ok: true, posts: [], quiet: true, suppressedPosts: 1, suppressionReason: "unknown_history",
      });
      expect(h.actions.get(routine.id)!.metadata!.offerLedger).toEqual({ posts: [], heldUntil: h.now + 30 * MINUTE });
      await h.advance(15 * MINUTE);
      expect(h.posts).toHaveLength(0);
      await h.advance(15 * MINUTE);
      expect(h.posts).toHaveLength(1);
      expect(readScoutRoutineOfferLedger(h.actions.get(routine.id)!.metadata!.offerLedger)).toEqual({ posts: [h.now] });
    }
  });

  test("news held back for attention is offered once the budget allows, even with the same fingerprint", async () => {
    const h = harness();
    h.runner.start();
    const code = `export default async ({ routine, scout }) => {
      await scout.fingerprint(routine.run < 2 ? "a" : "b");
      await scout.post("state " + (routine.run < 2 ? "a" : "b"));
    };`;
    const routine = await h.runner.create({ title: "Owed", code, everyMs: 15 * MINUTE, attentionBudget: { cooldownMs: 30 * MINUTE } });
    await h.advance(0); // run 1: "a" posts
    await h.advance(15 * MINUTE); // run 2: "b" is new but cooling down
    expect(h.actions.get(routine.id)!.metadata!.lastFingerprint).toBe("a");
    await h.advance(15 * MINUTE); // run 3: "b" is still owed and the cooldown has passed
    expect(h.posts.map(post => post.text)).toEqual(["state a", "state b"]);
    await h.advance(15 * MINUTE); // run 4: "b" again, nothing new
    expect(h.posts).toHaveLength(2);
    expect(h.actions.get(routine.id)!.metadata!.lastRun).toMatchObject({ suppressionReason: "unchanged_fingerprint" });
  });

  test("attention budgets are validated", async () => {
    const h = harness();
    await expect(h.runner.create({ title: "Bad", code: CODE, attentionBudget: { maxPostsPerWindow: 2 } })).rejects.toThrow("attention_budget_window_invalid");
    await expect(h.runner.create({ title: "Bad", code: CODE, attentionBudget: {} })).rejects.toThrow("attention_budget_empty");
    await expect(h.runner.create({ title: "Bad", code: CODE, attentionBudget: { cooldownMs: 1_000 } })).rejects.toThrow("attention_budget_cooldown_invalid");
    expect(validateScoutRoutineAttentionBudget({ maxPostsPerWindow: 1, windowMs: MINUTE, extra: 1 })).toEqual({ ok: false, error: "attention_budget_invalid" });
    expect(validateScoutRoutineAttentionBudget({ maxPostsPerWindow: 1, windowMs: MINUTE, cooldownMs: 2 * MINUTE }))
      .toEqual({ ok: true, budget: { maxPostsPerWindow: 1, windowMs: MINUTE, cooldownMs: 2 * MINUTE } });
    expect(readScoutRoutineOfferLedger(null)).toBeNull();
    expect(readScoutRoutineOfferLedger({ posts: [3, 1] })).toEqual({ posts: [1, 3] });
    expect(scoutRoutineAttentionDecision({ maxPostsPerWindow: 1, windowMs: 10 }, { posts: [5] }, 14)).toBe("attention_budget");
    expect(scoutRoutineAttentionDecision({ maxPostsPerWindow: 1, windowMs: 10 }, { posts: [5] }, 15)).toBeNull();
  });
});

describe("contracted routine timers", () => {
  test("silences survive recurrence, a missing ledger is rebuilt, and only a changed digest runs code", async () => {
    const work = contractedWork();
    const h = harness(undefined, work);
    h.runner.start();
    const { id } = await h.runner.create({ title: "Check", recordId: work.id, everyMs: MINUTE, code: CODE });
    const action = () => h.actions.get(id)!;
    await h.advance(0);
    await h.advance(MINUTE);
    expect(action().metadata).toMatchObject({ silenceCount: 2, runs: 0, wakeGate: { reason: "unchanged_digest" } });
    const key = runContractProbeKey(probe);
    work.metadata = { runState: { probeResults: { [key]: { state: "failed", digest: "new" } } } };
    delete action().metadata!.offerLedger;
    await h.advance(MINUTE);
    expect(action().metadata).toMatchObject({ silenceCount: 0, runs: 1, lastSeenProbeDigest: "new" });
    await h.advance(MINUTE);
    expect(h.posts).toHaveLength(1);
    expect(action().metadata?.silenceCount).toBe(1);
  });

  for (const reason of ["deadline", "turns_spent", "accepted"] as const) {
    test(reason + " permanently disarms the recurrence", async () => {
      const work = contractedWork();
      const h = harness(undefined, work);
      h.runner.start();
      const { id } = await h.runner.create({ title: "Check", recordId: work.id, everyMs: MINUTE, code: CODE });
      if (reason === "deadline") work.runContract.budgets.deadlineAt = h.now;
      if (reason === "turns_spent") work.metadata = { runState: { turns: 1 } };
      if (reason === "accepted") {
        work.state = "done";
        work.acceptanceState = "accepted";
        work.metadata = { runState: {
          acceptedById: "operator", probeResults: { [runContractProbeKey(probe)]: { state: "succeeded", digest: "green" } },
        } };
      }
      await h.advance(0);
      expect(h.actions.get(id)).toMatchObject({ state: "completed", metadata: { wakeGate: { action: "stop", reason } } });
      expect(h.nextTimerAt()).toBe(Infinity);
      await h.advance(MINUTE * 2);
      expect(h.attempts).toHaveLength(0);
    });
  }

  test("a one-shot routine runs without news, and reports when the contract keeps it from running", async () => {
    const work = contractedWork();
    const h = harness(undefined, work);
    h.runner.start();
    const once = async () => {
      const { id } = await h.runner.create({ title: "Once", recordId: work.id, code: CODE });
      await h.advance(0);
      return h.actions.get(id)!;
    };
    expect(await once()).toMatchObject({ state: "completed", metadata: { runs: 1, lastRun: { ok: true } } });
    expect(h.posts).toHaveLength(1);
    work.metadata = { runState: { probeResults: { [runContractProbeKey(probe)]: { state: "succeeded", digest: "green" } } } };
    expect(await once()).toMatchObject({ metadata: { runs: 0, lastRun: { ok: false, posts: ["post-2"] } } });
    expect(h.posts[1]!.text).toBe('Once did not run: "Verify the change" is awaiting acceptance.');
    work.metadata = { runState: { turns: 1 } };
    await once();
    expect(h.posts[2]!.text).toContain("stopped, turns spent");
    expect(h.attempts).toHaveLength(1);
  });

  test("a restart in the middle of a run runs it again", async () => {
    const work = contractedWork();
    let runs = 0;
    const h = harness(undefined, work);
    const deps = (h.runner as unknown as { deps: RoutineRunnerDeps }).deps;
    deps.runCode = () => { runs += 1; return new Promise(() => {}); };
    h.runner.start();
    const { id } = await h.runner.create({ title: "Check", recordId: work.id, everyMs: MINUTE, code: CODE });
    work.metadata = { runState: { probeResults: { [runContractProbeKey(probe)]: { state: "failed", digest: "new" } } } };
    void h.advance(0);
    while (!runs) await Bun.sleep(1);
    let now = h.now + MINUTE * 2;
    const restarted = new RoutineRunner({ ...deps, now: () => now, runCode: async () => { runs += 1; return { ok: true, logs: [] }; } });
    restarted.start();
    await restarted.fireDue();
    expect(h.actions.get(id)).toMatchObject({ state: "pending", metadata: { runs: 1 } });
    now += MINUTE;
    await restarted.fireDue();
    expect(runs).toBe(2);
  });

  test("a routine that predates its contract rebuilds its ledger and hears an unrun probe change", async () => {
    const work = contractedWork();
    const contract = { ...work.runContract, doneWhen: [{ kind: "check", command: "bun test" } as const, probe] };
    delete (work as { runContract?: unknown }).runContract;
    const h = harness(undefined, work);
    h.runner.start();
    const { id } = await h.runner.create({ title: "Check", recordId: work.id, dueAt: h.now + MINUTE, everyMs: MINUTE, code: CODE });
    work.runContract = contract;
    await h.advance(MINUTE);
    expect(h.actions.get(id)!.metadata).toMatchObject({ offerLedger: { posts: [] }, runs: 0 });
    work.metadata = { runState: { probeResults: { [runContractProbeKey(probe)]: { state: "failed", digest: "new" } } } };
    await h.advance(MINUTE);
    expect(h.posts).toHaveLength(1);
  });

  test("enforces runContract operatorPostsPerDay without an explicit attentionBudget", async () => {
    const work = contractedWork();
    work.runContract.budgets.operatorPostsPerDay = 1;
    const h = harness(undefined, work);
    h.runner.start();
    const { id } = await h.runner.create({ title: "Check", recordId: work.id, everyMs: MINUTE, code: CODE });
    const key = runContractProbeKey(probe);
    work.metadata = { runState: { probeResults: { [key]: { state: "failed", digest: "first-change" } } } };
    await h.advance(0);
    expect(h.posts).toHaveLength(1);
    expect((work.metadata?.runState as { operatorPostTimestamps?: number[] })?.operatorPostTimestamps).toHaveLength(1);
    expect(readScoutRoutineOfferLedger(h.actions.get(id)?.metadata?.offerLedger)?.posts).toHaveLength(1);
    work.metadata = {
      ...work.metadata,
      runState: { ...(work.metadata?.runState as Record<string, unknown>), probeResults: { [key]: { state: "failed", digest: "second-change" } } },
    };
    await h.advance(MINUTE);
    expect(h.posts).toHaveLength(1);
    expect(h.actions.get(id)?.metadata?.lastRun).toMatchObject({ quiet: true, suppressedPosts: 1, suppressionReason: "attention_budget" });
  });
});
