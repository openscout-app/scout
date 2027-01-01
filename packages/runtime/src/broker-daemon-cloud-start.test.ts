import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEndpoint, RuntimeSnapshot, ScoutDeliverResponse } from "@openscout/protocol";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

// A cloud start as a client makes it: `/v1/deliver` to `host: "cloud"`, against
// a stand-in Anthropic API and a stand-in Codex CLI. Nothing reaches a provider.

const broker = createBrokerDaemonTestHarness();
const home = mkdtempSync(join(tmpdir(), "scout-cloud-start-"));
const codexBin = join(home, "codex");
const noCodexDir = join(home, "no-codex-bin");
const noCodexBin = join(noCodexDir, "codex");
const codexLog = join(home, "codex-runs.jsonl");
const THREAD = "6b3083a6-5bc8-83e9-89ab-c57191a880e3";

type ProviderEvent = { id: string; type: string; [key: string]: unknown };
const sessions = new Map<string, { model: string; prompts: string[]; events: ProviderEvent[] }>();
/** Held while a test keeps the provider from answering a create. */
let creating: Promise<void> | undefined;
let provider: ReturnType<typeof Bun.serve>;

function take(session: { prompts: string[]; events: ProviderEvent[] }, prompt: string) {
  session.prompts.push(prompt);
  const n = session.events.length;
  const at = new Date().toISOString();
  session.events.push(
    { id: `evt_${n}`, type: "user.message", content: [{ type: "text", text: prompt }], processed_at: at },
    { id: `evt_${n + 1}`, type: "agent.message", content: [{ type: "text", text: `answer to ${prompt}` }], processed_at: at },
    { id: `evt_${n + 2}`, type: "session.status_idle", stop_reason: { type: "end_turn" }, processed_at: at },
  );
}

