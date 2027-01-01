import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrokerDaemonTestHarness } from "../../../../runtime/src/test-helpers/broker-daemon-harness.test.ts";
import { bridgeRouter } from "../pairing/runtime/bridge/router.ts";
import { createScoutSession, getScoutMobileSessions, getScoutMobileSessionSnapshot, type CreateScoutSessionInput } from "./service.ts";

// A new thread from the phone while this host holds worker starts for memory.
// The runtime is a real one on its own state. Holding its launch budget in the
// "recovering" state queues every start without putting the host under load.

type Snapshot = {
  flights: Record<string, { id: string; state: string; metadata?: { dispatchOutcome?: { reason?: string } } }>;
  messages: Record<string, { conversationId: string; actorId: string; body: string }>;
};

/** The phone gives up on a new thread after 60 seconds. Recording one takes a fraction of this. */
const ANSWER_WITHIN_MS = 10_000;

const broker = createBrokerDaemonTestHarness();
const root = realpathSync(mkdtempSync(join(tmpdir(), "scout-queued-create-")));
const project = join(root, "project");
const controlHome = join(root, "control");
const support = join(controlHome, "support");
const workerLog = join(root, "workers.log");
const environment = {
  OPENSCOUT_HOME: join(root, "home"),
  OPENSCOUT_CONTROL_HOME: controlHome,
  OPENSCOUT_SUPPORT_DIRECTORY: support,
  OPENSCOUT_RELAY_HUB: join(controlHome, "relay"),
  OPENSCOUT_BROKER_SOCKET_PATH: join(controlHome, "broker.sock"),
  OPENSCOUT_ATTRIBUTION_KEY_FILE: join(controlHome, "attribution-key"),
  OPENSCOUT_CLAUDE_BIN: join(root, "claude"),
  OPENSCOUT_CLAUDE_CARDLESS_TRANSPORT: "claude_stream_json",
  OPENSCOUT_CLAUDE_TRANSPORT: "claude_stream_json",
};
const before = { ...process.env };

