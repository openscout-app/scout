import { required } from "../../lib/shared/errors.ts";
import { expect, test } from "bun:test";
import { drawable, liveOf, modelWords, noteWords, orderWords, placeWords, planOf, railAt, stateWords, type Plan } from "./plan.ts";

const task = (key: string, needs: string[] = [], over: object = {}) => ({
  key, workId: key, title: `Task ${key}`, stage: null, lane: null, host: null, harness: null, model: null, summary: null, needs, feedsBackTo: [], readiness: needs.length ? "waiting" : "ready", ...over,
});
const board = (tasks: object[], over: object = {}) => required(planOf({ rootWorkId: "root", title: "Plan", tasks, backEdges: [], ...over }), "plan");
const worker = (index: number, over: object = {}) => ({ index, label: "claude", raw: "claude", stageRole: "worker", stageIndex: 0, harness: "claude", ...over });
const run = (mode: string, workers: object[], over: object = {}) => required(planOf({ dryRun: true, workId: "w", mode, title: "Run", brief: "The brief.", state: "planned", workers, synthesizer: null, ...over }), "plan");
const live = (plan: Plan, ...readiness: string[]) => liveOf(plan, readiness.map((entry, i) => ({ workId: plan.stages[i].id, readiness: entry })));

test("only a plan is a plan", () => {
  for (const other of [null, {}, { flightId: "flt-1", state: "queued" }, { dryRun: false, state: "active", workers: [worker(0)] }, { rootWorkId: "root", tasks: [] }]) expect(planOf(other)).toBeNull();
});

test("a model reads as its name, with the effort its id carries", () => {
  expect(["claude-opus-5-6", "claude-sonnet-4-20250514", "gpt-5.4-codex", "vendor/some-model-high"].map(modelWords)).toEqual([
    { name: "Opus 5.6", effort: null }, { name: "Sonnet 4", effort: null }, { name: "GPT-5.4 Codex", effort: null }, { name: "Some Model", effort: "high" },
  ]);
});

test("one rail draws a chain, one join or loops to one stage, and nothing else", () => {
  const chain = [task("a"), task("b", ["a"]), task("c", ["b"])];
  expect(drawable(board(chain))).toBe(true);
  expect(drawable(board([task("a"), task("b"), task("c", ["a", "b"]), task("d", ["c"])]))).toBe(true);
  expect(drawable(board([task("a"), task("b", ["a"], { feedsBackTo: ["a"] }), task("c", ["b"], { feedsBackTo: ["a"] })]))).toBe(true);

  // A fork, two starts that never meet, loops to two stages, a join with a loop, and a need from another plan.
  expect(drawable(board([task("a"), task("b", ["a"]), task("c", ["a"])]))).toBe(false);
  expect(drawable(board([task("a"), task("b")]))).toBe(false);
  expect(drawable(board([task("a"), task("b", ["a"], { feedsBackTo: ["a"] }), task("c", ["b"], { feedsBackTo: ["b"] })]))).toBe(false);
  expect(drawable(board([task("a"), task("b"), task("c", ["a", "b"], { feedsBackTo: ["a"] })]))).toBe(false);
  expect(drawable(board([task("a", ["work-elsewhere"]), task("b", ["a"])]))).toBe(false);
});

test("rows go in the order they can run, and a need that closes a cycle is a loop", () => {
  const plan = board([task("ship", ["check"]), task("make", ["check"]), task("check", ["make"])], { backEdges: ["check->make"] });
  expect(plan.stages.map(({ id, after, backTo }) => ({ id, after, backTo }))).toEqual([
    { id: "make", after: [], backTo: [] }, { id: "check", after: [1], backTo: [1] }, { id: "ship", after: [2], backTo: [] },
  ]);
  expect(drawable(plan)).toBe(true);
});

test("a lane is a host only when every lane names one", () => {
  const hosts = board([task("a", [], { lane: "Workstation", host: "workstation" }), task("b", ["a"], { lane: "build-host", host: "build-host" }), task("c", ["b"])], { localHost: "workstation" });
  expect([hosts.place, hosts.home, ...hosts.stages.map((stage) => placeWords(stage, hosts))]).toEqual(["Host", "workstation", "workstation", "build-host", "any host"]);
  const lanes = board([task("a", [], { lane: "api" }), task("b", ["a"], { lane: "build-host", host: "build-host" })], { localHost: "workstation" });
  expect([lanes.place, ...lanes.stages.map((stage) => stage.host)]).toEqual(["Lane", "api", "build-host"]);
  expect(noteWords(lanes, liveOf(lanes, []))).toBe("2 stages in 2 lanes. On the board, not started.");
  expect(board([task("a")]).place).toBeNull();
});

