import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flightPermissionRequest, type FlightRecord } from "@openscout/protocol";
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
