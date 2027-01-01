import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listLiveActivityPushTokens } from "@openscout/runtime/mobile-push";
import { SQLiteControlPlaneStore } from "../../../../../../runtime/src/sqlite-store.ts";

import { closeDb } from "../../../../db/internal/db.ts";
import { resetLiveActivitySessionReadsForTests } from "./live-activity-read.ts";
import { bridgeRouter } from "./router.ts";

// One phone among a busy host's runs, through the real router and database.
const ENV = [
  "OPENSCOUT_HOME", "OPENSCOUT_CONTROL_HOME", "OPENSCOUT_BROKER_URL", "OPENSCOUT_BROKER_INTERNAL_URL",
  "OPENSCOUT_BROKER_SOCKET_PATH", "OPENSCOUT_OPERATOR_NAME", "OPENSCOUT_NODE_NAME",
] as const;
const original = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
const root = mkdtempSync(join(tmpdir(), "scout-live-activity-read-"));
let sessionReply: () => Response = () => Response.json({ error: "session_not_observed" }, { status: 404 });
let broker: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  broker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/v1/observed-sessions/brief") return sessionReply();
    if (path.startsWith("/v1/actor/")) return Response.json({ record: { displayName: "Agent One" } });
    return Response.json([{
      id: "need-desk", kind: "question", state: "open", createdById: "agent-1", conversationId: "dm-desk",
      title: "Desk question", createdAt: Date.now(), metadata: { operatorNeedMessageId: "m-1" },
    }]);
  } });
  process.env.OPENSCOUT_HOME = root;
  process.env.OPENSCOUT_CONTROL_HOME = root;
  process.env.OPENSCOUT_BROKER_URL = process.env.OPENSCOUT_BROKER_INTERNAL_URL = broker.url.origin;
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(root, "no-socket");
  process.env.OPENSCOUT_OPERATOR_NAME = "operator";
  process.env.OPENSCOUT_NODE_NAME = "studio";

  const store = new SQLiteControlPlaneStore(join(root, "control-plane.sqlite"));
  try {
    const now = Date.now();
    store.upsertNode({ id: "node-1", meshId: "mesh-1", name: "Test node", advertiseScope: "local", registeredAt: now });
    store.upsertActor({ id: "operator", kind: "person", displayName: "Operator" });
    store.upsertActor({ id: "agent-1", kind: "agent", displayName: "Agent One" });
    store.upsertAgent({
      id: "agent-1", kind: "agent", definitionId: "agent-1", displayName: "Agent One", agentClass: "general",
      capabilities: ["chat"], wakePolicy: "on_demand", homeNodeId: "node-1", authorityNodeId: "node-1", advertiseScope: "local",
    });
    for (const [name, startedAt] of [["desk", now - 1_000], ["phone", now - 5_000]] as const) {
      store.upsertConversation({
        id: `dm-${name}`, kind: "direct", title: name, visibility: "private", shareMode: "local",
        authorityNodeId: "node-1", participantIds: ["agent-1", "operator"],
      });
      store.recordInvocation({
        id: `inv-${name}`, requesterId: "operator", requesterNodeId: "node-1", targetAgentId: "agent-1", action: "consult",
        task: `Sent from the ${name}`, conversationId: `dm-${name}`, ensureAwake: true, stream: false, createdAt: startedAt,
      });
      store.recordFlight({
        id: `flight-${name}`, invocationId: `inv-${name}`, requesterId: "operator", targetAgentId: "agent-1", state: "running", startedAt,
      });
    }
  } finally {
    store.close();
  }
});

afterAll(() => {
  closeDb();
  broker.stop(true);
  for (const key of ENV) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
  rmSync(root, { recursive: true, force: true });
});

const phone = () => bridgeRouter.createCaller({
  bridge: { getSessionSummaries: () => [] }, deviceId: "phone-1", trustedPeer: true, secureTransport: true,
} as never).mobile;

test("a phone sees the run it sent and none of the work started at the desk", async () => {
  const mine = await phone().liveActivityState({ tracked: [{ flightId: "flight-phone", conversationId: "dm-phone" }] });
  expect(mine).toMatchObject({
    state: { working: 1, asking: 0, headline: "Sent from the phone" },
    complete: true,
    items: [{ flightId: "flight-phone", active: true }],
  });
  expect((await phone().liveActivityState({ tracked: [] })).state).toBeNull();
  // Following the desk's thread brings in its run and its question.
  expect((await phone().liveActivityState({ tracked: [{ conversationId: "dm-desk" }] })).state)
    .toMatchObject({ working: 1, asking: 1, headline: "Agent One is asking" });
});

test("a terminal session is read from the runtime, and a failed read is not an ending", async () => {
  const tracked = [{ sessionId: "native-1", harness: "claude" }];
  expect(await phone().liveActivityState({ tracked })).toMatchObject({ state: null, complete: true, items: [{ active: false }] });

  resetLiveActivitySessionReadsForTests();
  sessionReply = () => Response.json({ error: "session_brief_busy" }, { status: 503 });
  expect(await phone().liveActivityState({ tracked })).toMatchObject({ state: null, complete: false, items: [{ active: true }] });

  sessionReply = () => Response.json({ title: "Tidy notes", activity: { state: "working" } });
  expect(await phone().liveActivityState({ tracked })).toMatchObject({ state: { working: 1, headline: "Tidy notes" }, complete: true });
});

test("a registration keeps its scope, and a list the host can't hold is refused", async () => {
  const token = { kind: "update" as const, pushToken: "ab".repeat(32), appBundleId: "app", apnsEnvironment: "development" as const };
  await phone().liveActivitySync({ ...token, tracked: [{ flightId: "flight-phone" }], shared: true });
  expect(listLiveActivityPushTokens()).toMatchObject([{ tracked: [{ flightId: "flight-phone" }], shared: true }]);
  await phone().liveActivitySync(token);
  expect(listLiveActivityPushTokens()).toMatchObject([{ tracked: null, shared: false }]);
  await expect(phone().liveActivitySync({ ...token, tracked: Array.from({ length: 33 }, () => ({ flightId: "f" })) })).rejects.toThrow();
});