test("each mode of work_start names its rows, its order and who shares the brief", () => {
  const rows = (plan: Plan) => plan.stages.map((stage) => `${stage.name} after ${stage.after.join(",") || "-"}`);
  const relay = run("relay", [worker(0, { role: "architect", label: "architect" }), worker(1), worker(2)]);
  expect(rows(relay)).toEqual(["Architect after -", "Stage 2 after 1", "Stage 3 after 2"]);
  const bakeoff = run("bakeoff", [worker(0, { branchName: "try-1" }), worker(1, { branchName: "try-2" })], { synthesizer: worker(2, { stageRole: "synthesizer", stageIndex: 1 }) });
  expect(rows(bakeoff)).toEqual(["Contender 1 after -", "Contender 2 after -", "Judge after 1,2"]);
  expect(noteWords(bakeoff, liveOf(bakeoff, []))).toBe("3 agents, 2 branches. Nothing saved or started.");
  const pool = run("pool", ["One", "Two", "Three"].map((item, i) => worker(i, { stageRole: "item", item })));
  expect([pool.shared, ...pool.stages.map((stage) => stage.owns)]).toEqual([0, "One", "Two", "Three"]);
  expect(noteWords(pool, liveOf(pool, []))).toBe("3 items. Nothing saved or started.");
  const sweep = run("sweep", ["/home", "/settings", "/billing"].map((label, i) => worker(i, { label, stageRole: "page", stageIndex: i ? 1 : 0, harness: null })));
  expect(rows(sweep)).toEqual(["/home after -", "/settings after 1", "/billing after 1"]);
  expect([relay.shared, bakeoff.shared, sweep.shared]).toEqual([3, 2, 0]);
});

test("the words follow the plan from planned to done", () => {
  const plan = board([task("a", [], { stage: "Design" }), task("b", ["a"], { stage: "Build" }), task("c", ["b"], { stage: "Check", feedsBackTo: ["b"] })]);
  const say = (...readiness: string[]) => { const now = live(plan, ...readiness); return [...plan.stages.map((stage) => stateWords(plan, stage, now)), noteWords(plan, now)]; };
  expect(say("ready", "waiting", "waiting")).toEqual(["First", "After 1", "After 2", "3 stages. On the board, not started."]);
  expect(say("completed", "ready", "waiting")).toEqual(["Done", "Ready", "After 2", "1 of 3 done. Build is ready to start."]);
  expect(say("completed", "failed", "waiting")).toEqual(["Done", "Failed", "After 2", "1 of 3 done. Build failed."]);
  expect(say("completed", "ready", "review")).toEqual(["Done", "Ready", "In review", "1 of 3 done. Check sent it back to Build."]);
  // A review that has not sent anything back is only a review.
  expect(say("completed", "completed", "review")).toEqual(["Done", "Done", "In review", "2 of 3 done."]);
  expect(orderWords(plan, plan.stages[2])).toBe("Starts after Build. Can send work back to Build.");
});

test("the rail lights what is done, and the loop only while work is sent back", () => {
  const plan = board([task("a"), task("b", ["a"]), task("c", ["b"], { feedsBackTo: ["b"] })]);
  const cells = (...readiness: string[]) => plan.stages.map((stage) => railAt(plan, live(plan, ...readiness), stage.n));
  const [first, second, third] = cells("completed", "claimed", "review");
  expect(first).toEqual({ into: null, out: true, bus: null });
  expect(second).toEqual({ into: true, out: false, bus: { kind: "loop", up: null, down: true, tap: true, end: true } });
  expect(third).toEqual({ into: false, out: null, bus: { kind: "loop", up: true, down: null, tap: true, end: false } });
  expect(cells("completed", "claimed", "waiting")[1].bus).toMatchObject({ down: false, tap: false });

  const join = board([task("a"), task("b"), task("c", ["a", "b"])]);
  expect(join.stages.map((stage) => railAt(join, live(join, "completed", "claimed", "waiting"), stage.n).bus)).toEqual([
    { kind: "join", up: null, down: true, tap: true, end: false },
    { kind: "join", up: true, down: true, tap: false, end: false },
    { kind: "join", up: true, down: null, tap: false, end: true },
  ]);
});
