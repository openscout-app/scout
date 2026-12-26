import { contractedWork, probe } from "./test-helpers/contracted-work.js";
import { describe, expect, test } from "bun:test";
import { Readable } from "node:stream";
import { readScoutRoutineOfferLedger, type DurableAction, type DurableTrackerMetadata, type ScoutTrackerProbeResult } from "@openscout/protocol";
import { runTrackerProbe } from "./tracker-probes.js";
import { planDoneWorkItem } from "./broker-task-ready.js";
import { buildTrackerStateKey, formatTrackerWakePrompt, TrackerRunner, type TrackerRunnerDeps } from "./tracker-runner.js";
import { handleTrackerRoute } from "./broker-trackers-http.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";

function createTestHarness(options?: {
  probe?: (probe: unknown) => Promise<ScoutTrackerProbeResult>;
  nowStart?: number;
  rejectFirstWake?: boolean;
  work?: ReturnType<typeof contractedWork>;
}) {
  let clock = options?.nowStart ?? 1_000_000;
  const actions = new Map<string, DurableAction>();
  const posts: Array<{ trackerId: string; text: string; links?: unknown[] }> = [];
  const callouts: Array<Record<string, unknown>> = [];
  const looseEnds: Array<Record<string, unknown>> = [];
  const wakes: Array<{ targetAgent: string; outcome: string; prompt: string; postId?: string }> = [];
  const started = new Set<string>();
  const timers: Array<{ id: number; run: () => void; ms: number }> = [];
  let timerSeq = 0;

  const runner = new TrackerRunner({
    nodeId: "node-test",
    getWorkItem: id => options?.work?.id === id ? options.work : undefined,
    applyWorkItem: async record => { if (options?.work) Object.assign(options.work, record); },
    listActions: () => actions.values(),
    getAction: (id) => actions.get(id) ?? null,
    runDurableWrite: async (work) => work(),
    commitEntries: async (entries, apply) => {
      const list = Array.isArray(entries) ? entries : [entries];
      for (const entry of list) {
        if (entry.kind === "durable.action.record") {
          actions.set(entry.action.id, entry.action);
        }
      }
      await apply(list);
    },
    post: async ({ tracker, text, links }) => {
      const id = `post-${posts.length + 1}`;
      posts.push({ trackerId: tracker.id, text, links });
      return { id };
    },
    desk: {
      callout: async ({ payload }) => {
        callouts.push(payload);
        return { ok: true };
      },
      looseEnd: async ({ payload }) => {
        looseEnds.push(payload);
        return { ok: true };
      },
    },
    isAgent: (id) => id.startsWith("agent-"),
    wake: async ({ targetAgent, outcome, prompt, postId, invocationId }) => {
      if (invocationId) {
        if (started.has(invocationId)) return { invocationId };
        started.add(invocationId);
      }
      wakes.push({ targetAgent, outcome, prompt, postId });
      if (options?.rejectFirstWake && wakes.length === 1) throw new Error("unreachable");
      return { invocationId: `inv-${wakes.length}` };
    },
    probe: options?.probe as never,
    now: () => clock,
    setTimer: (run, ms) => {
      const id = ++timerSeq;
      timers.push({ id, run, ms });
      return id;
    },
    clearTimer: (handle) => {
      const idx = timers.findIndex((t) => t.id === handle);
      if (idx >= 0) timers.splice(idx, 1);
    },
  });

  return {
    runner,
    actions,
    posts,
    callouts,
    looseEnds,
    wakes,
    timers,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("tracker-probes", () => {
  test("gh-run parses running, succeeded, and failed jobs with failing step names", async () => {
    const running = await runTrackerProbe(
      { kind: "gh-run", repo: "openscout-app/scout", runId: 42 },
      {
        execFile: async () => ({
          stdout: JSON.stringify({ status: "in_progress", conclusion: null, displayTitle: "Release", url: "https://gh/42" }),
          stderr: "",
        }),
      },
    );
    expect(running.state).toBe("pending");

    const failed = await runTrackerProbe(
      { kind: "gh-run", repo: "openscout-app/scout", runId: 42 },
      {
        execFile: async () => ({
          stdout: JSON.stringify({
            status: "completed",
            conclusion: "failure",
            displayTitle: "Release Package npm",
            url: "https://gh/42",
            jobs: [
              {
                name: "publish",
                conclusion: "failure",
                steps: [{ name: "Prepare exact release candidates", conclusion: "failure" }],
              },
            ],
          }),
          stderr: "",
        }),
      },
    );
    expect(failed.state).toBe("failed");
    expect(failed.detail).toContain("publish › Prepare exact release candidates");
  });

  test("gh-pr handles non-zero exit with valid JSON stdout for pending and failing checks", async () => {
    const failed = await runTrackerProbe(
      { kind: "gh-pr", repo: "openscout-app/scout", pr: 469 },
      {
        execFile: async () => {
          const err = new Error("exit 1") as Error & { stdout?: string };
          err.stdout = JSON.stringify([
            { name: "unit", bucket: "pass", state: "SUCCESS" },
            { name: "lint", bucket: "fail", state: "FAILURE", link: "https://gh/lint" },
          ]);
          throw err;
        },
      },
    );
    expect(failed.state).toBe("failed");
    expect(failed.detail).toContain("lint");
    expect(failed.url).toBe("https://gh/lint");
  });

  test("npm probe waits on 404 and succeeds when matching version appears", async () => {
    const missing = await runTrackerProbe(
      { kind: "npm", package: "@openscout/scout", version: "0.7.4" },
      { fetch: async () => new Response("Not Found", { status: 404 }) },
    );
    expect(missing.state).toBe("pending");
    expect(missing.notFound).toBe(true);

    const live = await runTrackerProbe(
      { kind: "npm", package: "@openscout/scout", version: "0.7.4" },
      { fetch: async () => new Response(JSON.stringify({ version: "0.7.4" }), { status: 200 }) },
    );
    expect(live.state).toBe("succeeded");
  });

  test("http probe checks status and bounded body substring", async () => {
    const ok = await runTrackerProbe(
      { kind: "http", url: "https://openscout.app/health", expectStatus: 200, expectBodyContains: "ready" },
      { fetch: async () => new Response("status: ready", { status: 200 }) },
    );
    expect(ok.state).toBe("succeeded");

    const bad = await runTrackerProbe(
      { kind: "http", url: "https://openscout.app/health", failStatus: 503 },
      { fetch: async () => new Response("down", { status: 503 }) },
    );
    expect(bad.state).toBe("failed");
  });
});

describe("TrackerRunner", () => {
  test("stays pending quietly, then posts, alerts Desk, and wakes agent with pointer on failure", async () => {
    let calls = 0;
    const h = createTestHarness({
      probe: async () => {
        calls++;
        if (calls === 1) {
          return { state: "pending", summary: "Release: queued", url: "https://gh/42" };
        }
        return {
          state: "failed",
          summary: "Release failed (failure)",
          detail: "Failed: publish › Prepare exact release candidates",
          url: "https://gh/42",
          digest: "fail-1",
        };
      },
    });
    h.runner.start();
    const created = await h.runner.create({
      title: "Release 0.7.3",
      probe: { kind: "gh-run", repo: "openscout-app/scout", runId: 42 },
      callback: { wakeAgent: "builder", wakeOn: "on_failure" },
      intervalMs: 10_000,
    });

    await h.runner.checkDue();
    expect(h.actions.get(created.id)?.state).toBe("pending");
    expect(h.posts).toHaveLength(0);
    expect(h.wakes).toHaveLength(0);

    h.advance(10_000);
    await h.runner.checkDue();

    const settled = h.actions.get(created.id)!;
    const meta = settled.metadata as unknown as DurableTrackerMetadata;
    expect(settled.state).toBe("failed");
    expect(h.posts).toHaveLength(1);
    expect(h.callouts).toHaveLength(1);
    expect(h.callouts[0]?.tone).toBe("alert");
    expect(h.looseEnds).toHaveLength(1);
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]?.targetAgent).toBe("builder");
    // Pointer-based wake prompt cites postId and tracker ID, not raw remote step output.
    expect(h.wakes[0]?.prompt).toContain("post-1");
    expect(h.wakes[0]?.prompt).toContain(created.id);
    expect(h.wakes[0]?.prompt).not.toContain("Prepare exact release candidates");
    expect(meta.firedStateKey).toBe(buildTrackerStateKey(created.id, "failed", "fail-1"));
    expect(meta.wakeInvocationId).toBe("inv-1");
  });

  test("honors wakeOn=on_failure by not waking on success, and auto-disarms", async () => {
    const h = createTestHarness({
      probe: async () => ({ state: "succeeded", summary: "All checks passed", url: "https://gh/pr/1", digest: "ok" }),
    });
    h.runner.start();
    const created = await h.runner.create({
      probe: { kind: "gh-pr", repo: "openscout-app/scout", pr: 1 },
      callback: { wakeAgent: "builder", wakeOn: "on_failure" },
      intervalMs: 10_000,
    });

    await h.runner.checkDue();
    expect(h.actions.get(created.id)?.state).toBe("completed");
    expect(h.posts).toHaveLength(1);
    expect(h.callouts[0]?.tone).toBe("info");
    expect(h.looseEnds).toHaveLength(0);
    expect(h.wakes).toHaveLength(0);
    expect(h.timers).toHaveLength(0);
  });

  test("deferred successes survive a refused wake and ride one matching tracker callback", async () => {
    let success = true;
    const h = createTestHarness({ rejectFirstWake: true, probe: async () => success
      ? { state: "succeeded", summary: "external success text" } : { state: "failed", summary: "failed" } });
    h.runner.start();
    const create = (ownerId = "owner", currentDirectory = "project", wakeAgent = "builder") => h.runner.create({
      ownerId, currentDirectory, probe: { kind: "gh-pr", repo: "org/repo", pr: 1 },
      callback: { wakeAgent, wakeOn: "defer_success" },
    });
    const receipt = await create();
    const others = [await create("other"), await create("owner", "other"), await create("owner", "project", "other")];
    await h.runner.checkDue();
    expect(h.posts).toHaveLength(4);
    expect(h.callouts).toHaveLength(0);
    expect(h.wakes).toHaveLength(0);
    success = false;
    await create();
    await h.runner.checkDue();
    expect(h.wakes[0]?.prompt).toContain(receipt.id);
    expect(h.runner.get(receipt.id)?.metadata?.receiptInvocationId).toBeUndefined();
    await create();
    await create();
    await h.runner.checkDue();
    expect(h.wakes).toHaveLength(3);
    expect(h.wakes.slice(1).filter(w => w.prompt.includes(receipt.id))).toHaveLength(1);
    expect(h.runner.get(receipt.id)?.metadata?.receiptInvocationId).toBeTruthy();
    for (const wake of h.wakes) {
      for (const other of others) expect(wake.prompt).not.toContain(other.id);
      expect(wake.prompt).not.toContain("external success text");
    }
    await create();
    await h.runner.checkDue();
    expect(h.wakes.at(-1)?.prompt).not.toContain(receipt.id);
  });

  test("times out deterministically and fires callbacks once", async () => {
    const h = createTestHarness({
      probe: async () => ({ state: "pending", summary: "Still waiting" }),
    });
    h.runner.start();
    const created = await h.runner.create({
      probe: { kind: "npm", package: "@openscout/scout", version: "0.7.4" },
      callback: { wakeAgent: "builder", wakeOn: "on_failure" },
      intervalMs: 10_000,
      timeoutMs: 20_000,
    });

    await h.runner.checkDue();
    expect(h.actions.get(created.id)?.state).toBe("pending");

    h.advance(25_000);
    await h.runner.checkDue();
    expect(h.actions.get(created.id)?.state).toBe("failed");
    expect(h.posts).toHaveLength(1);
    expect(h.wakes).toHaveLength(1);
    expect(h.wakes[0]?.outcome).toBe("timed_out");
  });

  test("HTTP route rejects remote callers and handles create/list/show/cancel locally", async () => {
    const h = createTestHarness({
      probe: async () => ({ state: "pending", summary: "Waiting" }),
    });

    const invoke = async (method: string, path: string, body?: unknown, remote = false) => {
      let status = 0;
      let raw = "";
      const stream = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body))] : []);
      const req = Object.assign(stream, {
        method,
        url: path,
        headers: body ? { "content-type": "application/json" } : {},
        transportContext: remote ? { transport: "remote" as const } : { transport: "local" as const },
      }) as unknown as RuntimeHttpRequestLike;
      const res: RuntimeHttpResponseLike = {
        writeHead(code) { status = code; },
        end(chunk) { raw = chunk ? String(chunk) : ""; },
      };
      const handled = await handleTrackerRoute(req, res, new URL(`http://127.0.0.1${path}`), { runner: h.runner });
      return { handled, status, body: raw ? JSON.parse(raw) : null };
    };

    const denied = await invoke("GET", "/v1/trackers", undefined, true);
    expect(denied.handled).toBe(true);
    expect(denied.status).toBe(403);

    const created = await invoke("POST", "/v1/trackers", {
      probe: { kind: "npm", package: "@openscout/scout", version: "0.7.4" },
      callback: { wakeAgent: "builder" },
    });
    expect(created.status).toBe(201);
    const id = created.body.tracker.id as string;

    const listed = await invoke("GET", "/v1/trackers?live=1");
    expect(listed.status).toBe(200);
    expect(listed.body.trackers).toHaveLength(1);

    const cancelled = await invoke("POST", `/v1/trackers/${id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.tracker.state).toBe("cancelled");

    const prompt = formatTrackerWakePrompt({ trackerId: id, title: "npm", outcome: "failed", postId: "post-1" });
    expect(prompt).toContain("post-1");
  });
});

describe("contracted tracker dispatch", () => {
  test("reserves only one turn across checkbacks and persists the stop before another wake", async () => {
    const work = contractedWork();
    let digest = "red";
    const h = createTestHarness({ work, probe: async () => ({ state: "failed", summary: "Not ready", digest }) });
    h.runner.start();
    const fire = async () => {
      const action = await h.runner.create({ probe, recordId: work.id, callback: { wakeAgent: "agent-a" } });
      await h.runner.checkDue();
      return h.actions.get(action.id)!;
    };
    expect((await fire()).metadata).toMatchObject({ silenceCount: 1, wakeGate: { reason: "unchanged_digest" } });
    expect(h.wakes).toHaveLength(0);
    expect(h.posts).toHaveLength(0);
    digest = "another-failure";
    expect((await fire()).metadata).toMatchObject({ silenceCount: 0, wakeGate: { reason: "digest_changed" } });
    expect(h.wakes).toHaveLength(1);
    expect(work.metadata?.runState).toMatchObject({ turns: 1 });
    digest = "third-failure";
    const stop = await fire();
    expect(stop.metadata?.wakeGate).toMatchObject({ action: "stop", reason: "turns_spent" });
    h.advance(60_000);
    await h.runner.checkDue();
    expect(h.wakes).toHaveLength(1);
    expect(h.timers).toHaveLength(0);
  });

  test("a green probe hands review to the requester and a new failure returns work to the writer", async () => {
    const work = contractedWork();
    let green = true;
    const h = createTestHarness({ work, probe: async () => green
      ? { state: "succeeded", summary: "OK", digest: "green" }
      : { state: "failed", summary: "Failed again", digest: "new-failure" } });
    h.runner.start();
    const action = await h.runner.create({ probe, recordId: work.id, callback: { wakeAgent: "agent-a", wakeOn: "always" } });
    await h.runner.checkDue();
    expect(h.actions.get(action.id)?.metadata?.wakeGate).toMatchObject({ reason: "awaiting_acceptance", verdict: "review" });
    expect(work.nextMoveOwnerId).toBe("operator");
    expect(h.wakes).toHaveLength(0);
    green = false;
    await settle(h, work.id);
    expect(h.wakes).toHaveLength(1);
    expect(work.nextMoveOwnerId).toBe(work.runContract.writer.ownerId);
  });

  test("enforces runContract operatorPostsPerDay across separate trackers and suppresses desk alerts when capped", async () => {
    const work = contractedWork();
    work.runContract.budgets.maxTurns = 3;
    work.runContract.budgets.operatorPostsPerDay = 1;
    let digest = "failure-1";
    const h = createTestHarness({ work, probe: async () => ({ state: "failed", summary: "Still red", digest }) });
    h.runner.start();
    await h.runner.create({ probe, recordId: work.id, callback: { wakeAgent: "agent-a" } });
    await h.runner.checkDue();
    expect(h.posts).toHaveLength(1);
    expect(h.callouts).toHaveLength(1);
    expect(h.looseEnds).toHaveLength(1);
    expect(h.wakes).toHaveLength(1);
    expect((work.metadata?.runState as { operatorPostTimestamps?: number[] })?.operatorPostTimestamps).toHaveLength(1);
    digest = "failure-2";
    await h.runner.create({ probe, recordId: work.id, callback: { wakeAgent: "agent-a" } });
    await h.runner.checkDue();
    expect(h.posts).toHaveLength(1);
    expect(h.callouts).toHaveLength(1);
    expect(h.looseEnds).toHaveLength(1);
    expect(h.wakes).toHaveLength(2);
  });

  const settle = async (h: ReturnType<typeof createTestHarness>, workId: string, wakeAgent: string | undefined = "agent-a") => {
    h.advance(1_000);
    const action = await h.runner.create({ probe, recordId: workId, ...(wakeAgent ? { callback: { wakeAgent } } : {}) });
    await h.runner.checkDue();
    return h.actions.get(action.id)!;
  };

  for (const budget of ["turns", "deadline"] as const) {
    test(`a green probe after the ${budget} budget is spent still settles the work and starts no turn`, async () => {
      const work = contractedWork();
      if (budget === "turns") (work.metadata!.runState as { turns?: number }).turns = 1;
      else work.runContract.budgets.deadlineAt = 1;
      let state: "pending" | "succeeded" = "pending";
      const h = createTestHarness({ work, probe: async () => ({ state, summary: state, digest: state }) });
      h.runner.start();
      const action = await settle(h, work.id);
      expect(action.state).toBe("pending");
      state = "succeeded";
      h.advance(60_000);
      await h.runner.checkDue();
      expect(h.wakes).toHaveLength(0);
      expect(h.posts.map(post => post.text)).toEqual(['"Verify the change" is ready for your acceptance: every check passed.']);
      expect(planDoneWorkItem(work, { now: 2_000_000, actorId: "operator" })).toMatchObject({ state: "done" });
    });
  }

  test("acceptance is asked for past the daily cap, once across trackers, and an agent requester is woken", async () => {
    const work = contractedWork();
    work.runContract.budgets.operatorPostsPerDay = 0;
    const h = createTestHarness({ work, probe: async () => ({ state: "succeeded", summary: "OK", digest: "green" }) });
    h.runner.start();
    await Promise.all([1, 2].map(() => h.runner.create({ probe, recordId: work.id })));
    await h.runner.checkDue();
    expect(h.posts).toHaveLength(1);
    work.requestedById = work.runContract.acceptance.by = "agent-lead";
    await settle(h, work.id);
    expect(h.posts).toHaveLength(1);
    expect(h.wakes).toMatchObject([{ targetAgent: "agent-lead" }]);
    expect(work.metadata?.runState).not.toHaveProperty("turns");
  });

  test("a first failure wakes the agent while another probe has not run", async () => {
    const work = contractedWork();
    work.metadata = {};
    work.runContract.doneWhen = [{ kind: "check", command: "bun test" }, probe];
    const h = createTestHarness({ work, probe: async () => ({ state: "failed", summary: "Failed", digest: "red" }) });
    h.runner.start();
    await settle(h, work.id);
    expect(h.wakes).toHaveLength(1);
    expect(h.posts).toHaveLength(1);
  });

  test("the same failure after a turn wakes again until its retries are spent", async () => {
    const work = contractedWork();
    work.metadata = {};
    work.runContract.budgets.maxTurns = 9;
    const h = createTestHarness({ work, probe: async () => ({ state: "failed", summary: "Failed", digest: "red" }) });
    h.runner.start();
    for (let turn = 1; turn <= 3; turn += 1) {
      await settle(h, work.id);
      expect(h.wakes).toHaveLength(turn);
    }
    const stop = await settle(h, work.id);
    expect(stop.metadata?.wakeGate).toMatchObject({ action: "stop", reason: "retries_spent" });
    expect(h.wakes).toHaveLength(3);
    expect(h.posts.at(-1)!.text).toContain("stopped (retries spent)");
    expect(work.nextMoveOwnerId).toBe("operator");
  });

  test("two trackers on one failure start one turn", async () => {
    const work = contractedWork();
    work.metadata = {};
    work.runContract.budgets.maxTurns = 9;
    const h = createTestHarness({ work, probe: async () => ({ state: "failed", summary: "Failed", digest: "red" }) });
    h.runner.start();
    for (let i = 0; i < 2; i += 1) await h.runner.create({ probe, recordId: work.id, callback: { wakeAgent: "agent-a" } });
    h.advance(1_000);
    await h.runner.checkDue();
    expect(h.wakes).toHaveLength(1);
  });

  for (const crash of ["before the post", "after the wake started"] as const) {
    test(`a restart ${crash} keeps the reserved turn and starts it once`, async () => {
      const work = contractedWork();
      work.metadata = {};
      let probes = 0;
      const h = createTestHarness({ work, probe: async () => { probes += 1; return { state: "failed", summary: "Failed", digest: "red" }; } });
      const deps = (h.runner as unknown as { deps: TrackerRunnerDeps }).deps;
      let hung = false;
      const hang = () => { hung = true; return new Promise<never>(() => {}); };
      const crashing = new TrackerRunner({
        ...deps,
        ...(crash === "before the post" ? { post: hang } : { wake: async input => { await deps.wake!(input); return hang(); } }),
      });
      crashing.start();
      const { id } = await crashing.create({ probe, recordId: work.id, callback: { wakeAgent: "agent-a" } });
      void crashing.checkDue();
      while (!hung) await Bun.sleep(1);
      h.advance(120_000);
      h.runner.start();
      await h.runner.checkDue();
      expect(h.wakes).toHaveLength(1);
      expect(h.posts).toHaveLength(1);
      expect(probes).toBe(1);
      expect(work.metadata?.runState).toMatchObject({ turns: 1 });
      expect(h.actions.get(id)!.state).toBe("failed");
      expect(h.actions.get(id)!.metadata).not.toHaveProperty("reservedDelivery");
    });
  }

  test("a reserved turn does not start after the deadline", async () => {
    const work = contractedWork();
    const h = createTestHarness({ work, probe: async () => ({ state: "failed", summary: "Failed", digest: "new" }) });
    const deps = (h.runner as unknown as { deps: TrackerRunnerDeps }).deps;
    let hung = false;
    const crashing = new TrackerRunner({ ...deps, post: () => { hung = true; return new Promise(() => {}); } });
    crashing.start();
    await crashing.create({ probe, recordId: work.id, callback: { wakeAgent: "agent-a" } });
    void crashing.checkDue();
    while (!hung) await Bun.sleep(1);
    h.advance(20_000_000);
    h.runner.start();
    await h.runner.checkDue();
    expect(h.wakes).toHaveLength(0);
    expect(h.posts.at(-1)!.text).toContain("stopped (deadline)");
  });

  test("a tracker that predates its contract rebuilds its ledger and wakes", async () => {
    const work = contractedWork();
    const contract = work.runContract;
    work.metadata = {};
    delete (work as { runContract?: unknown }).runContract;
    const h = createTestHarness({ work, probe: async () => ({ state: "failed", summary: "Failed", digest: "red" }) });
    h.runner.start();
    const { id } = await h.runner.create({ probe, recordId: work.id, callback: { wakeAgent: "agent-a" } });
    work.runContract = contract;
    await h.runner.checkDue();
    expect(h.wakes).toHaveLength(1);
    expect(h.posts).toHaveLength(1);
    expect(readScoutRoutineOfferLedger(h.actions.get(id)!.metadata?.offerLedger)?.posts).toHaveLength(1);
  });
});
