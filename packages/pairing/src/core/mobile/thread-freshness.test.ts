/**
 * An open thread on a phone, read again after each event the bridge passes on.
 * The runtime is a real one on its own state. Everything here is written to it
 * directly, never by the pairing process, whose own writes drop its cached
 * records and would hide a stale read.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { createBrokerDaemonTestHarness, type BrokerHarness } from "../../../../runtime/src/test-helpers/broker-daemon-harness.test.ts";
import { invalidateScoutBrokerContextCache, type ScoutBrokerConversationLifecycleRecord } from "../broker/service.ts";
import { createBrokerMessageFanout } from "../pairing/runtime/bridge/broker-message-fanout.ts";
import { getScoutMobileConversationMessages, getScoutMobileSessionSnapshot } from "./service.ts";

const THREAD = "dm.operator.fabric";
const ENVIRONMENT = ["OPENSCOUT_BROKER_URL", "OPENSCOUT_BROKER_INTERNAL_URL", "OPENSCOUT_BROKER_SOCKET_PATH",
  // An agent's own shell sets these, and the client then refuses any other endpoint.
  "OPENSCOUT_MANAGED_AGENT", "OPENSCOUT_CLIENT_INSTANCE", "OPENSCOUT_REPLY_CONTEXT_FILE"] as const;

const broker = createBrokerDaemonTestHarness();
let saved: Array<string | undefined> = [];
let close = () => {};
beforeEach(() => { saved = ENVIRONMENT.map((key) => process.env[key]); });
afterEach(() => {
  close();
  close = () => {};
  ENVIRONMENT.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
});

/** A runtime with one direct chat, a bridge listening to it, and a count of what the bridge process reads. */
async function openHost() {
  const host: BrokerHarness = await broker.startBroker();
  const reads: string[] = [];
  /** Holds an answer the runtime has already given, so a change can land while it is on its way. */
  const hold: { answer?: Promise<void> } = {};
  const front = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    const { pathname, search } = new URL(request.url);
    const answer = fetch(host.baseUrl + pathname + search, { headers: request.headers, signal: request.signal });
    if (pathname === "/v1/events/stream") return answer;
    const body = await (await answer).text();
    reads.push(pathname);
    await hold.answer;
    return new Response(body, { status: (await answer).status, headers: { "content-type": "application/json" } });
  } });
  for (const key of ENVIRONMENT) delete process.env[key];
  process.env.OPENSCOUT_BROKER_URL = process.env.OPENSCOUT_BROKER_INTERNAL_URL = front.url.origin;
  // The configured socket wins over the URL, so name one that does not exist.
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(host.controlHome, "absent.sock");

  const write = (path: string, body: unknown) => broker.postJson(host.baseUrl, path, body);
  await broker.seedBasicConversation(host);
  await write("/v1/conversations", { id: THREAD, kind: "direct", title: "Fabric", visibility: "private", shareMode: "local",
    authorityNodeId: host.nodeId, participantIds: ["fabric", "operator"], metadata: {} });
  const say = (id: string, actorId: string, body: string) => write("/v1/messages", { id, conversationId: THREAD, actorId,
    originNodeId: host.nodeId, class: actorId === "operator" ? "operator" : "agent", body, visibility: "private", policy: "durable", createdAt: Date.now() });

  const messages: string[] = [];
  const states: ScoutBrokerConversationLifecycleRecord["state"][] = [];
  const bridge = new AbortController();
  void createBrokerMessageFanout()({ allConversations: true, signal: bridge.signal,
    onMessage: (message) => messages.push(message.id), onLifecycle: (event) => states.push(event.state) });
  close = () => {
    bridge.abort();
    invalidateScoutBrokerContextCache(front.url.origin);
    front.stop(true);
  };
  /** Write, and return once the bridge has passed the change on to its phones. */
  const heard = async <T>(list: T[], value: T, change: () => Promise<unknown>) => {
    const from = list.length;
    await change();
    for (const deadline = Date.now() + 5_000; !list.slice(from).includes(value); await Bun.sleep(5)) {
      if (Date.now() > deadline) throw new Error(`The bridge never heard of ${String(value)}`);
    }
  };
  // The stream has no replay, so post until the bridge hears one.
  for (let i = 0; messages.length === 0 && i < 100; i += 1) {
    await write("/v1/messages", { id: `hello-${i}`, conversationId: "channel.shared", actorId: "operator", originNodeId: host.nodeId,
      class: "operator", body: "Hello", visibility: "workspace", policy: "durable", createdAt: Date.now() });
    await Bun.sleep(50);
  }
  return { host, reads, hold, write, say, messages, states, heard };
}

