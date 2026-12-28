import { Database } from "bun:sqlite";
import { assertAction } from "./sql-gate.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LIVE_ACTIVITY_MAX_TRACKED_ITEMS,
  closeMobilePushDb,
  liveActivityContentState,
  liveActivityPushTargets,
  listLiveActivityPushTokens,
  hasLiveActivityPushTokens,
  liveActivityTargetCounts,
  resetLiveActivityStartsForTests,
  sameLiveActivityContent,
  sendLiveActivityPush,
  syncLiveActivityPushToken,
  type LiveActivityTrackedItem,
  type ScoutWorkActivityState,
} from "./mobile-push.ts";

const ENV_KEYS = [
  "OPENSCOUT_CONTROL_HOME",
  "OPENSCOUT_PUSH_RELAY_URL",
  "OPENSCOUT_PUSH_RELAY_SESSION",
  "OPENSCOUT_PUSH_RELAY_MESH_ID",
  "OPENSCOUT_APNS_TEAM_ID",
  "OPENSCOUT_APNS_KEY_ID",
  "OPENSCOUT_APNS_PRIVATE_KEY",
  "OPENSCOUT_APNS_PRIVATE_KEY_BASE64",
  "OPENSCOUT_APNS_PRIVATE_KEY_PATH",
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
let root = "";

const UPDATE_TOKEN = "a".repeat(64);
const START_TOKEN = "b".repeat(64);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openscout-live-activity-"));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.OPENSCOUT_CONTROL_HOME = root;
  process.env.OPENSCOUT_PUSH_RELAY_URL = "https://push.example.test";
  process.env.OPENSCOUT_PUSH_RELAY_SESSION = "osn_session_test";
  resetLiveActivityStartsForTests();
});

