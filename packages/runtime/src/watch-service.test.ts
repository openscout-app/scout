import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type {
  AgentEndpoint, CollaborationRecord, ControlEvent, FlightRecord, InvocationRequest, ScoutDeliverRequest, ScoutDeliverResponse, ScoutShow,
} from "@openscout/protocol";

import { listRoleAssignments } from "./assigned-roles-store.js";
import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { loadCrewState } from "./crew.js";
import { RolePassService } from "./role-pass-service.js";
import { readRoleSlot } from "./role-slots-store.js";
import { assertAction } from "./sql-gate.js";
import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import { execSystemFile } from "./system-probes/exec.js";
import type { DiscoveredTranscript } from "./tail/types.js";
import { WATCH_FACT_LIMITS, observeWatch } from "./watch-facts.js";
import { emptyWatchState, readWatchState, readWatchStates, writeWatchState } from "./watch-state-store.js";

const HOUR = 3_600_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const answer = (value: unknown) => `Read the change.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const quiet = answer({ outcome: "quiet", points: [], resolved: [], clues: ["The inbox moved to src/ui."] });

function workItem(id: string, extra: Partial<CollaborationRecord> = {}): CollaborationRecord {
  return {
    id, kind: "work_item", title: `Card ${id}`, state: "working", acceptanceState: "none", createdById: "operator", ownerId: "lead",
    nextMoveOwnerId: "lead", createdAt: 1, updatedAt: 1, ...extra,
  } as CollaborationRecord;
}

const runGit = async (root: string, args: string[]) => (await execSystemFile("git", [
  "-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
], { timeoutMs: 20_000 })).stdout.trim();

/** One repository, copied into each test. */
let template = "";
beforeAll(async () => {
  template = mkdtempSync(join(tmpdir(), "scout-watch-template-"));
  for (const [path, text] of [["STORY.md", "The inbox shows one thing at a time.\n"], ["src/ui/inbox.ts", "export const items = 1;\n"], ["docs/notes.md", "notes\n"]] as const) {
    mkdirSync(dirname(join(template, path)), { recursive: true });
    writeFileSync(join(template, path), text);
  }
  await runGit(template, ["init", "-q", "-b", "main"]);
  await runGit(template, ["add", "."]);
  await runGit(template, ["commit", "-q", "-m", "Start"]);
});
afterAll(() => rmSync(template, { recursive: true, force: true }));

async function setup(crew: Record<string, unknown> = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "scout-watch-")));
  dirs.push(home);
  const root = join(home, "repo");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: string[]) => runGit(root, args);
  cpSync(template, root, { recursive: true });
  writeFileSync(join(home, "crew.json"), JSON.stringify({ version: 1, roles: { watcher: { runtime: "claude/opus" } }, ...crew }));

  const file = join(home, "control.sqlite");
  const world = {
    now: 10_000,
    records: new Map<string, CollaborationRecord>(),
    endpoints: [] as AgentEndpoint[],
    invocations: new Map<string, InvocationRequest>(),
    flights: new Map<string, FlightRecord>(),
    shows: [] as ScoutShow[],
    transcripts: [] as DiscoveredTranscript[],
    delivered: [] as ScoutDeliverRequest[],
  };
  let db!: ControlPlaneSqliteDatabase;
  let service!: RolePassService;
  const boot = () => {
    const opened = new Database(file) as unknown as ControlPlaneSqliteDatabase;
    migrateControlPlaneDatabaseSchema(opened);
    db = opened;
    service = new RolePassService({
      nodeId: "node-1",
      openDb: () => opened,
      work: { board: () => { throw new Error("no board"); } },
      runtime: {
        invocation: (id) => world.invocations.get(id),
        flightForInvocation: (id) => [...world.flights.values()].find((flight) => flight.invocationId === id),
        collaborationRecord: (id) => world.records.get(id),
      },
      invocations: () => world.invocations.values(),
      deliver: async (request) => {
        world.delivered.push(request);
        if (!request.invocationMetadata?.rolePass) return { kind: "delivery" } as ScoutDeliverResponse;
        const id = String(world.delivered.length);
        const invocation = {
          id: `inv-${id}`, requesterId: "system", requesterNodeId: "node-1", targetAgentId: `session-${id}`, action: "consult", task: request.body,
          ensureAwake: true, stream: false, createdAt: world.now, metadata: request.invocationMetadata,
        } as InvocationRequest;
        const flight = { id: `flight-${id}`, invocationId: invocation.id, requesterId: "system", targetAgentId: `session-${id}`, state: "running" } as FlightRecord;
        world.invocations.set(invocation.id, invocation);
        world.flights.set(flight.id, flight);
        return { kind: "delivery", flight, targetSessionId: `session-${id}` } as unknown as ScoutDeliverResponse;
      },
      publish: () => {},
      watch: {
        operatorActorId: "operator",
        sources: {
          records: () => world.records.values(), record: (id) => world.records.get(id), invocations: () => world.invocations.values(),
          endpoints: () => world.endpoints, shows: async (since) => world.shows.filter((show) => show.createdAt > since), transcripts: async () => world.transcripts,
        },
        sessions: async () => [],
        missionProject: () => root,
        crew: {
          state: (projectRoot) => loadCrewState({ projectRoot, globalPath: join(home, "crew.json") }),
          checker: { checkHarness: (harness) => ({ harness, available: true, state: "ready", detail: "ready" }) },
        },
      },
      now: () => world.now,
      setTimer: () => 1,
      clearTimer: () => {},
    });
  };
  boot();
  const passes = () => world.delivered.filter((request) => request.invocationMetadata?.rolePass);
  return {
    home, root, world, write, git, passes,
    get db() { return db; },
    get service() { return service; },
    restart: () => { service.stop(); (db as unknown as Database).close(); boot(); },
    messages: () => world.delivered.filter((request) => !request.invocationMetadata?.rolePass),
    commit: async (path: string, text: string, subject = `Change ${path}`) => {
      write(path, text);
      await git("add", ".");
      await git("commit", "-q", "-m", subject);
      return (await git("rev-parse", "HEAD")).slice(0, 12);
    },
    attach: async (watch: unknown = {}, scope: Parameters<NonNullable<RolePassService["watch"]>["attach"]>[0]["scope"] = { kind: "project", projectRoot: root }) => {
      const assignment = await service.watch!.attach({ watch, scope, assignedById: "operator" });
      await service.watch!.look(assignment.id, "cadence");
      return assignment;
    },
    /** One interval later. */
    tick: async (ms = HOUR) => { world.now += ms; await service.watch!.sweep(); },
    finish: async (output: string, state: FlightRecord["state"] = "completed") => {
      const flight = [...world.flights.values()].at(-1)!;
      Object.assign(flight, { state, output });
      service.applyTerminalFlight(db, flight, world.invocations.get(flight.invocationId));
      await Bun.sleep(0);
    },
  };
}

describe("watcher gate", () => {
  test("nothing changed costs nothing, and a change waits for its interval", async () => {
    const h = await setup();
    const watcher = await h.attach({ every: "1h" });
    expect(readWatchState(h.db, watcher.id)).toMatchObject({ lastOutcome: "baseline", quietChecks: 0 });

    await h.tick();
    await h.tick();
    expect(h.world.delivered).toEqual([]);
    expect(readWatchState(h.db, watcher.id)).toMatchObject({ lastOutcome: "unchanged", quietChecks: 2, lastCheckedAt: h.world.now });

    await h.commit("src/ui/inbox.ts", "export const items = 2;\n");
    await h.tick(HOUR / 2);
    expect(h.world.delivered).toEqual([]);
    await h.tick(HOUR / 2);
    expect(h.passes()).toHaveLength(1);
  });

  test("with paths set, only a commit under them wakes the watcher, once for all of them", async () => {
    const h = await setup();
    const watcher = await h.attach({ paths: ["src/ui"] });
    await h.commit("docs/notes.md", "more notes\n");
    await h.tick();
    expect(h.world.delivered).toEqual([]);
    // The commit was seen, so the next look starts after it.
    expect(readWatchState(h.db, watcher.id).stamp!.lanes[h.root]).toBe(await h.git("rev-parse", "HEAD"));

    await h.commit("src/ui/inbox.ts", "export const items = 3;\n", "Show three items");
    await h.commit("docs/notes.md", "even more\n", "Write notes");
    const last = await h.commit("src/ui/row.ts", "export const row = 1;\n", "Add a row");
    await h.tick();
    expect(h.passes()).toHaveLength(1);
    const { body } = h.passes()[0]!;
    expect(body).toContain(`commit:${last}`);
    expect(body).toContain("file:src/ui/row.ts");
    expect(body).toContain("+export const items = 3;");
    expect(body).not.toContain("docs/notes.md");
    expect(body).not.toContain("Write notes");

    // The pass holds the lock, and its answer moves the stamp past everything it was shown.
    await h.tick();
    await h.finish(quiet);
    await h.tick();
    expect(h.passes()).toHaveLength(1);
  });

  test("a linked worktree is a lane of the project", async () => {
    const h = await setup();
    await h.attach();
    const lane = join(h.home, "lane");
    await h.git("worktree", "add", "-q", "-b", "topic", lane);
    await h.tick();
    expect(h.world.delivered).toEqual([]);
    writeFileSync(join(lane, "src/ui/inbox.ts"), "export const items = 9;\n");
    await h.git("-C", lane, "commit", "-q", "-am", "Try nine");
    await h.tick();
    expect(h.passes()[0]!.body).toContain('"branch": "topic"');
  });

  test("a card wakes the watcher when a reader would notice, not on a heartbeat", async () => {
    const h = await setup();
    h.world.records.set("work-1", workItem("work-1", { metadata: { projectRoot: h.root } }));
    h.world.records.set("work-2", workItem("work-2", { metadata: { projectRoot: "/elsewhere" } }));
    await h.attach();
    h.world.records.set("work-1", workItem("work-1", { metadata: { projectRoot: h.root }, updatedAt: 99_999, progress: { percent: 40 } } as never));
    h.world.records.set("work-2", workItem("work-2", { metadata: { projectRoot: "/elsewhere" }, state: "review" } as never));
    await h.tick();
    expect(h.world.delivered).toEqual([]);
    h.world.records.set("work-1", workItem("work-1", { metadata: { projectRoot: h.root }, state: "review" } as never));
    await h.tick();
    expect(h.passes()[0]!.body).toContain("card:work-1");
    expect(h.passes()[0]!.body).not.toContain("work-2");
  });

  test("a changed anchor and a published show each wake the watcher", async () => {
    const h = await setup();
    await h.attach({ anchors: ["STORY.md", "https://example.com/take/3"] });
    h.write("STORY.md", "The inbox shows two things.\n");
    await h.tick();
    expect(h.passes()).toHaveLength(1);
    expect(h.passes()[0]!.body).toContain('"changedSinceLastLook": true');
    await h.finish(quiet);
    h.world.shows.push({ id: "show-1", title: "Inbox take", agentId: "dev", projectRoot: h.root, worktree: h.root, sourcePath: "a.png", createdAt: h.world.now + 1 } as ScoutShow);
    await h.tick();
    expect(h.passes()).toHaveLength(2);
    expect(h.passes()[1]!.body).toContain("show:show-1");
  });

  test("a person's words wake the watcher; an ask Scout delivered does not", async () => {
    const h = await setup();
    const path = join(h.home, "session.jsonl");
    const line = (text: string, at: number) => `${JSON.stringify({ type: "user", timestamp: new Date(at).toISOString(), sessionId: "native-1", message: { role: "user", content: text } })}\n`;
    writeFileSync(path, line("Old words", 5_000));
    const refresh = () => {
      const { size, mtimeMs } = statSync(path);
      h.world.transcripts = [{ source: "claude", transcriptPath: path, sessionId: "native-1", cwd: h.root, project: "repo", harness: "unattributed", mtimeMs, size }];
    };
    refresh();
    await h.attach();
    h.world.invocations.set("inv-ask", { id: "inv-ask", requesterId: "lead", requesterNodeId: "node-1", targetAgentId: "dev", action: "execute", task: "Tighten the row spacing", ensureAwake: true, stream: false, createdAt: 1 } as InvocationRequest);
    appendFileSync(path, line("Tighten the row spacing", h.world.now + 1));
    refresh();
    await h.tick();
    expect(h.world.delivered).toEqual([]);

    appendFileSync(path, line("Make the inbox show everything at once", h.world.now + 1));
    refresh();
    await h.tick();
    expect(h.passes()).toHaveLength(1);
    expect(h.passes()[0]!.body).toContain("Make the inbox show everything at once");
    expect(h.passes()[0]!.body).not.toContain("Old words");
  });
});

describe("watcher pass", () => {
  test("runs in a fresh read-only background session, as a workload for a project", async () => {
    const h = await setup({ setups: { "design-watcher": { instructions: "Hold the row spacing.", every: "4h" } } });
    const watcher = await h.attach("design-watcher");
    await h.commit("src/ui/inbox.ts", "export const items = 2;\n");
    await h.tick(4 * HOUR);
    expect(h.passes()[0]).toMatchObject({
      requesterId: "system", target: { kind: "project_path", projectPath: h.root }, intent: "consult",
      execution: { harness: "claude", model: "opus", session: "new", placement: "background", permissionProfile: "observe", executionMode: "workload", workload: "role-pass:watcher" },
      invocationMetadata: { rolePass: watcher.id, rolePassRoleId: "watcher", agentRunSource: "schedule" },
    });
    expect(h.passes()[0]!.body).toContain("Hold the row spacing.");
  });

  test("a warm setup resumes its last session, and starts fresh when that session is gone", async () => {
    const h = await setup();
    await h.attach({ session: "warm" });
    await h.commit("src/ui/inbox.ts", "2\n");
    await h.tick();
    await h.finish(quiet);
    h.world.endpoints.push({ id: "e", agentId: "session-1", state: "idle" } as AgentEndpoint);
    await h.commit("src/ui/inbox.ts", "3\n");
    await h.tick();
    expect(h.passes()[1]!.execution).toMatchObject({ session: "existing", targetSessionId: "session-1" });
    await h.finish(quiet);
    h.world.endpoints.length = 0;
    await h.commit("src/ui/inbox.ts", "4\n");
    await h.tick();
    expect(h.passes()[2]!.execution).toMatchObject({ session: "new" });
  });

  test("quiet sends nothing and hands its clues to the next look, across a restart", async () => {
    const h = await setup();
    const watcher = await h.attach();
    await h.commit("src/ui/inbox.ts", "2\n");
    await h.tick();
    await h.finish(quiet);
    expect(h.messages()).toEqual([]);
    expect(readRoleSlot(h.db, watcher.id)).toBeNull();
    const before = readWatchState(h.db, watcher.id);

    h.restart();
    expect(readWatchState(h.db, watcher.id)).toEqual(before);
    await h.tick();
    expect(h.passes()).toHaveLength(1);
    await h.commit("src/ui/inbox.ts", "3\n");
    await h.tick();
    expect(h.passes()[1]!.body).toContain("The inbox moved to src/ui.");
  });

  test("a pass that ended while the runtime was down is settled on the next look", async () => {
    const h = await setup();
    const watcher = await h.attach();
    await h.commit("src/ui/inbox.ts", "2\n");
    await h.tick();
    Object.assign([...h.world.flights.values()].at(-1)!, { state: "completed", output: quiet });
    h.restart();
    await h.tick();
    expect(h.passes()).toHaveLength(1);
    expect(readWatchState(h.db, watcher.id)).toMatchObject({ pending: null, clues: ["The inbox moved to src/ui."] });
  });

  test("a failed pass keeps the change for the next look, and stops after three until something new lands", async () => {
    const h = await setup();
    const watcher = await h.attach();
    const commit = await h.commit("src/ui/inbox.ts", "2\n");
    for (let look = 0; look < 5; look += 1) {
      await h.tick();
      if (h.service.runningPass(watcher.id)) await h.finish("I could not decide.");
    }
    expect(h.passes()).toHaveLength(3);
    expect(h.passes()[2]!.body).toContain(commit);
    expect(h.service.watch!.statuses([watcher]).get(watcher.id)!.held).toContain("scout role run");
    await h.commit("src/ui/inbox.ts", "3\n");
    await h.tick();
    expect(h.passes()).toHaveLength(4);
    expect(h.passes()[3]!.body).toContain(commit);
  });

  test("opening a page never looks; a manual run looks now", async () => {
    const h = await setup();
    const watcher = await h.attach();
    expect(await h.service.ensure(watcher.id)).toEqual({ flightId: null, started: false, behind: false });
    expect(await h.service.ensure(watcher.id, "if_changed")).toMatchObject({ started: false });
    expect(h.world.delivered).toEqual([]);
    expect(await h.service.ensure(watcher.id, "always")).toMatchObject({ started: true, flightId: "flight-1" });
    expect(await h.service.ensure(watcher.id)).toMatchObject({ started: false, flightId: "flight-1" });
  });
});

describe("watcher findings", () => {
  const bend = (cites: string[], extra: Record<string, unknown> = {}) => answer({
    outcome: "finding", points: [{ key: "one-thing", kind: "bend", text: "The inbox now lists every item, and the story shows one.", cites, ...extra }], resolved: [], clues: [],
  });

  test("a bend goes to the owner of the card once, and is not repeated on the same baseline", async () => {
    const h = await setup();
    h.world.records.set("work-1", workItem("work-1", { metadata: { projectRoot: h.root } }));
    h.world.endpoints.push({ id: "e", agentId: "lead", state: "idle", cwd: h.root } as AgentEndpoint);
    const watcher = await h.attach({ anchors: ["STORY.md"] });
    await h.commit("src/ui/inbox.ts", "2\n");
    await h.tick();
    await h.finish(bend(["file:src/ui/inbox.ts", "file:made-up.ts"], { workId: "work-1" }));
    expect(h.messages()).toHaveLength(1);
    expect(h.messages()[0]).toMatchObject({ targetAgentId: "lead", intent: "tell", ensureAwake: false });
    expect(h.messages()[0]!.body).toContain("The inbox now lists every item");
    // A cite that was not in the facts is dropped.
    expect(readRoleSlot(h.db, watcher.id)!.sentences).toEqual([{ text: "The inbox now lists every item, and the story shows one.", cites: ["file:src/ui/inbox.ts"] }]);
    expect(readWatchState(h.db, watcher.id).outbox).toEqual([]);

    h.restart();
    await h.commit("src/ui/inbox.ts", "3\n");
    await h.tick();
    expect(h.passes()[1]!.body).toContain('"key": "one-thing"');
    await h.finish(bend(["file:src/ui/inbox.ts"]));
    expect(h.messages()).toHaveLength(1);

    // The goal moved, so the same point is news again.
    h.write("STORY.md", "Two at a time.\n");
    await h.tick();
    await h.finish(bend(["anchor:STORY.md"]));
    expect(h.messages()).toHaveLength(2);

    // The code settled it: the slot clears without a message.
    await h.commit("src/ui/inbox.ts", "4\n");
    await h.tick();
    await h.finish(answer({ outcome: "quiet", points: [], resolved: ["one-thing"], clues: [] }));
    expect(readRoleSlot(h.db, watcher.id)!.sentences).toEqual([]);
    expect(h.messages()).toHaveLength(2);
  });

  test("a long finding still lands, and one that cites nothing it was shown is asked again", async () => {
    const h = await setup();
    const watcher = await h.attach();
    await h.commit("src/ui/inbox.ts", "2\n");
    await h.tick();
    await h.finish(bend(["file:made-up.ts"]));
    expect(readWatchState(h.db, watcher.id)).toMatchObject({ lastOutcome: "failed", failures: { count: 1 } });
    await h.tick();
    await h.finish(bend(["file:src/ui/inbox.ts"], { text: "The inbox lists every item. ".repeat(20) }));
    expect(readWatchState(h.db, watcher.id)).toMatchObject({ lastOutcome: "finding", failures: null });
    expect(h.messages()).toHaveLength(1);
    expect(readRoleSlot(h.db, watcher.id)!.sentences[0]!.text).toStartWith("The inbox lists every item.");
  });

  test("a point about a person's words never reaches a worker", async () => {
    const h = await setup();
    h.world.records.set("work-1", workItem("work-1", { metadata: { projectRoot: h.root } }));
    h.world.endpoints.push({ id: "e", agentId: "lead", state: "idle", cwd: h.root } as AgentEndpoint);
    const path = join(h.home, "s.jsonl");
    writeFileSync(path, "");
    await h.attach({ anchors: ["STORY.md"] });
    writeFileSync(path, `${JSON.stringify({ type: "user", timestamp: new Date(h.world.now + 1).toISOString(), sessionId: "native-1", message: { role: "user", content: "Show everything at once" } })}\n`);
    h.world.transcripts = [{ source: "claude", transcriptPath: path, sessionId: "native-1", cwd: h.root, project: "repo", harness: "unattributed", mtimeMs: Date.now(), size: statSync(path).size }];
    await h.tick();
    const turn = /turn:[\w-]+/.exec(h.passes()[0]!.body)![0];
    const point = (key: string) => ({ key, kind: "bend", text: "The steer asks for everything; the story shows one.", cites: [turn], workId: "work-1" });
    await h.finish(answer({ outcome: "finding", points: [point("a"), point("b")], resolved: [], clues: [] }));
    expect(h.messages()).toHaveLength(1);
    expect(h.messages()[0]).toMatchObject({ targetAgentId: "operator", operatorSignal: { kind: "notify", blocking: false } });
    expect(h.messages()[0]!.body).toContain("Nothing was changed");
    expect(await h.git("status", "--porcelain")).toBe("");
  });

  test("a message the runtime refuses is sent again on the next sweep", async () => {
    const h = await setup();
    const watcher = await h.attach();
    writeWatchState(h.db, watcher.id, { ...readWatchState(h.db, watcher.id), outbox: [{ requestId: "tell-1", to: { kind: "operator" }, body: "Hello", attempts: 1 }] }, 1);
    h.restart();
    await h.service.watch!.sweep();
    expect(h.messages().map((message) => message.requestId)).toEqual(["tell-1"]);
    expect(readWatchState(h.db, watcher.id).outbox).toEqual([]);
  });
});

describe("watcher assignments", () => {
  const mission = { kind: "mission", missionId: "work-run-1" } as const;

  test("a mission watcher is ordinary work, follows its own cards, and stops when the mission ends", async () => {
    const h = await setup();
    h.world.records.set("work-run-1", workItem("work-run-1"));
    h.world.records.set("child", workItem("child", { parentId: "work-run-1" }));
    h.world.records.set("other", workItem("other"));
    const watcher = await h.attach({}, mission);
    expect(watcher).toMatchObject({ agentId: "watcher:watcher", metadata: { watch: { executionMode: "work", every: "1h", session: "fresh", runtime: "claude/opus" } } });

    h.world.records.set("other", workItem("other", { state: "review" } as never));
    await h.tick();
    expect(h.world.delivered).toEqual([]);
    h.world.records.set("child", workItem("child", { state: "review" } as never));
    await h.tick();
    expect(h.passes()[0]!.execution).toMatchObject({ executionMode: "work" });
    expect(h.passes()[0]!.execution).not.toHaveProperty("workload");

    const done = workItem("work-run-1", { state: "done" } as never);
    h.world.records.set("work-run-1", done);
    h.service.noteEvent({ id: "e", kind: "collaboration.upserted", ts: 1, actorId: "system", payload: { record: done } } as ControlEvent);
    expect(listRoleAssignments(h.db, { roleId: "watcher", activeOnly: true })).toEqual([]);
    // The pass that was running reports into nothing.
    await h.finish(answer({ outcome: "finding", points: [{ key: "a", kind: "bend", text: "Late.", cites: ["card:child"] }], resolved: [], clues: [] }));
    expect(h.messages()).toEqual([]);
    await h.tick();
    expect(h.passes()).toHaveLength(1);
  });

  test("a mission that ended while the runtime was down stops its watcher on the next sweep", async () => {
    const h = await setup();
    h.world.records.set("work-run-1", workItem("work-run-1"));
    await h.attach({}, mission);
    h.world.records.set("work-run-1", workItem("work-run-1", { state: "cancelled" } as never));
    h.restart();
    await h.service.watch!.sweep();
    expect(listRoleAssignments(h.db, { roleId: "watcher", activeOnly: true })).toEqual([]);
    await expect(h.attach({}, mission)).rejects.toThrow("already cancelled");
  });

  test("one watcher per scope unless asked otherwise; changing it keeps what it saw", async () => {
    const h = await setup({ setups: { design: {} } });
    const watcher = await h.attach();
    await h.commit("src/ui/inbox.ts", "2\n");
    expect((await h.attach({ every: "30m" })).id).toBe(watcher.id);
    expect(h.world.delivered).toHaveLength(1);
    await expect(h.attach("design")).rejects.toThrow("already has watcher(s)");
    const second = await h.service.watch!.attach({ watch: "design", scope: { kind: "project", projectRoot: h.root }, assignedById: "operator", enforceSingleHolder: false });
    expect(second.id).not.toBe(watcher.id);
  });

  test("a setup in crew.json runs nothing until it is attached", async () => {
    const h = await setup({ setups: { design: { every: "5m" } } });
    await h.commit("src/ui/inbox.ts", "2\n");
    await h.tick();
    expect(h.world.delivered).toEqual([]);
    expect(listRoleAssignments(h.db, { roleId: "watcher" })).toEqual([]);
  });

  test("refuses what cannot run, and says how to fix it", async () => {
    const h = await setup();
    await expect(h.attach("missing")).rejects.toThrow('no watcher setup "missing"');
    await expect(h.attach({ seat: "stylist" })).rejects.toThrow("scout crew set stylist");
    await expect(h.attach({ every: "1m" })).rejects.toThrow("every");
    await expect(h.attach({ instructions: { file: "brief.md" } })).rejects.toThrow("brief.md was not found");
    writeFileSync(join(h.home, "crew.json"), JSON.stringify({
      version: 1,
      roles: { watcher: { runtime: "claude/opus" } },
      setups: { watcher: { path: ["src"], every: "5m" } },
    }));
    await expect(h.attach("watcher")).rejects.toThrow('unknown field "path"');
    writeFileSync(join(h.home, "crew.json"), JSON.stringify({ version: 1, roles: { watcher: { runtime: "kimi" } } }));
    await expect(h.attach()).rejects.toThrow("read-only");
    expect(listRoleAssignments(h.db, { roleId: "watcher" })).toEqual([]);
  });

  test("a mission finishing while the pass brief is prepared launches zero passes", async () => {
    let releaseSessions!: () => void;
    let enteredSessions!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSessions = resolve; });
    const entered = new Promise<void>((resolve) => { enteredSessions = resolve; });
    const h = await setup();
    (h.service.watch as unknown as { deps: { sessions: () => Promise<unknown[]> } }).deps.sessions = async () => {
      enteredSessions();
      await gate;
      return [];
    };
    h.world.records.set("mission-race", workItem("mission-race"));
    const watcher = await h.attach({}, { kind: "mission", missionId: "mission-race" });
    await h.commit("src/ui/inbox.ts", "export const items = 2;\n");

    const tick = h.tick();
    await entered;
    const done = workItem("mission-race", { state: "done" } as never);
    h.world.records.set("mission-race", done);
    h.service.noteEvent({ id: "end", kind: "collaboration.upserted", ts: h.world.now, actorId: "operator", payload: { record: done } } as ControlEvent);
    expect(listRoleAssignments(h.db, { roleId: "watcher", activeOnly: true })).toEqual([]);

    releaseSessions();
    await tick;
    expect(h.passes()).toHaveLength(0);
    expect(readWatchState(h.db, watcher.id).pending).toBeNull();
  });
});

describe("watcher bounds and edge cases", () => {
  test("heartbeats above cardsMax stay quiet, overflow transcripts defer cleanly, bracket routes match literally, and large anchors hash content", async () => {
    const h = await setup();
    const totalCards = WATCH_FACT_LIMITS.cardsMax + 5;
    for (let index = 0; index < totalCards; index += 1) {
      h.world.records.set(`card-${index}`, workItem(`card-${index}`, {
        updatedAt: totalCards - index,
        metadata: { projectRoot: h.root },
      }));
    }
    const sources = {
      records: () => h.world.records.values(),
      record: (id: string) => h.world.records.get(id),
      invocations: () => h.world.invocations.values(),
      endpoints: () => h.world.endpoints,
      shows: async () => [],
      transcripts: async () => h.world.transcripts,
    };
    const binding = { projectRoot: h.root, paths: [] as string[], anchors: [] as string[] };
    const scope = { kind: "project" as const, projectRoot: h.root };

    const baseCards = await observeWatch({ binding, scope, prior: null, priorDigest: "", sources, now: 1_000 });
    expect(baseCards.changed).toBe(false);
    const tailId = `card-${totalCards - 1}`;
    h.world.records.set(tailId, workItem(tailId, { updatedAt: 9_000, progress: { percent: 35 }, metadata: { projectRoot: h.root } } as never));
    const afterHeartbeat = await observeWatch({ binding, scope, prior: baseCards.stamp, priorDigest: baseCards.digest, sources, now: 2_000 });
    expect(afterHeartbeat.changed).toBe(false);
    expect(afterHeartbeat.cards).toEqual([]);

    // 41 new transcripts: 40 read on look 1, the 41st deferred and read on look 2.
    const t0 = Date.now() - 60_000;
    const baseTurns = await observeWatch({ binding, scope, prior: null, priorDigest: "", sources, now: t0 });
    const totalTranscripts = WATCH_FACT_LIMITS.transcriptsMax + 1;
    for (let index = 0; index < totalTranscripts; index += 1) {
      const path = join(h.home, `t-${index}.jsonl`);
      const sessionId = `session-${index}`;
      writeFileSync(path, `${JSON.stringify({ type: "user", timestamp: new Date(t0 + 1_000 + index).toISOString(), sessionId, message: { role: "user", content: `Direction ${index}` } })}\n`);
      utimesSync(path, (t0 + 2_000 + index) / 1_000, (t0 + 2_000 + index) / 1_000);
      const st = statSync(path);
      h.world.transcripts.push({ source: "claude", transcriptPath: path, sessionId, cwd: h.root, project: "repo", harness: "unattributed", mtimeMs: st.mtimeMs, size: st.size });
    }
    const firstTurns = await observeWatch({ binding, scope, prior: baseTurns.stamp, priorDigest: baseTurns.digest, sources, now: t0 + 5_000 });
    expect(firstTurns.turns).toHaveLength(WATCH_FACT_LIMITS.transcriptsMax);
    expect(firstTurns.unread).toHaveLength(1);
    const secondTurns = await observeWatch({ binding, scope, prior: firstTurns.stamp, priorDigest: firstTurns.digest, sources, now: t0 + 6_000 });
    expect(secondTurns.turns).toHaveLength(1);
    expect(secondTurns.unread).toEqual([]);
    const thirdTurns = await observeWatch({ binding, scope, prior: secondTurns.stamp, priorDigest: secondTurns.digest, sources, now: t0 + 7_000 });
    expect(thirdTurns.changed).toBe(false);

    // Bracket route paths (`app/[id]`) match literally rather than as character class `[id]`.
    await h.commit("app/[id]/page.tsx", "export const page = 1;\n");
    await h.commit("app/i/page.tsx", "export const i = 1;\n");
    const bracketBinding = { projectRoot: h.root, paths: ["app/[id]"], anchors: ["BIG.bin"] };
    const bigPath = join(h.root, "BIG.bin");
    writeFileSync(bigPath, Buffer.alloc(WATCH_FACT_LIMITS.anchorBytesMax + 64, 1));
    const baseBracket = await observeWatch({ binding: bracketBinding, scope, prior: null, priorDigest: "", sources, now: t0 + 8_000 });
    await h.commit("app/i/page.tsx", "export const i = 2;\n");
    const bigStat = statSync(bigPath);
    utimesSync(bigPath, bigStat.atime, new Date(bigStat.mtimeMs + 60_000));
    const quietBracket = await observeWatch({ binding: bracketBinding, scope, prior: baseBracket.stamp, priorDigest: baseBracket.digest, sources, now: t0 + 9_000 });
    expect(quietBracket.changed).toBe(false);

    const keepStat = statSync(bigPath);
    writeFileSync(bigPath, Buffer.alloc(WATCH_FACT_LIMITS.anchorBytesMax + 64, 2));
    utimesSync(bigPath, keepStat.atime, keepStat.mtime);
    const changedLargeAnchor = await observeWatch({ binding: bracketBinding, scope, prior: quietBracket.stamp, priorDigest: quietBracket.digest, sources, now: t0 + 10_000 });
    expect(changedLargeAnchor.changed).toBe(true);
    expect(changedLargeAnchor.anchors[0]!.changed).toBe(true);

    await h.commit("app/[id]/page.tsx", "export const page = 2;\n");
    const changedBracket = await observeWatch({ binding: bracketBinding, scope, prior: changedLargeAnchor.stamp, priorDigest: changedLargeAnchor.digest, sources, now: t0 + 11_000 });
    expect(changedBracket.changed).toBe(true);
    expect(changedBracket.lanes.flatMap((lane) => lane.files.map((file) => file.path))).toEqual(["app/[id]/page.tsx"]);
  });
});

test("the states of any number of watchers are one keyed read", async () => {
  const h = await setup();
  for (let index = 0; index < 60; index += 1) writeWatchState(h.db, `role-${index}`, emptyWatchState(), 1);
  const ids = Array.from({ length: 20 }, (_, index) => `role-${index}`);
  expect(assertAction(h.db as never, () => readWatchStates(h.db, ids).size, { statements: 1, rows: 20, bytes: 20_000 })).toBe(20);
});
