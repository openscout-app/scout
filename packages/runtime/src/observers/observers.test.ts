import { afterEach, describe, expect, test } from "bun:test";
import type { ScoutDeliverRequest, ScoutDeliverResponse } from "@openscout/protocol";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateControlPlaneDatabaseSchema } from "../control-plane-migrations.js";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { FakeVercelBoard } from "../test-support/fake-vercel-board.js";
import { BrokerVercelBoardService } from "../vercel-board/service.js";
import {
  createBoardObserverAdapter,
  createObserverConfigReader,
  normalizeObserverSpec,
  ObserverSupervisor,
  parseObserverCredentialRef,
  type ObserverAdapter,
  type ObserverStatus,
} from "./index.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function createDb(): ControlPlaneSqliteTransactionalDatabase {
  const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  migrateControlPlaneDatabaseSchema(db);
  cleanup.push(() => db.close?.());
  return db;
}

function acceptedDelivery(flightId: string): ScoutDeliverResponse {
  return {
    accepted: true,
    invocationId: `inv-${flightId}`,
    flightId,
    targetAgentId: "astra",
  } as unknown as ScoutDeliverResponse;
}

describe("Declarative observer config", () => {
  test("parses credential references and rejects raw tokens", () => {
    expect(parseObserverCredentialRef("secret_cli:scout-hosted-board")).toEqual({
      backend: "secret_cli",
      key: "scout-hosted-board",
    });
    expect(parseObserverCredentialRef("env:BOARD_TOKEN")).toEqual({ backend: "env", key: "BOARD_TOKEN" });
    expect(parseObserverCredentialRef("file:/tmp/board.token")).toEqual({ backend: "file", key: "/tmp/board.token" });
    expect(parseObserverCredentialRef({ backend: "env", key: "BOARD_TOKEN" })).toEqual({ backend: "env", key: "BOARD_TOKEN" });
    expect(parseObserverCredentialRef("eyJhbGciOiJIUzI1NiJ9.raw.jwt")).toBeNull();
    expect(parseObserverCredentialRef("unknown:key")).toBeNull();
  });

  test("normalizes hosted-board, vercel-board, and future observer kinds", () => {
    const hosted = normalizeObserverSpec(
      {
        id: "personal-chat",
        kind: "hosted-board",
        url: "https://board.openscout.app/t/space123",
        credential: "secret_cli:scout-hosted-board",
      },
      "config.json",
      0,
    );
    expect(hosted.problem).toBeUndefined();
    expect(hosted.entry?.spec).toMatchObject({
      id: "personal-chat",
      kind: "hosted-board",
      enabled: true,
      url: "https://board.openscout.app/t/space123",
      credential: { backend: "secret_cli", key: "scout-hosted-board" },
      followMode: "board",
      channels: ["general"],
      probe: false,
    });

    const linear = normalizeObserverSpec(
      { id: "eng-linear", kind: "linear", team: "ENG", credential: "secret_cli:linear" },
      "config.json",
      1,
    );
    expect(linear.problem).toBeUndefined();
    expect(linear.entry?.spec).toMatchObject({ id: "eng-linear", kind: "linear", enabled: true });

    const invalid = normalizeObserverSpec(
      { id: "bad", kind: "hosted-board", url: "https://board.openscout.app/t/space123", credential: "raw-token" },
      "config.json",
      2,
    );
    expect(invalid.entry).toBeUndefined();
    expect(invalid.problem?.message).toContain("credential reference");
  });

  test("merges config files by precedence, supports env overrides, and preserves last good entries on syntax error", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-observers-cfg-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const configPath = join(dir, "config.json");
    const observersPath = join(dir, "observers.json");

    writeFileSync(configPath, JSON.stringify({
      observers: [
        { id: "shared", kind: "hosted-board", url: "https://board.example/t/a", credential: "env:TOK_A" },
        { id: "only-config", kind: "linear", workspace: "acme" },
      ],
    }));
    writeFileSync(observersPath, JSON.stringify([
      { id: "shared", kind: "hosted-board", url: "https://board.example/t/b", credential: "env:TOK_B", channels: ["general", "design"] },
    ]));

    const readConfig = createObserverConfigReader({
      sources: [{ path: configPath }, { path: observersPath, allowTopLevelArray: true }],
      env: {
        OPENSCOUT_OBSERVER_HOSTED_BOARD_URL: "https://board.example/t/envspace",
        OPENSCOUT_OBSERVER_HOSTED_BOARD_CREDENTIAL: "env:TOK_ENV",
        OPENSCOUT_OBSERVER_HOSTED_BOARD_ID: "env-space",
      },
    });

    const first = readConfig();
    expect(first.problems).toEqual([]);
    expect(first.entries.map(e => e.spec.id).sort()).toEqual(["env-space", "only-config", "shared"]);
    const shared = first.entries.find(e => e.spec.id === "shared")!.spec as any;
    expect(shared.url).toBe("https://board.example/t/b");
    expect(shared.channels).toEqual(["general", "design"]);

    // Simulate a broken hand-edit in observers.json: last good entries stay intact and a problem is reported.
    writeFileSync(observersPath, "{ broken json");
    const bumped = new Date(Date.now() + 2_000);
    utimesSync(observersPath, bumped, bumped);
    const second = readConfig();
    expect(second.problems).toHaveLength(1);
    expect(second.problems[0]!.source).toBe(observersPath);
    expect((second.entries.find(e => e.spec.id === "shared")!.spec as any).url).toBe("https://board.example/t/b");
  });
});