afterEach(() => {
  closeMobilePushDb();
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function state(overrides: Partial<ScoutWorkActivityState> = {}): ScoutWorkActivityState {
  return {
    working: 2,
    asking: 1,
    headline: "Approve the migration?",
    detail: "api · build-host",
    harness: "claude",
    since: Date.UTC(2026, 0, 1, 12, 0, 0),
    readAt: Date.UTC(2026, 0, 1, 12, 5, 0),
    ...overrides,
  };
}

function registerToken(
  kind: "update" | "start",
  pushToken: string,
  options: { deviceId?: string; tracked?: LiveActivityTrackedItem[]; shared?: boolean } = {},
) {
  return syncLiveActivityPushToken({
    deviceId: "phone-1",
    ...options,
    kind,
    appBundleId: "app.openscout.scout",
    apnsEnvironment: "development",
    pushToken,
    activityId: kind === "update" ? "activity-1" : null,
  });
}

function captureRelay(response: () => Response = () => Response.json({ delivered: true, status: 200 })) {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  globalThis.fetch = (async (input, init) => {
    urls.push(String(input));
    bodies.push(JSON.parse(String(init?.body)));
    return response();
  }) as typeof fetch;
  return { bodies, urls };
}

describe("Live Activity content state", () => {
  test("encodes dates as seconds since 2001-01-01, as the phone's decoder expects", () => {
    const encoded = liveActivityContentState(state());
    expect(encoded).toEqual({
      working: 2,
      asking: 1,
      headline: "Approve the migration?",
      detail: "api · build-host",
      harness: "claude",
      since: Date.UTC(2026, 0, 1, 12, 0, 0) / 1000 - 978_307_200,
      readAt: Date.UTC(2026, 0, 1, 12, 5, 0) / 1000 - 978_307_200,
    });
  });

  test("omits optional keys rather than sending null", () => {
    const encoded = liveActivityContentState(state({ harness: null, since: null }));
    expect("harness" in encoded).toBe(false);
    expect("since" in encoded).toBe(false);
  });

  test("a new read time alone is not a content change", () => {
    expect(sameLiveActivityContent(state(), state({ readAt: Date.now() }))).toBe(true);
    expect(sameLiveActivityContent(state(), state({ asking: 2 }))).toBe(false);
    expect(sameLiveActivityContent(null, state())).toBe(false);
  });
});

describe("Live Activity push tokens", () => {
  test("keeps one token per device and kind, and removes it on an empty token", () => {
    registerToken("update", UPDATE_TOKEN);
    registerToken("update", "c".repeat(64));
    registerToken("start", START_TOKEN);
    const db = new Database(join(root, "control-plane.sqlite"), { readonly: true });
    try {
      const budget = { statements: 1, rows: 1, bytes: 128 };
      expect(assertAction(db, () => hasLiveActivityPushTokens(db), budget)).toBe(true);
      expect(assertAction(db, () => liveActivityTargetCounts(db), budget))
        .toEqual({ liveActivityStartTargets: 1, liveActivityUpdateTargets: 1 });
    } finally { db.close(); }
    expect(listLiveActivityPushTokens().map((token) => [token.kind, token.pushToken]).sort()).toEqual([
      ["start", START_TOKEN],
      ["update", "c".repeat(64)],
    ]);

    expect(registerToken("update", "").removed).toBe(true);
    expect(listLiveActivityPushTokens().map((token) => token.kind)).toEqual(["start"]);
  });

  test("keeps what the phone tracks, and null for an app that sends no list", () => {
    registerToken("update", UPDATE_TOKEN);
    expect(listLiveActivityPushTokens()[0]).toMatchObject({ tracked: null, shared: false });

    registerToken("update", UPDATE_TOKEN, {
      tracked: [{ flightId: " flight-1 ", harness: "claude" }, { harness: "codex" }, { sessionId: "" }],
      shared: true,
    });
    expect(listLiveActivityPushTokens()[0]).toMatchObject({
      tracked: [{ flightId: "flight-1", harness: "claude" }],
      shared: true,
    });

    registerToken("update", UPDATE_TOKEN, {
      tracked: Array.from({ length: 50 }, (_, index) => ({ flightId: `flight-${index}` })),
    });
    expect(listLiveActivityPushTokens()[0]?.tracked).toHaveLength(LIVE_ACTIVITY_MAX_TRACKED_ITEMS);
  });

  test("an unreadable list tracks nothing rather than everything", () => {
    registerToken("update", UPDATE_TOKEN, { tracked: [{ flightId: "flight-1" }] });
    const db = new Database(join(root, "control-plane.sqlite"));
    db.run("UPDATE live_activity_push_tokens SET tracked_json = '{'");
    db.close();
    expect(listLiveActivityPushTokens()[0]?.tracked).toEqual([]);
  });

  test("a token table from before the filter gains it and keeps its rows", () => {
    const db = new Database(join(root, "control-plane.sqlite"), { create: true });
    db.exec(`CREATE TABLE live_activity_push_tokens (
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL, kind TEXT NOT NULL, activity_id TEXT,
      app_bundle_id TEXT NOT NULL, apns_environment TEXT NOT NULL, push_token TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO live_activity_push_tokens VALUES
        ('la-old', 'phone-1', 'update', 'activity-1', 'app.openscout.scout', 'development', '${UPDATE_TOKEN}', 1);`);
    db.close();
    expect(listLiveActivityPushTokens()).toMatchObject([{ id: "la-old", tracked: null, shared: false }]);
    registerToken("update", UPDATE_TOKEN, { tracked: [{ flightId: "flight-1" }] });
    expect(listLiveActivityPushTokens()).toMatchObject([{ id: "la-old", tracked: [{ flightId: "flight-1" }] }]);
  });

  test("pushes go to the running activity, and to a start token only when it tracks something", () => {
    registerToken("start", START_TOKEN);
    expect(liveActivityPushTargets()).toEqual([]);
    registerToken("start", START_TOKEN, { tracked: [] });
    expect(liveActivityPushTargets()).toEqual([]);
    registerToken("start", START_TOKEN, { tracked: [{ sessionId: "session-1" }] });
    expect(liveActivityPushTargets().map((token) => token.kind)).toEqual(["start"]);
    registerToken("update", UPDATE_TOKEN, { tracked: [{ sessionId: "session-1" }] });
    expect(liveActivityPushTargets().map((token) => token.kind)).toEqual(["update"]);
  });
});

describe("Live Activity pushes through the relay", () => {
  test("updates a running activity with its token and the encoded state", async () => {
    registerToken("update", UPDATE_TOKEN);
    registerToken("start", START_TOKEN);
    const relay = captureRelay();

    const result = await sendLiveActivityPush(state(), { priority: 10, now: Date.UTC(2026, 0, 1, 12, 5, 0) });

    expect(result).toMatchObject({ attemptedCount: 1, deliveredCount: 1, failedCount: 0 });
    expect(relay.urls).toEqual(["https://push.example.test/v1/push/live-activity"]);
    expect(relay.bodies[0]).toMatchObject({
      deviceId: "phone-1",
      activityToken: UPDATE_TOKEN,
      event: "update",
      priority: 10,
      contentState: liveActivityContentState(state()),
      staleDate: Date.UTC(2026, 0, 1, 12, 20, 0) / 1000,
    });
    expect(relay.bodies[0]?.alert).toBeUndefined();
  });

  test("ends the activity when there is nothing to show, then forgets its token", async () => {
    registerToken("update", UPDATE_TOKEN);
    const relay = captureRelay();

    await sendLiveActivityPush(null);

    expect(relay.bodies[0]).toMatchObject({ event: "end", activityToken: UPDATE_TOKEN });
    expect(relay.bodies[0]?.contentState).toBeUndefined();
    expect(listLiveActivityPushTokens()).toEqual([]);
    expect(hasLiveActivityPushTokens()).toBe(false);
  });

  test("a settled state ends the activity but stays up for a few minutes", async () => {
    registerToken("update", UPDATE_TOKEN, { tracked: [{ flightId: "flight-1" }] });
    const relay = captureRelay();
    const now = Date.UTC(2026, 0, 1, 12, 5, 0);
    const settled = state({ working: 0, asking: 0, headline: "Refactor the router", since: null });

    await sendLiveActivityPush(settled, { now });

    expect(relay.bodies[0]).toMatchObject({
      event: "end",
      contentState: liveActivityContentState(settled),
      dismissalDate: now / 1000 + 5 * 60,
    });
    expect(listLiveActivityPushTokens()).toEqual([]);
  });

  test("a host that shares the activity never ends it", async () => {
    registerToken("update", UPDATE_TOKEN, { tracked: [{ flightId: "flight-1" }], shared: true });
    const relay = captureRelay();

    await sendLiveActivityPush(null);
    expect(relay.bodies).toEqual([]);

    await sendLiveActivityPush(state({ working: 0, asking: 0 }));
    expect(relay.bodies.map((body) => body.event)).toEqual(["update"]);
    expect(listLiveActivityPushTokens()).toHaveLength(1);
  });

  test("never starts an activity for a phone that says nothing about what it tracks", async () => {
    registerToken("start", START_TOKEN);
    const relay = captureRelay();

    expect((await sendLiveActivityPush(state(), { priority: 10 })).attemptedCount).toBe(0);
    expect((await sendLiveActivityPush(state(), { tokens: listLiveActivityPushTokens() })).attemptedCount).toBe(0);
    expect(relay.bodies).toEqual([]);
  });

  test("starts an activity once with an alert where the phone has only a start token", async () => {
    registerToken("start", START_TOKEN, { tracked: [{ sessionId: "session-1" }] });
    const relay = captureRelay();

    await sendLiveActivityPush(state());
    await sendLiveActivityPush(state({ asking: 2 }));

    expect(relay.bodies).toHaveLength(1);
    expect(relay.bodies[0]).toMatchObject({
      event: "start",
      activityToken: START_TOKEN,
      priority: 10,
      alert: { title: "Scout", body: "An agent is asking for input." },
    });
  });

  test("never starts an activity just to end it", async () => {
    registerToken("start", START_TOKEN, { tracked: [{ sessionId: "session-1" }] });
    const relay = captureRelay();

    const result = await sendLiveActivityPush(null);

    expect(result.attemptedCount).toBe(0);
    expect(relay.bodies).toEqual([]);
  });

  test("drops a token APNs no longer accepts", async () => {
    registerToken("update", UPDATE_TOKEN);
    captureRelay(() => Response.json({ delivered: false, status: 410, reason: "Unregistered" }));

    const result = await sendLiveActivityPush(state());

    expect(result.failures).toEqual([
      { deviceId: "phone-1", tokenSuffix: UPDATE_TOKEN.slice(-8), status: 410, reason: "Unregistered" },
    ]);
    expect(listLiveActivityPushTokens()).toEqual([]);
  });

  test("reports a rate limit from the relay", async () => {
    registerToken("update", UPDATE_TOKEN);
    captureRelay(() => new Response("slow down", {
      status: 429,
      headers: { "retry-after": "30", "x-ratelimit-window": "user_minute" },
    }));

    const result = await sendLiveActivityPush(state());

    expect(result).toMatchObject({ rateLimited: true, retryAfterSeconds: 30, rateLimitWindow: "user_minute" });
    expect(listLiveActivityPushTokens()).toHaveLength(1);
  });

  test("without a relay or APNs key, skips and says the config is missing", async () => {
    delete process.env.OPENSCOUT_PUSH_RELAY_URL;
    delete process.env.OPENSCOUT_PUSH_RELAY_SESSION;
    registerToken("update", UPDATE_TOKEN);

    const result = await sendLiveActivityPush(state());

    expect(result).toMatchObject({ attemptedCount: 1, skippedCount: 1, configMissing: true });
  });
});
