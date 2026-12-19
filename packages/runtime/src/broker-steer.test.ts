import { afterEach, describe, expect, test } from "bun:test";
import type { MessageRecord, ScoutAttribution } from "@openscout/protocol";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";
import { createSteerRecorder, SqliteSteerIdempotencyStore } from "./broker-steer.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createDb(): ControlPlaneSqliteTransactionalDatabase {
  const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  cleanups.push(() => db.close?.());
  return db;
}

describe("createSteerRecorder with durable pre-actuation reservations", () => {
  test("persists pre-actuation reservation, preserves original attribution.via across restarts, and rejects mismatched prompt/target/turnGeneration", async () => {
    const db = createDb();
    const messages = new Map<string, MessageRecord>();
    let actuations = 0;

    const originalAttribution: ScoutAttribution = {
      actorId: "person.bea",
      rootActorId: "person.bea",
      source: "scoped",
      via: { shareId: "share_89f1", shareRevision: 2, grantId: "grant_1", grantIssuerId: "owner_1", deviceId: "dev_1" },
    };

    const recorder1 = createSteerRecorder({
      nodeId: "host-a",
      createId: () => "msg-rand",
      read: (id) => messages.get(id),
      post: async (msg) => {
        messages.set(msg.id, msg);
      },
      reservations: new SqliteSteerIdempotencyStore(db),
    });

    const first = await recorder1(
      {
        target: "session",
        sessionId: "sess-1",
        conversationId: "conv-1",
        options: {
          prompt: "Add restart safety test",
          attribution: originalAttribution,
          requestId: "req-steer-1",
          turnGeneration: 3,
          allowRemoteForward: false,
        },
      },
      async () => {
        actuations++;
        return { ok: true, acted: true, method: "protocol:codex_turn_steer", transport: "codex_app_server" };
      },
    );
    expect(first.ok).toBe(true);
    expect(first.acted).toBe(true);
    expect(first.attribution).toEqual(originalAttribution);
    expect(actuations).toBe(1);

    // Simulate process restart (fresh recorder over same SQLite DB, even with empty message map).
    const recorder2 = createSteerRecorder({
      nodeId: "host-a",
      createId: () => "msg-rand-2",
      read: () => undefined,
      post: async () => {},
      reservations: new SqliteSteerIdempotencyStore(db),
    });

    // Replay with a different attribution object must return ORIGINAL attribution and never re-actuate.
    const replay = await recorder2(
      {
        target: "session",
        sessionId: "sess-1",
        options: {
          prompt: "Add restart safety test",
          attribution: { actorId: "person.bea", rootActorId: "person.bea", source: "local-admin" },
          requestId: "req-steer-1",
          turnGeneration: 3,
          allowRemoteForward: false,
        },
      },
      async () => {
        actuations++;
        return { ok: true, acted: true, method: "protocol:codex_turn_steer", transport: "codex_app_server" };
      },
    );
    expect(replay.ok).toBe(true);
    expect(replay.attribution).toEqual(originalAttribution);
    expect(actuations).toBe(1);

    // Reusing requestId with changed prompt, target, or turnGeneration returns request_id_conflict.
    const conflictPrompt = await recorder2(
      {
        target: "session",
        sessionId: "sess-1",
        options: {
          prompt: "Different prompt",
          attribution: originalAttribution,
          requestId: "req-steer-1",
          turnGeneration: 3,
          allowRemoteForward: false,
        },
      },
      async () => {
        actuations++;
        return { ok: true, acted: true, method: "protocol:codex_turn_steer", transport: "codex_app_server" };
      },
    );
    expect(conflictPrompt).toMatchObject({ ok: false, acted: false, reason: "request_id_conflict" });

    const conflictGen = await recorder2(
      {
        target: "session",
        sessionId: "sess-1",
        options: {
          prompt: "Add restart safety test",
          attribution: originalAttribution,
          requestId: "req-steer-1",
          turnGeneration: 4,
          allowRemoteForward: false,
        },
      },
      async () => {
        actuations++;
        return { ok: true, acted: true, method: "protocol:codex_turn_steer", transport: "codex_app_server" };
      },
    );
    expect(conflictGen).toMatchObject({ ok: false, acted: false, reason: "request_id_conflict" });
    expect(actuations).toBe(1);
  });

  test("reports steer_delivery_uncertain when a persisted pre-actuation reservation never settled (crash recovery)", async () => {
    const db = createDb();
    const store = new SqliteSteerIdempotencyStore(db);
    let actuations = 0;

    // Seed an unsettled reservation simulating a crash right after reserve() and during actuate().
    const attribution: ScoutAttribution = { actorId: "operator", rootActorId: "operator", source: "local-admin" };
    const recorder1 = createSteerRecorder({
      nodeId: "host-a",
      createId: () => "msg-1",
      read: () => undefined,
      post: async () => {},
      reservations: store,
    });

    await expect(
      recorder1(
        {
          target: "session",
          sessionId: "sess-crash",
          options: { prompt: "Stop and recheck", attribution, requestId: "req-crash-1", allowRemoteForward: false },
        },
        async () => {
          actuations++;
          throw new Error("simulated_process_crash");
        },
      ),
    ).rejects.toThrow("simulated_process_crash");

    // Retry after restart must NOT blindly re-actuate — it returns uncertain: true!
    const retry = await recorder1(
      {
        target: "session",
        sessionId: "sess-crash",
        options: { prompt: "Stop and recheck", attribution, requestId: "req-crash-1", allowRemoteForward: false },
      },
      async () => {
        actuations++;
        return { ok: true, acted: true, method: "protocol:codex_turn_steer", transport: "codex_app_server" };
      },
    );
    expect(retry).toMatchObject({
      ok: false,
      acted: false,
      uncertain: true,
      reason: "steer_delivery_uncertain",
      attribution,
    });
    expect(actuations).toBe(1);
  });
});