const shown = async () => (await getScoutMobileSessionSnapshot(THREAD)).turns
  .map((turn) => [turn.id, turn.blocks[0]?.block.text] as const);

test("the next read after an answer's event has the answer, whoever recorded it", async () => {
  const { say, messages, heard } = await openHost();
  await heard(messages, "question", () => say("question", "operator", "Is the build green?"));
  // The phone opens the thread.
  expect(await shown()).toEqual([["question", "Is the build green?"]]);
  expect((await getScoutMobileConversationMessages(THREAD)).map((row) => row.id)).toEqual(["question"]);

  await heard(messages, "answer", () => say("answer", "fabric", "Yes."));
  expect(await shown()).toEqual([["question", "Is the build green?"], ["answer", "Yes."]]);
  expect((await getScoutMobileConversationMessages(THREAD)).map((row) => [row.id, row.authorLabel, row.authorKind]))
    .toEqual([["question", "You", "person"], ["answer", "Fabric", "agent"]]);
}, 30_000);

test("the next read after each step of a held start has that step, with no write from pairing", async () => {
  const { host, write, say, messages, states, heard } = await openHost();
  await heard(messages, "question", () => say("question", "operator", "Check the build"));
  const { flight } = await broker.seedQueuedInvocation(host, { id: "ask", requesterId: "operator", requesterNodeId: host.nodeId,
    targetAgentId: "fabric", action: "consult", task: "Check the build", conversationId: THREAD, messageId: "question",
    ensureAwake: false, stream: false, createdAt: Date.now() });
  const step = (state: string, summary: string, extra = {}) => write("/v1/flights", { id: flight.id, invocationId: "ask",
    requesterId: "operator", targetAgentId: "fabric", state, summary, startedAt: Date.now(), ...extra });
  const question = ["question", "Check the build"] as const;

  await heard(states, "dispatching", () => step("waking", "Starting a worker."));
  expect(await shown()).toEqual([question]);
  const summary = "Waiting to start a local worker: host memory pressure.";
  await heard(states, "queued", () => step("queued", summary,
    { metadata: { dispatchOutcome: { status: "not_submitted", reason: "host_launch_admission", checkedAt: Date.now() } } }));
  // It says what it waits for, and is not the current turn: nothing runs yet.
  expect(await shown()).toEqual([question, [`flight:${flight.id}`, summary]]);
  expect((await getScoutMobileSessionSnapshot(THREAD)).currentTurnId).toBeNull();

  await heard(states, "working", () => step("running", "Reading the log."));
  expect(await shown()).toEqual([question, [`flight:${flight.id}`, "Reading the log."]]);
  expect((await getScoutMobileSessionSnapshot(THREAD)).currentTurnId).toBe(`flight:${flight.id}`);

  await heard(states, "completed", () => step("completed", "Done.", { output: "It is green.", completedAt: Date.now() }));
  expect((await shown()).map(([id]) => id)).not.toContain(`flight:${flight.id}`);
}, 30_000);

test("phones that read during a read share the next one, which has the change they came for", async () => {
  const { reads, hold, say, messages, heard } = await openHost();
  await heard(messages, "question", () => say("question", "operator", "Is the build green?"));
  reads.length = 0;
  await shown();
  const one = reads.length;

  reads.length = 0;
  let release = () => {};
  hold.answer = new Promise((resolve) => { release = resolve; });
  const before = shown();
  for (const deadline = Date.now() + 5_000; !reads.includes("/v1/messages") && Date.now() < deadline;) await Bun.sleep(5);
  await heard(messages, "answer", () => say("answer", "fabric", "Yes."));
  const burst = Promise.all(Array.from({ length: 20 }, shown));
  hold.answer = undefined;
  release();

  expect(await before).toEqual([["question", "Is the build green?"]]);
  for (const turns of await burst) expect(turns.map(([id]) => id)).toEqual(["question", "answer"]);
  expect(reads).toHaveLength(2 * one);
}, 30_000);