describe("ObserverSupervisor reconciliation", () => {
  test("reconciles additions, updates, disables, removals, unsupported kinds, and isolated adapter errors", async () => {
    let rawSpecs: Record<string, unknown>[] = [
      { id: "obs-ok", kind: "custom", target: "v1" },
      { id: "obs-fail", kind: "flaky" },
      { id: "obs-future", kind: "linear" },
    ];
    let flakyShouldFail = true;
    const events: string[] = [];

    const customAdapter: ObserverAdapter = {
      kind: "custom",
      async reconcile(spec) {
        events.push(`reconcile:${spec.id}:${spec.target}`);
        return { id: spec.id, kind: "custom", enabled: true, state: "observing", detail: String(spec.target) };
      },
      async stop(id) {
        events.push(`stop:${id}`);
      },
      async status(id): Promise<ObserverStatus | null> {
        return { id, kind: "custom", enabled: true, state: "observing" };
      },
    };
    const flakyAdapter: ObserverAdapter = {
      kind: "flaky",
      async reconcile(spec) {
        if (flakyShouldFail) throw new Error("upstream 503");
        return { id: spec.id, kind: "flaky", enabled: true, state: "observing" };
      },
      async stop(id) {
        events.push(`stop:${id}`);
      },
      async status(id) {
        return { id, kind: "flaky", enabled: true, state: "observing" };
      },
    };

    const supervisor = new ObserverSupervisor({
      reconcileIntervalMs: 0,
      readConfig: () => ({
        entries: rawSpecs.map(s => normalizeObserverSpec(s, "test.json").entry!),
        problems: [],
      }),
    })
      .register(customAdapter)
      .register(flakyAdapter);

    // 1. Initial reconcile: custom starts, flaky fails without blocking custom, linear is marked unsupported.
    const snap1 = await supervisor.reconcileNow();
    expect(events).toEqual(["reconcile:obs-ok:v1"]);
    expect(snap1.observers.map(o => [o.id, o.state])).toEqual([
      ["obs-fail", "error"],
      ["obs-future", "unsupported"],
      ["obs-ok", "observing"],
    ]);

    // 2. Unchanged config does not re-reconcile obs-ok, but retries obs-fail once upstream recovers.
    flakyShouldFail = false;
    const snap2 = await supervisor.reconcileNow();
    expect(events).toEqual(["reconcile:obs-ok:v1"]);
    expect(snap2.observers.find(o => o.id === "obs-fail")?.state).toBe("observing");

    // 3. Updating obs-ok re-reconciles it; disabling obs-fail stops it; removing obs-future drops it.
    rawSpecs = [
      { id: "obs-ok", kind: "custom", target: "v2" },
      { id: "obs-fail", kind: "flaky", enabled: false },
    ];
    const snap3 = await supervisor.reconcileNow();
    expect(events).toEqual(["reconcile:obs-ok:v1", "stop:obs-fail", "reconcile:obs-ok:v2"]);
    expect(snap3.observers.map(o => [o.id, o.state, o.enabled])).toEqual([
      ["obs-fail", "paused", false],
      ["obs-ok", "observing", true],
    ]);

    // 4. Stopping the supervisor stops all active adapters.
    await supervisor.stop();
    expect(events).toEqual(["reconcile:obs-ok:v1", "stop:obs-fail", "reconcile:obs-ok:v2", "stop:obs-ok"]);
  });

  test("hosted-board adapter reconciles from declarative config without mutating connections.json and wakes on @mention", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-observers-board-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const connectionsDir = join(dir, "connections");
    const observersFile = join(dir, "observers.json");
    const db = createDb();
    const board = new FakeVercelBoard();
    const deliveries: ScoutDeliverRequest[] = [];

    const boardService = new BrokerVercelBoardService({
      nodeId: "node-declarative-1",
      operatorId: "operator",
      database: db,
      connectionsDirectory: connectionsDir,
      recordWork: async () => undefined,
      work: () => undefined,
      workItems: () => [],
      persistActor: async () => undefined,
      flight: () => undefined,
      autoStart: false,
      fetch: board.fetch,
      credentialOptions: { env: { HOSTED_BOARD_TOK: board.token } },
      localAgents: () => [{ id: "astra", handle: "astra", profile: "astra" }],
      roomRouterDebounceMs: 0,
      deliver: async (request) => {
        deliveries.push(request);
        return acceptedDelivery(`flt-${deliveries.length}`);
      },
    });
    cleanup.push(() => boardService.stop());

    writeFileSync(observersFile, JSON.stringify([
      {
        id: "personal-chat",
        kind: "hosted-board",
        label: "Personal Hosted Chat",
        url: "http://127.0.0.1:9/board",
        credential: "env:HOSTED_BOARD_TOK",
        channels: ["general"],
      },
    ]));

    const supervisor = new ObserverSupervisor({
      reconcileIntervalMs: 0,
      readConfig: createObserverConfigReader({
        sources: [{ path: observersFile, allowTopLevelArray: true }],
        env: {},
      }),
    })
      .register(createBoardObserverAdapter("hosted-board", boardService))
      .register(createBoardObserverAdapter("vercel-board", boardService));
    cleanup.push(() => supervisor.stop());

    const snap = await supervisor.start();
    expect(snap.observers).toHaveLength(1);
    expect(snap.observers[0]).toMatchObject({
      id: "personal-chat",
      kind: "hosted-board",
      label: "Personal Hosted Chat",
      state: "observing",
      enabled: true,
    });

    // Declarative observer does not write to imperative connections.json, yet shows up in boardService.status().
    expect(existsSync(join(connectionsDir, "connections.json"))).toBe(false);
    const boardStatuses = await boardService.status();
    expect(boardStatuses.map(s => s.id)).toEqual(["personal-chat"]);

    // Verify live @mention wake works on the declaratively connected board.
    await boardService.pump("personal-chat");
    board.createTask({ channel: "general", text: "@astra check declarative wake", by: "local:user:teammate" });
    await boardService.pump("personal-chat");
    await boardService.flushRoomRouter("personal-chat");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.target).toEqual({ kind: "agent_id", agentId: "astra" });

    // Removing the observer from observers.json cleanly disconnects it from the broker.
    writeFileSync(observersFile, "[]");
    const bumped = new Date(Date.now() + 2_000);
    utimesSync(observersFile, bumped, bumped);
    const afterRemove = await supervisor.reconcileNow();
    expect(afterRemove.observers).toEqual([]);
    expect(await boardService.status()).toEqual([]);
  });
});