test("enabling durable reservations preserves an existing steer receipt", async () => {
  const db = createDb();
  const messages = new Map<string, MessageRecord>();
  let calls = 0;
  const input = {
    target: "session",
    sessionId: "sess-1",
    conversationId: "conv-1",
    options: {
      prompt: "Add a regression test",
      attribution: { actorId: "person.bea", rootActorId: "person.bea", source: "local-admin" },
      requestId: "req-steer-1",
      allowRemoteForward: false,
    },
  } as const;
  const act = async () => {
    calls++;
    return { ok: true, acted: true, method: "protocol:codex_turn_steer", transport: "codex_app_server" } as const;
  };
  const deps = {
    nodeId: "host-a",
    createId: () => "msg-test",
    read: (id: string) => messages.get(id),
    post: async (msg: MessageRecord) => { messages.set(msg.id, msg); },
  };
  const before = createSteerRecorder(deps);
  expect((await before(input, act)).ok).toBe(true);
  expect(messages.size).toBe(1);
  const after = createSteerRecorder({ ...deps, reservations: new SqliteSteerIdempotencyStore(db) });
  expect((await after(input, act)).ok).toBe(true);
  expect(calls).toBe(1);

  const retry = (options: object) => after({ ...input, options: { ...input.options, ...options } }, act);
  expect(await retry({ turnGeneration: 3 })).toMatchObject({ ok: false, reason: "request_id_conflict" });

  // Messages from older releases carry neither the target nor the turn generation.
  const [id, message] = [...messages][0]!;
  const { target: _target, targetId: _targetId, turnGeneration: _turnGeneration, ...metadata } = message.metadata!;
  messages.set(id, { ...message, metadata });
  expect(await retry({ turnGeneration: 3 })).toMatchObject({ ok: true, messageId: id, method: "protocol:codex_turn_steer" });
  expect(await retry({ prompt: "Something else" })).toMatchObject({ ok: false, reason: "request_id_conflict" });
  expect(calls).toBe(1);
});
