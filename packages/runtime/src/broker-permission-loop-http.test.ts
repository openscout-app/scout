import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flightPermissionRefusals, flightPermissionRequest, type FlightRecord } from "@openscout/protocol";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

test("a prompt on a live task can be found, explains a refused steer, and is answered once by the operator", async () => {
  const home = mkdtempSync(join(tmpdir(), "openscout-permission-loop-"));
  broker.temporaryDirectories.add(home);
  const sessionId = "native-live-1";
  const sessions = join(home, ".claude", "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, cwd: "/work/app", status: "waiting" }));
  const h = await broker.startBroker({ env: { HOME: home, CLAUDE_CONFIG_DIR: undefined } });
  await broker.seedBasicConversation(h);
  await broker.seedHangingReceiver(h, "fabric");
  const sent = await broker.postJson<{ flight: FlightRecord }>(h.baseUrl, "/v1/deliver", {
    caller: { actorId: "operator" }, target: { kind: "agent_id", agentId: "fabric" }, body: "Publish the package", intent: "consult",
  });
  const readFlight = async () => (await broker.readSnapshot(h.baseUrl)).flights[sent.flight.id]!;
  await broker.waitFor(readFlight, (flight) => flight.state === "running");
  await broker.postJson(h.baseUrl, "/v1/endpoints", {
    id: "endpoint-test-fabric", agentId: "fabric", nodeId: h.nodeId, harness: "claude", transport: "claude_stream_json", state: "active", sessionId,
  });

  const opened = await broker.postJson<{ requestId: string }>(h.baseUrl, "/v1/permissions/native", {
    harness: "claude", sessionId, cwd: "/work/app", toolName: "Bash", toolInput: { command: "npm login" },
  });
  expect(opened.requestId).toBeString();
  const { permissions } = await (await fetch(`${h.baseUrl}/v1/permissions/pending?sessionId=${sessionId}`)).json() as { permissions: Array<Record<string, unknown>> };
  expect(permissions).toEqual([expect.objectContaining({
    id: opened.requestId, version: expect.any(String), sessionId, flightId: sent.flight.id, invocationId: sent.flight.invocationId,
    decisions: ["once", "deny"], actionKind: "command", detail: "npm login", summary: "Bash: npm login", auth: true, actionUrl: null,
  })]);
  const version = permissions[0]!.version as string;
  const waiting = await readFlight();
  expect(waiting).toMatchObject({ state: "waiting", waitingOn: { kind: "auth", requestRef: opened.requestId } });
  expect(flightPermissionRequest(waiting)).toMatchObject({ requestId: opened.requestId, version, decisions: ["once", "deny"], auth: true });

  const steered = await broker.postJsonStatus(h.baseUrl, `/v1/flights/${sent.flight.id}/steer`, { prompt: "Use the beta tag" });
  expect(steered).toMatchObject({ status: 409, body: {
    ok: false, code: "steer_unsupported", transport: "claude_stream_json",
    recovery: {
      pendingPermission: { requestId: opened.requestId, version },
      queue: 'scout ask --to fabric "<message>"',
      replace: [`scout flight cancel ${sent.flight.id}`, `scout ask --continue ${sent.flight.invocationId} "<message>"`],
    },
  } });
  expect((steered.body as { detail: string }).detail).toContain(`held on permission request ${opened.requestId}`);

  const decide = { requestId: opened.requestId, version, decision: "once", via: "cli" };
  const unsigned = await fetch(`${h.baseUrl}/v1/permissions/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(decide) });
  expect(unsigned.status).toBe(403);
  expect(await broker.postJsonStatus(h.baseUrl, "/v1/permissions/decide", { ...decide, version: "stale" })).toMatchObject({ status: 409, body: { outcome: "refused" } });
  const hook = broker.postJson<Record<string, unknown>>(h.baseUrl, "/v1/permissions/native/wait", { requestId: opened.requestId, waitMs: 5_000 });
  expect(await broker.postJsonStatus(h.baseUrl, "/v1/permissions/decide", decide)).toMatchObject({ status: 200, body: { ok: true } });
  expect(await hook).toMatchObject({ state: "decided", decision: "allow" });
  expect(await broker.postJsonStatus(h.baseUrl, "/v1/permissions/decide", decide)).toMatchObject({ status: 410 });
  expect(await (await fetch(`${h.baseUrl}/v1/permissions/pending`)).json()).toEqual({ permissions: [] });
  expect((await readFlight()).state).toBe("running");
}, 20_000);

test("a headless session's refusals reach the agent, the operator, the task and the record", async () => {
  const home = mkdtempSync(join(tmpdir(), "openscout-permission-headless-"));
  const controlHome = mkdtempSync(join(tmpdir(), "openscout-runtime-test-"));
  broker.temporaryDirectories.add(home);
  const scoutHome = join(home, ".openscout");
  const notes = join(controlHome, "support", "runtime", "hooks", "permission-refusals");
  mkdirSync(scoutHome, { recursive: true });
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(scoutHome, "continuation-policy.json"), JSON.stringify({ version: 1, allowModel: false, grants: [], permissions: { deny: ["WebFetch"], ask: ["WebSearch"] } }));
  // What a hook leaves when it denied a call because this runtime was away.
  const away = { harness: "claude", sessionId: "earlier-session", cwd: "/work/app", tool: "Bash", command: "make release", refusedBy: "scout", reason: "Scout's runtime could not be reached, so nobody could decide this call.", at: Date.now() - 60_000 };
  writeFileSync(join(notes, `${away.at}.note.json`), JSON.stringify(away));

  const h = await broker.startBroker({ controlHome, env: { HOME: home, CLAUDE_CONFIG_DIR: undefined } });
  await broker.seedBasicConversation(h);
  await broker.seedHangingReceiver(h, "fabric");
  const sent = await broker.postJson<{ flight: FlightRecord }>(h.baseUrl, "/v1/deliver", {
    caller: { actorId: "operator" }, target: { kind: "agent_id", agentId: "fabric" }, body: "Look it up", intent: "consult",
  });
  const readFlight = async () => (await broker.readSnapshot(h.baseUrl)).flights[sent.flight.id]!;
  await broker.waitFor(readFlight, (flight) => flight.state === "running");
  // No registry record for this session: a headless run used to be skipped here.
  const sessionId = "headless-1";
  await broker.postJson(h.baseUrl, "/v1/endpoints", {
    id: "endpoint-test-fabric", agentId: "fabric", nodeId: h.nodeId, harness: "claude", transport: "claude_stream_json", state: "active", sessionId,
  });
  const open = (toolName: string, toolInput: unknown, key: string) => broker.postJson<{ requestId: string }>(h.baseUrl, "/v1/permissions/native", {
    harness: "claude", sessionId, cwd: "/work/app", toolName, toolInput, dialog: "none", requestKey: key,
  });
  const wait = (requestId: string) => broker.postJson<Record<string, unknown>>(h.baseUrl, "/v1/permissions/native/wait", { requestId, waitMs: 5_000 });

  const ruled = await open("WebFetch", { url: "https://example.com/page" }, "claude:hook-1");
  expect(await wait(ruled.requestId)).toEqual({ state: "decided", decision: "deny", reason: "The operator's Scout permission rules deny this call." });

  const asked = await open("WebSearch", { query: "bun test" }, "claude:hook-2");
  const pending = async () => ((await (await fetch(`${h.baseUrl}/v1/permissions/pending?sessionId=${sessionId}`)).json()) as { permissions: Array<Record<string, unknown>> }).permissions;
  const [card] = await broker.waitFor(pending, (permissions) => permissions.length === 1);
  expect(card).toMatchObject({ id: asked.requestId, flightId: sent.flight.id, heldBy: "rule", reason: expect.stringContaining("WebSearch") });
  const hook = wait(asked.requestId);
  expect(await broker.postJsonStatus(h.baseUrl, "/v1/permissions/decide", { requestId: asked.requestId, version: card!.version, decision: "deny", via: "cli" })).toMatchObject({ status: 200 });
  expect(await hook).toEqual({ state: "decided", decision: "deny", reason: "The operator denied this from Scout." });

  const flight = await broker.waitFor(readFlight, (current) => flightPermissionRefusals(current).length === 2);
  expect(flightPermissionRefusals(flight)).toMatchObject([
    { tool: "WebFetch", refusedBy: "rule", count: 1 }, { tool: "WebSearch", refusedBy: "operator", count: 1 },
  ]);
  const notices = await broker.waitFor(
    async () => Object.values((await broker.readSnapshot(h.baseUrl)).messages).filter((message) => message.metadata?.operatorAttention === "permission_refused"),
    (messages) => messages.length === 2,
  );
  const bodies = notices.map((message) => message.body).sort();
  expect(bodies.some((body) => body.includes("refused WebFetch (https://example.com/page)") && body.includes("deny rule WebFetch"))).toBe(true);
  expect(bodies.some((body) => body.includes("refused Bash (make release)") && body.includes("could not be reached"))).toBe(true);
  await broker.waitFor(async () => readdirSync(notes), (left) => left.length === 0);

  const audit = join(scoutHome, "logs", "continuation-audit.jsonl");
  expect(existsSync(audit)).toBe(true);
  const lines = readFileSync(audit, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ decision: "denied", list: "scout", tool: "Bash", reason: away.reason }),
    expect.objectContaining({ decision: "denied", list: "deny", tool: "WebFetch" }),
    expect.objectContaining({ decision: "asked", requestId: asked.requestId }),
    expect.objectContaining({ decision: "answered", answer: "deny", requestId: asked.requestId }),
  ]));
}, 30_000);