beforeAll(() => {
  let models: string[] = [];
  provider = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      const body = request.method === "POST" ? await request.json() as Record<string, any> : {};
      if (request.method === "POST" && pathname === "/v1/environments") return Response.json({ id: "env_test" });
      if (request.method === "POST" && pathname === "/v1/agents") {
        models.push(typeof body.model === "string" ? body.model : body.model?.id);
        return Response.json({ id: `agent_${models.length}`, version: 1, name: "Scout" });
      }
      if (request.method === "POST" && pathname === "/v1/sessions") {
        await creating;
        const id = `sesn_start_${String(sessions.size + 1).padStart(8, "0")}`;
        const session = { model: models.at(-1)!, prompts: [], events: [] };
        sessions.set(id, session);
        for (const event of body.initial_events ?? []) for (const part of event.content ?? []) take(session, part.text);
        return Response.json({ id, title: body.title, status: "idle", created_at: new Date().toISOString() });
      }
      const [, id, events] = pathname.match(/^\/v1\/sessions\/([^/]+)(\/events)?$/u) ?? [];
      const session = id ? sessions.get(id) : undefined;
      if (!session) return Response.json({ data: [] });
      if (!events) return Response.json({ id, status: "idle", created_at: new Date().toISOString() });
      for (const event of body.events ?? []) for (const part of event.content ?? []) take(session, part.text);
      return Response.json({ data: session.events });
    },
  });
  writeFileSync(codexBin, `#!/bin/sh
case "$1" in
  --version) echo "codex-cli 0.180.0" ;;
  login) echo "Logged in using ChatGPT" ;;
  exec)
    printf '%s\\n' "$*" >> "${codexLog}"
    echo '{"type":"thread.started","thread_id":"${THREAD}"}'
    echo '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"codex answer"}}'
    echo '{"type":"turn.completed"}' ;;
esac
`);
  chmodSync(codexBin, 0o755);
  mkdirSync(noCodexDir, { recursive: true });
  writeFileSync(noCodexBin, `#!/bin/sh
case "$1" in
  --version) echo "codex-cli 0.100.0" ;;
  *) echo "Not logged in" >&2; exit 1 ;;
esac
`);
  chmodSync(noCodexBin, 0o755);
});
afterAll(() => {
  provider.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function startHost(env: Record<string, string>) {
  const hostHome = mkdtempSync(join(home, "host-"));
  mkdirSync(join(hostHome, "hub"), { recursive: true });
  const h = await broker.startBroker({ env: { HOME: hostHome, OPENSCOUT_HUB_HOME: join(hostHome, "hub"), ...env } });
  const deliver = async (requestId: string, body: Record<string, unknown>) => await broker.postJsonStatus(h.baseUrl, "/v1/deliver", {
    id: requestId, requestId, requesterId: "operator", intent: "consult", ensureAwake: true, ...body,
  }) as { status: number; body: any };
  const start = (requestId: string, prompt: string, harness: string, environment?: string, model?: string) => deliver(requestId, {
    target: { kind: "project_path", projectPath: "cloud", host: "cloud", ...(environment ? { environment } : {}) },
    body: prompt,
    execution: { harness, session: "new", ...(model ? { model } : {}) },
    projectAgent: { persistence: "one_time" },
  });
  const answered = (flightId: string) => until(async () => {
    const snapshot = await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl);
    const flight = snapshot.flights[flightId];
    if (flight?.state === "failed") throw new Error(`flight failed: ${flight.error}`);
    return flight?.state === "completed" ? { flight, snapshot } : undefined;
  }, `flight ${flightId}`);
  return { h, deliver, start, answered };
}

const anthropic = () => ({
  ANTHROPIC_API_KEY: "test-key",
  ANTHROPIC_BASE_URL: provider.url.origin,
  OPENSCOUT_CODEX_BIN: noCodexBin,
  PATH: `${noCodexDir}:${process.env.PATH ?? ""}`,
});
const codexRuns = () => existsSync(codexLog) ? readFileSync(codexLog, "utf8").trim().split("\n") : [];
const endpointOf = (snapshot: RuntimeSnapshot, agentId: string) =>
  Object.values(snapshot.endpoints).find((endpoint) => endpoint.agentId === agentId) as AgentEndpoint | undefined;

test("a Claude start opens a conversation at once, and a reply there continues the same cloud session", async () => {
  sessions.clear();
  const { deliver, start, answered } = await startHost(anthropic());
  const first = await start("cloud-start-1", "first prompt", "claude", undefined, "claude-sonnet-5-6");
  expect(first).toMatchObject({ status: 202, body: { kind: "delivery" } });
  const delivery = first.body as Extract<ScoutDeliverResponse, { kind: "delivery" }>;
  expect(delivery.conversation.id).toBeTruthy();

  // A lost answer is asked for again with the same id.
  const again = await start("cloud-start-1", "first prompt", "claude", undefined, "claude-sonnet-5-6");
  expect(again.body).toMatchObject({ kind: "delivery", conversation: { id: delivery.conversation.id }, flight: { id: delivery.flight!.id } });
  const reused = await start("cloud-start-1", "another prompt", "claude");
  expect(reused).toMatchObject({ status: 400, body: { detail: "request id already assigned to different content" } });

  const { flight, snapshot } = await answered(delivery.flight!.id);
  expect(flight.output).toBe("answer to first prompt");
  expect([...sessions.values()].map(({ model, prompts }) => ({ model, prompts }))).toEqual([{ model: "claude-sonnet-5-6", prompts: ["first prompt"] }]);
  const endpoint = endpointOf(snapshot, delivery.targetAgentId!);
  expect(endpoint?.metadata).toMatchObject({ cloud: true, cloudProvider: "managed-agents", externalSessionId: [...sessions.keys()][0] });

  const reply = await deliver("cloud-reply-1", { targetAgentId: delivery.targetAgentId, body: "second prompt", execution: { session: "new" } });
  expect(reply.body).toMatchObject({ kind: "delivery", conversation: { id: delivery.conversation.id } });
  expect((await answered(reply.body.flight.id)).flight.output).toBe("answer to second prompt");
  expect([...sessions.values()].map(({ prompts }) => prompts)).toEqual([["first prompt", "second prompt"]]);
}, 60_000);

test("a message sent before the provider answers waits for that session instead of starting another", async () => {
  sessions.clear();
  let answer!: () => void;
  creating = new Promise((resolve) => { answer = resolve; });
  const { deliver, start, answered } = await startHost(anthropic());
  const first = await start("cloud-early-1", "first prompt", "claude");
  const early = await deliver("cloud-early-2", { targetAgentId: first.body.targetAgentId, body: "one more thing", execution: { session: "new" } });
  expect(early.status).toBe(202);
  await Bun.sleep(500);
  answer();
  creating = undefined;
  await answered(first.body.flight.id);
  await answered(early.body.flight.id);
  expect([...sessions.values()].map(({ prompts }) => prompts)).toEqual([["first prompt", "one more thing"]]);
}, 60_000);

test("a Codex start runs in the environment the request names, or the CLI's own", async () => {
  const { start, answered } = await startHost({ OPENSCOUT_CODEX_BIN: codexBin, ANTHROPIC_API_KEY: "" });
  const named = await start("codex-start-1", "named", "codex", "env_abc");
  expect(named.status).toBe(202);
  await answered(named.body.flight.id);
  const plain = await start("codex-start-2", "plain", "codex");
  await answered(plain.body.flight.id);
  expect(codexRuns()).toEqual([
    "exec --cloud --skip-git-repo-check --json --env env_abc named",
    "exec --cloud --skip-git-repo-check --json plain",
  ]);
}, 60_000);

test("a start the host cannot make is refused before anything is created", async () => {
  sessions.clear();
  const { h, deliver, start } = await startHost(anthropic());
  const before = Object.keys((await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl)).endpoints).length;
  const refused = [
    await start("refused-1", "no codex here", "codex"),
    await start("refused-2", "wrong provider", "claude", "env_abc"),
    await deliver("refused-3", { target: { kind: "project_path", projectPath: home, environment: "env_abc" }, body: "local", execution: { harness: "claude", session: "new" } }),
  ];
  expect(refused.map(({ status, body }) => `${status} ${body.detail}`)).toEqual([
    expect.stringContaining("400 --on cloud --harness codex requires"),
    "400 Claude Managed Agents has one environment, so a session cannot name another.",
    "400 A provider environment applies only to a cloud session.",
  ]);
  expect(Object.keys((await broker.readSnapshot<RuntimeSnapshot>(h.baseUrl)).endpoints)).toHaveLength(before);
  expect(sessions.size).toBe(0);
}, 60_000);