beforeAll(() => {
  for (const directory of [join(project, ".git"), support]) mkdirSync(directory, { recursive: true });
  writeFileSync(environment.OPENSCOUT_CLAUDE_BIN, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";
if (process.argv.includes("stream-json")) appendFileSync(${JSON.stringify(workerLog)}, "start\\n");
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "fake-" + process.pid }));
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (line.trim()) console.log(JSON.stringify({ type: "result", result: "done" }));
}
`);
  chmodSync(environment.OPENSCOUT_CLAUDE_BIN, 0o755);
  Object.assign(process.env, environment);
});

afterAll(() => {
  for (const key of [...Object.keys(environment), "OPENSCOUT_BROKER_URL", "OPENSCOUT_NODE_ID"]) {
    if (before[key] === undefined) delete process.env[key];
    else process.env[key] = before[key];
  }
  rmSync(root, { recursive: true, force: true });
});

const workersStarted = () => existsSync(workerLog) ? readFileSync(workerLog, "utf8").trim().split("\n").length : 0;

function setLaunchHold(held: boolean): void {
  const budget = new Database(join(support, "launch-admission.sqlite"), { create: true });
  try {
    budget.exec("PRAGMA busy_timeout=1000");
    budget.exec("CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY, nextStart INTEGER NOT NULL, recovering INTEGER NOT NULL, normalSince INTEGER, sampledAt INTEGER NOT NULL)");
    budget.query("INSERT OR REPLACE INTO budget VALUES (1, 0, ?, NULL, ?)").run(held ? 1 : 0, Date.now());
  } finally { budget.close(); }
}

async function readRecords(baseUrl: string) {
  const { flights, messages } = await broker.readSnapshot<Snapshot>(baseUrl);
  return { flights: Object.values(flights), asks: Object.values(messages).filter((message) => message.actorId === "operator") };
}

async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await Bun.sleep(100)) if (await ready()) return;
  throw new Error(`Timed out waiting until ${what}`);
}

async function answeredInTime<T>(create: Promise<T>): Promise<T> {
  const answer = await Promise.race([create, Bun.sleep(ANSWER_WITHIN_MS).then(() => null)]);
  if (answer === null) throw new Error("The phone was still waiting for an answer");
  return answer;
}

test.skipIf(process.platform !== "darwin")("a start queued for memory answers the phone at once and runs one worker when memory frees up", async () => {
  setLaunchHold(true);
  const { baseUrl, nodeId } = await broker.startBroker({ controlHome });
  process.env.OPENSCOUT_BROKER_URL = baseUrl;
  process.env.OPENSCOUT_NODE_ID = nodeId;
  const request: CreateScoutSessionInput = {
    workspaceId: project, harness: "claude", forceNew: true,
    clientMessageId: "phone-launch-1", seed: { instructions: "Check the build" },
  };

  const phone = bridgeRouter.createCaller({ bridge: {} as never, cwd: project, deviceId: "phone-1" }).mobile;

  // The second request is the phone sending again before the first one answered.
  const [thread, resent] = await answeredInTime(Promise.all([phone.createSession(request), phone.createSession(request)]));
  const { conversationId } = thread.session;
  expect(thread.flightId).toBeTruthy();
  expect(resent).toEqual(thread);

  await until("the start is queued", async () => (await readRecords(baseUrl)).flights[0]?.state === "queued");
  const queued = await readRecords(baseUrl);
  expect(queued.asks).toMatchObject([{ conversationId, body: "Check the build" }]);
  expect(queued.flights).toMatchObject([
    { id: thread.flightId, metadata: { dispatchOutcome: { reason: "host_launch_admission" } } },
  ]);
  expect(workersStarted()).toBe(0);

  // The thread says what it is waiting for, without claiming to be working.
  const waiting = await getScoutMobileSessionSnapshot(conversationId);
  expect(waiting.turns.at(-1)?.id).toBe(`flight:${thread.flightId}`);
  expect(waiting.turns.at(-1)?.blocks[0]?.block.text).toContain("host memory");
  expect(waiting.currentTurnId).toBeNull();
  expect((await getScoutMobileSessions()).map((session) => session.id)).toContain(conversationId);

  // A restarted pairing process has only the runtime's record of the key to go on.
  const restarted: typeof import("./service.ts") = await import(`./service.ts?restarted`);
  expect(restarted.createScoutSession).not.toBe(createScoutSession);
  const afterRestart = await answeredInTime(restarted.createScoutSession(request, project, "phone-1"));
  expect([afterRestart.session.conversationId, afterRestart.messageId, afterRestart.flightId])
    .toEqual([conversationId, thread.messageId, thread.flightId]);

  // A thread opened with no first message has nothing to run, and resends to itself too.
  const { seed: _seed, ...blank } = { ...request, clientMessageId: "phone-launch-2" };
  const empty = await answeredInTime(phone.createSession(blank));
  expect(empty).toMatchObject({ messageId: null, flightId: null });
  expect(empty.session.conversationId).not.toBe(conversationId);
  expect(await answeredInTime(phone.createSession(blank))).toEqual(empty);

  // The phone has the thread open. The pairing process writes nothing from here until the work completes.
  const showsWait = async () => (await getScoutMobileSessionSnapshot(conversationId)).turns
    .some((turn) => turn.id === `flight:${thread.flightId}`);
  expect(await showsWait()).toBe(true);
  setLaunchHold(false);
  await until("the work completes", async () => (await readRecords(baseUrl)).flights[0]?.state === "completed");
  expect(await showsWait()).toBe(false);
  const done = await readRecords(baseUrl);
  expect(done.flights).toHaveLength(1);
  expect(done.asks).toHaveLength(1);
  expect(workersStarted()).toBe(1);

  // Phones that send no key still get a thread for each request.
  const { clientMessageId: _key, ...unkeyed } = request;
  const other = await answeredInTime(createScoutSession(unkeyed, project, "phone-1"));
  expect(other.session.conversationId).not.toBe(conversationId);
}, 60_000);
