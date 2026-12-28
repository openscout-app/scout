import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  HubCommandRecord,
  HubEventInput,
  HubRunnerHelloFrame,
  HubRunnerOutboundFrame,
} from "@openscout/protocol";

import { pruneStateStorageBudget } from "../state-storage-budget.js";
import {
  deliverHookToLocalRunner,
  HUB_COMMAND_IDEMPOTENCY_CONFLICT_ERROR,
  HUB_COMMAND_IDEMPOTENCY_KEY_INVALID_ERROR,
  HUB_RUNNER_READ_ONLY_ERROR,
  isLocalHubIngestSocketReady,
  SessionHubRunner,
  type SessionHubRunnerOptions,
} from "./hub-runner.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function minimalPngBuffer(): Buffer {
  const buf = Buffer.alloc(32);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(800, 16);
  buf.writeUInt32BE(600, 20);
  return buf;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface MockHubServer {
  hubUrl: string;
  hellos: Array<{ sessionId: string; frame: HubRunnerHelloFrame; auth: string | null }>;
  eventsBySession: Map<string, HubEventInput[]>;
  httpEventsBySession: Map<string, HubEventInput[]>;
  uploadedBlobs: Map<string, { contentType: string | null; bytes: Buffer }>;
  cmdAcks: Array<{ sessionId: string; cmdId: string; ok: boolean; error?: string }>;
  pendingCommandsBySession: Map<string, HubCommandRecord[]>;
  activeSockets: Map<string, { send: (data: string) => void; close: (code?: number) => void }>;
  dispatchCommand: (sessionId: string, command: HubCommandRecord) => void;
  dropSocket: (sessionId: string) => void;
  stop: () => void;
}

function startMockSessionHub(expectedToken: string): MockHubServer {
  const hellos: MockHubServer["hellos"] = [];
  const eventsBySession = new Map<string, HubEventInput[]>();
  const httpEventsBySession = new Map<string, HubEventInput[]>();
  const uploadedBlobs = new Map<string, { contentType: string | null; bytes: Buffer }>();
  const cmdAcks: MockHubServer["cmdAcks"] = [];
  const pendingCommandsBySession = new Map<string, HubCommandRecord[]>();
  const activeSockets = new Map<string, { send: (data: string) => void; close: (code?: number) => void }>();

  const seqFor = (sessionId: string) => eventsBySession.get(sessionId)?.length ?? 0;

  const server = Bun.serve<{ sessionId: string; auth: string | null }>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");

      if (url.pathname.startsWith("/v1/hub/runner/")) {
        if (auth !== `Bearer ${expectedToken}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        const sessionId = decodeURIComponent(url.pathname.slice("/v1/hub/runner/".length));
        const upgraded = srv.upgrade(req, { data: { sessionId, auth } });
        return upgraded ? undefined : new Response("Upgrade failed", { status: 400 });
      }

      const reserveMatch = /^\/v1\/hub\/sessions\/([^/]+)\/artifacts\/reserve$/.exec(url.pathname);
      if (reserveMatch && req.method === "POST") {
        if (auth !== `Bearer ${expectedToken}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        const body = (await req.json()) as { blobs: Array<{ sha256: string; mediaType: string; byteSize: number }> };
        const missing = body.blobs
          .filter((blob) => !uploadedBlobs.has(blob.sha256))
          .map((blob) => ({
            sha256: blob.sha256,
            putPath: `/v1/hub/blobs/${blob.sha256}`,
            upload: { mode: "proxy" as const },
          }));
        return Response.json({ missing });
      }

      const blobMatch = /^\/v1\/hub\/blobs\/([^/]+)$/.exec(url.pathname);
      if (blobMatch && req.method === "PUT") {
        if (auth !== `Bearer ${expectedToken}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        const sha = blobMatch[1]!;
        const bytes = Buffer.from(await req.arrayBuffer());
        uploadedBlobs.set(sha, { contentType: req.headers.get("content-type"), bytes });
        return new Response(null, { status: 204 });
      }

      const httpEventsMatch = /^\/v1\/hub\/sessions\/([^/]+)\/events$/.exec(url.pathname);
      if (httpEventsMatch && req.method === "POST") {
        if (auth !== `Bearer ${expectedToken}`) {
          return new Response("Unauthorized", { status: 401 });
        }
        const sessionId = decodeURIComponent(httpEventsMatch[1]!);
        const body = (await req.json()) as { events: HubEventInput[] };
        const list = eventsBySession.get(sessionId) ?? [];
        const httpList = httpEventsBySession.get(sessionId) ?? [];
        for (const ev of body.events) {
          if (!list.some((existing) => existing.eventId === ev.eventId)) {
            list.push(ev);
          }
          httpList.push(ev);
        }
        eventsBySession.set(sessionId, list);
        httpEventsBySession.set(sessionId, httpList);
        return Response.json({ lastSeq: list.length, count: body.events.length });
      }

      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      open(ws) {
        activeSockets.set(ws.data.sessionId, ws);
      },
      message(ws, message) {
        const text = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
        const frame = JSON.parse(text) as HubRunnerOutboundFrame;
        const { sessionId, auth } = ws.data;

        if (frame.type === "runner.hello") {
          hellos.push({ sessionId, frame, auth });
          const pendingCommands = pendingCommandsBySession.get(sessionId) ?? [];
          pendingCommandsBySession.delete(sessionId);
          ws.send(JSON.stringify({
            type: "hub.hello",
            sessionId,
            lastSeq: seqFor(sessionId),
            pendingCommands,
          }));
          return;
        }

        if (frame.type === "events.push") {
          const list = eventsBySession.get(sessionId) ?? [];
          for (const ev of frame.events) {
            if (!list.some((existing) => existing.eventId === ev.eventId)) {
              list.push(ev);
            }
          }
          eventsBySession.set(sessionId, list);
          ws.send(JSON.stringify({
            type: "events.ack",
            lastSeq: list.length,
            count: frame.events.length,
          }));
          return;
        }

        if (frame.type === "cmd.ack") {
          cmdAcks.push({
            sessionId,
            cmdId: frame.cmdId,
            ok: frame.ok,
            ...(frame.error ? { error: frame.error } : {}),
          });
          return;
        }

        if (frame.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", at: frame.at }));
        }
      },
      close(ws) {
        if (activeSockets.get(ws.data.sessionId) === ws) {
          activeSockets.delete(ws.data.sessionId);
        }
      },
    },
  });

  const hubUrl = `http://127.0.0.1:${server.port}`;
  const mock: MockHubServer = {
    hubUrl,
    hellos,
    eventsBySession,
    httpEventsBySession,
    uploadedBlobs,
    cmdAcks,
    pendingCommandsBySession,
    activeSockets,
    dispatchCommand(sessionId, command) {
      const ws = activeSockets.get(sessionId);
      if (!ws) throw new Error(`No active WS for ${sessionId}`);
      ws.send(JSON.stringify({ type: "cmd.dispatch", command }));
    },
    dropSocket(sessionId) {
      const ws = activeSockets.get(sessionId);
      ws?.close(1012);
    },
    stop() {
      server.stop(true);
    },
  };
  cleanups.push(() => mock.stop());
  return mock;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SessionHubRunner end-to-end", () => {
  test("connects outbound WS, ingests local hooks + artifacts, reconnects with lastSeq, and acks turn.send + permission.decide", async () => {
    const token = "osbr_integration_token";
    const mock = startMockSessionHub(token);

    const stateDir = makeTempDir("scout-hub-state-");
    const projectDir = makeTempDir("scout-hub-proj-");
    const pngPath = join(projectDir, "mock-ui.png");
    const secretEnvPath = join(projectDir, ".env");
    writeFileSync(pngPath, minimalPngBuffer());
    writeFileSync(secretEnvPath, "SECRET=do-not-upload\n");

    const transcriptPath = join(stateDir, "sess_e2e.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-12-01T14:00:00.000Z",
        message: {
          id: "m-1",
          role: "assistant",
          content: [{ type: "text", text: "Generated mock-ui.png for review." }],
        },
      })}\n`,
      "utf8",
    );

    const receivedCommands: Array<{ sessionId: string; command: HubCommandRecord }> = [];
    const runner = new SessionHubRunner({
      hubUrl: mock.hubUrl,
      token,
      hostId: "host_dev_01",
      hostLabel: "workstation",
      ownerId: "owner_1",
      spaceId: "space_main",
      supportDirectory: stateDir,
      flushIntervalMs: 10,
      heartbeatIntervalMs: 0,
      initialReconnectMs: 40,
      maxReconnectMs: 200,
      reconnectJitterRatio: 0,
      spoolPollIntervalMs: 0,
      httpFallback: false,
      onCommand: async (sessionId, command) => {
        receivedCommands.push({ sessionId, command });
        return { ok: true };
      },
    });
    cleanups.push(() => runner.stop());

    const socketPath = await runner.startLocalIngestServer();
    expect(await isLocalHubIngestSocketReady(socketPath)).toBe(true);

    // 1. Deliver a PostToolUse hook over the local Unix domain socket referencing both an allowed PNG and a denied .env file.
    const delivery = await deliverHookToLocalRunner(
      {
        harness: "claude",
        sessionId: "sess_e2e",
        receivedAt: 1_700_000_000_000,
        payload: {
          hook_event_name: "PostToolUse",
          session_id: "sess_e2e",
          cwd: projectDir,
          transcript_path: transcriptPath,
          tool_name: "Write",
          tool_use_id: "tu_img",
          tool_input: { file_path: pngPath },
          tool_response: { modifiedFiles: [secretEnvPath] },
        },
      },
      { supportDirectory: stateDir },
    );
    expect(delivery.delivered).toBe("socket");

    // Wait for hello, blob upload, and all events (tool.end, turn.assistant from transcript, artifact.ready).
    await waitFor(
      () => (mock.eventsBySession.get("sess_e2e")?.length ?? 0) >= 3,
      4_000,
      "initial events pushed",
    );

    expect(mock.hellos.length).toBeGreaterThanOrEqual(1);
    expect(mock.hellos[0]?.auth).toBe(`Bearer ${token}`);
    expect(mock.hellos[0]?.frame.hostId).toBe("host_dev_01");
    expect(mock.hellos[0]?.frame.spaceId).toBe("space_main");

    const pushedKinds = (mock.eventsBySession.get("sess_e2e") ?? []).map((e) => e.kind);
    expect(pushedKinds).toContain("tool.end");
    expect(pushedKinds).toContain("turn.assistant");
    expect(pushedKinds).toContain("artifact.ready");

    // Only the PNG blob was uploaded; .env was never uploaded!
    expect(mock.uploadedBlobs.size).toBe(1);
    const [uploaded] = [...mock.uploadedBlobs.values()];
    expect(uploaded?.contentType).toBe("image/png");

    await runner.waitUntilDrained("sess_e2e");
    const snapBeforeDrop = runner.getSessionSnapshot("sess_e2e");
    expect(snapBeforeDrop?.lastSeq).toBe(3);

    // 2. Dispatch inbound commands: turn.send and permission.decide.
    mock.dispatchCommand("sess_e2e", {
      cmdId: "cmd_turn_1",
      kind: "turn.send",
      payload: { text: "Please run tests next." },
      createdAt: Date.now(),
    });
    mock.dispatchCommand("sess_e2e", {
      cmdId: "cmd_perm_1",
      kind: "permission.decide",
      payload: { requestId: "perm_99", decision: "allow" },
      createdAt: Date.now(),
    });

    await waitFor(() => mock.cmdAcks.length >= 2, 3_000, "command acks");
    expect(receivedCommands.map((c) => c.command.kind)).toEqual(["turn.send", "permission.decide"]);
    expect(mock.cmdAcks).toEqual([
      { sessionId: "sess_e2e", cmdId: "cmd_turn_1", ok: true },
      { sessionId: "sess_e2e", cmdId: "cmd_perm_1", ok: true },
    ]);

    // 3. Force-drop WebSocket, enqueue an event while disconnected, and prove reconnect preserves lastSeq and flushes!
    const hellosBeforeDrop = mock.hellos.length;
    mock.dropSocket("sess_e2e");

    await waitFor(() => runner.getSessionSnapshot("sess_e2e")?.connected === false, 2_000, "disconnect observed");

    runner.enqueueEvents("sess_e2e", [
      {
        eventId: "ev_after_drop",
        kind: "session.status",
        payload: { status: "idle" },
        at: Date.now(),
      },
    ]);

    await waitFor(() => mock.hellos.length > hellosBeforeDrop, 3_000, "reconnect hello");
    await waitFor(
      () => (mock.eventsBySession.get("sess_e2e") ?? []).some((e) => e.eventId === "ev_after_drop"),
      3_000,
      "post-reconnect event flushed",
    );

    await runner.waitUntilDrained("sess_e2e");
    expect(runner.getSessionSnapshot("sess_e2e")?.lastSeq).toBe(4);
  });

  function commandRunner(mock: MockHubServer, token: string, options: Partial<SessionHubRunnerOptions>) {
    const runner = new SessionHubRunner({
      hubUrl: mock.hubUrl,
      token,
      hostId: "host_cmd",
      hostLabel: "workstation",
      ownerId: "owner_1",
      spaceId: "space_main",
      supportDirectory: makeTempDir("scout-hub-cmd-"),
      flushIntervalMs: 10,
      heartbeatIntervalMs: 0,
      initialReconnectMs: 20,
      reconnectJitterRatio: 0,
      spoolPollIntervalMs: 0,
      httpFallback: false,
      ...options,
    });
    cleanups.push(() => runner.stop());
    return runner;
  }
  const permission = (cmdId: string): HubCommandRecord => ({
    cmdId, kind: "permission.decide", payload: { requestId: "req_1", decision: "allow" }, createdAt: 1,
  });

  test("without an executor it declares no commands, refuses with a reason, and repeats the refusal on redelivery", async () => {
    const token = "osbr_read_only_token";
    const mock = startMockSessionHub(token);
    const runner = commandRunner(mock, token, {});
    runner.enqueueEvents("sess_ro", [{ eventId: "ev_1", kind: "session.status", payload: { status: "running" }, at: 1 }]);
    await runner.waitUntilDrained("sess_ro");
    expect(mock.hellos[0]?.frame.commands).toEqual([]);

    const refusal = { sessionId: "sess_ro", cmdId: "cmd_1", ok: false, error: HUB_RUNNER_READ_ONLY_ERROR };
    mock.dispatchCommand("sess_ro", permission("cmd_1"));
    await waitFor(() => mock.cmdAcks.length === 1, 3_000, "first refusal");
    // The Hub redelivers when an ack is lost. The answer must not turn into a success.
    mock.dispatchCommand("sess_ro", permission("cmd_1"));
    await waitFor(() => mock.cmdAcks.length === 2, 3_000, "repeated refusal");
    expect(mock.cmdAcks).toEqual([refusal, refusal]);
  });

  test("declares only the command kinds its executor handles and refuses the rest", async () => {
    const token = "osbr_partial_token";
    const mock = startMockSessionHub(token);
    const executed: string[] = [];
    const runner = commandRunner(mock, token, {
      commandKinds: ["turn.send"],
      onCommand: (_sessionId, command) => { executed.push(command.kind); return { ok: true }; },
    });
    runner.enqueueEvents("sess_partial", [{ eventId: "ev_1", kind: "session.status", payload: { status: "running" }, at: 1 }]);
    await runner.waitUntilDrained("sess_partial");
    expect(mock.hellos[0]?.frame.commands).toEqual(["turn.send"]);

    mock.dispatchCommand("sess_partial", permission("cmd_1"));
    mock.dispatchCommand("sess_partial", { cmdId: "cmd_2", kind: "turn.send", payload: { text: "go" }, createdAt: 2 });
    await waitFor(() => mock.cmdAcks.length === 2, 3_000, "acks");
    expect(mock.cmdAcks[0]).toMatchObject({ cmdId: "cmd_1", ok: false, error: "This runner does not support permission.decide." });
    expect(mock.cmdAcks[1]).toEqual({ sessionId: "sess_partial", cmdId: "cmd_2", ok: true });
    expect(executed).toEqual(["turn.send"]);
  });

  test("deduplicates slow in-flight and post-completion command retries by cmdId and idempotencyKey while allowing distinct requests", async () => {
    const token = "osbr_idem_token";
    const mock = startMockSessionHub(token);
    const executedCmdIds: string[] = [];
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let shouldFailAttempt = false;

    const runner = commandRunner(mock, token, {
      commandKinds: ["turn.send"],
      onCommand: async (_sessionId, command) => {
        executedCmdIds.push(command.cmdId);
        if (command.cmdId === "cmd_slow_1") {
          await firstTurnGate;
        }
        if (shouldFailAttempt) {
          return { ok: false, error: "transient upstream error" };
        }
        return { ok: true };
      },
    });
    runner.enqueueEvents("sess_idem", [{ eventId: "ev_1", kind: "session.status", payload: { status: "running" }, at: 1 }]);
    await runner.waitUntilDrained("sess_idem");

    // 1) Slow command in flight: duplicate cmdId redelivery + slow retry with new cmdId (via payload.idempotencyKey)
    //    + conflicting payload with same idempotencyKey.
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_slow_1",
      kind: "turn.send",
      idempotencyKey: "start_req_1",
      payload: { text: "start cloud build" },
      createdAt: 10,
    });
    await waitFor(() => executedCmdIds.length === 1, 3_000, "first execution started");

    // Redelivery of the exact same cmdId while still in flight
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_slow_1",
      kind: "turn.send",
      idempotencyKey: "start_req_1",
      payload: { text: "start cloud build" },
      createdAt: 10,
    });
    // Retry under a new cmdId carrying the same idempotencyKey in payload
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_slow_2",
      kind: "turn.send",
      payload: { text: "start cloud build", idempotencyKey: "start_req_1" },
      createdAt: 11,
    });
    // Conflicting payload reusing the in-flight idempotencyKey fails closed immediately
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_conflict_inflight",
      kind: "turn.send",
      idempotencyKey: "start_req_1",
      payload: { text: "different prompt" },
      createdAt: 12,
    });

    await waitFor(
      () => mock.cmdAcks.some((ack) => ack.cmdId === "cmd_conflict_inflight"),
      3_000,
      "in-flight conflict ack",
    );
    expect(executedCmdIds).toEqual(["cmd_slow_1"]);

    releaseFirstTurn();
    await waitFor(() => mock.cmdAcks.length === 4, 3_000, "all in-flight acks settled");
    expect(executedCmdIds).toEqual(["cmd_slow_1"]);
    expect(mock.cmdAcks).toContainEqual({ sessionId: "sess_idem", cmdId: "cmd_slow_1", ok: true });
    expect(mock.cmdAcks).toContainEqual({ sessionId: "sess_idem", cmdId: "cmd_slow_2", ok: true });
    expect(mock.cmdAcks).toContainEqual({
      sessionId: "sess_idem",
      cmdId: "cmd_conflict_inflight",
      ok: false,
      error: HUB_COMMAND_IDEMPOTENCY_CONFLICT_ERROR,
    });

    // 2) Post-completion retry with same idempotencyKey under a third cmdId does not re-run executor
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_post_retry",
      kind: "turn.send",
      idempotencyKey: "start_req_1",
      payload: { text: "start cloud build" },
      createdAt: 13,
    });
    // Post-completion conflict with different payload fails closed
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_conflict_settled",
      kind: "turn.send",
      idempotencyKey: "start_req_1",
      payload: { text: "mutated prompt" },
      createdAt: 14,
    });
    // Malformed idempotencyKey fails closed without executing
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_bad_key",
      kind: "turn.send",
      idempotencyKey: "bad key\nwith newline",
      payload: { text: "start cloud build" },
      createdAt: 15,
    });
    // Distinct idempotencyKey executes normally
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_distinct",
      kind: "turn.send",
      idempotencyKey: "start_req_2",
      payload: { text: "start second build" },
      createdAt: 16,
    });

    await waitFor(() => mock.cmdAcks.length === 8, 3_000, "post-completion acks");
    expect(executedCmdIds).toEqual(["cmd_slow_1", "cmd_distinct"]);
    expect(mock.cmdAcks).toContainEqual({ sessionId: "sess_idem", cmdId: "cmd_post_retry", ok: true });
    expect(mock.cmdAcks).toContainEqual({
      sessionId: "sess_idem",
      cmdId: "cmd_conflict_settled",
      ok: false,
      error: HUB_COMMAND_IDEMPOTENCY_CONFLICT_ERROR,
    });
    expect(mock.cmdAcks).toContainEqual({
      sessionId: "sess_idem",
      cmdId: "cmd_bad_key",
      ok: false,
      error: HUB_COMMAND_IDEMPOTENCY_KEY_INVALID_ERROR,
    });
    expect(mock.cmdAcks).toContainEqual({ sessionId: "sess_idem", cmdId: "cmd_distinct", ok: true });

    // 3) Failed attempt is not permanently cached by idempotencyKey, so a later retry with a new cmdId can succeed
    shouldFailAttempt = true;
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_fail_once",
      kind: "turn.send",
      idempotencyKey: "start_req_3",
      payload: { text: "recoverable start" },
      createdAt: 17,
    });
    await waitFor(() => mock.cmdAcks.length === 9, 3_000, "failed attempt ack");
    expect(mock.cmdAcks[8]).toEqual({
      sessionId: "sess_idem",
      cmdId: "cmd_fail_once",
      ok: false,
      error: "transient upstream error",
    });

    shouldFailAttempt = false;
    mock.dispatchCommand("sess_idem", {
      cmdId: "cmd_recover_retry",
      kind: "turn.send",
      idempotencyKey: "start_req_3",
      payload: { text: "recoverable start" },
      createdAt: 18,
    });
    await waitFor(() => mock.cmdAcks.length === 10, 3_000, "recovered retry ack");
    expect(mock.cmdAcks[9]).toEqual({ sessionId: "sess_idem", cmdId: "cmd_recover_retry", ok: true });
    expect(executedCmdIds).toEqual(["cmd_slow_1", "cmd_distinct", "cmd_fail_once", "cmd_recover_retry"]);
  });

  test("spools hooks when runner is offline and drains them on startup + supports HTTP fallback", async () => {
    const token = "osbr_spool_token";
    const mock = startMockSessionHub(token);
    const stateDir = makeTempDir("scout-hub-spool-");

    // Deliver hook BEFORE runner socket is started -> must land in spool file cleanly.
    const delivery = await deliverHookToLocalRunner(
      {
        harness: "codex",
        sessionId: "sess_spooled",
        receivedAt: 1_700_000_100_000,
        payload: {
          type: "agent-turn-complete",
          "thread-id": "sess_spooled",
          "turn-id": "t_1",
          "last-assistant-message": "Completed offline turn.",
        },
      },
      { supportDirectory: stateDir },
    );
    expect(delivery.delivered).toBe("spool");
    expect(existsSync(delivery.path)).toBe(true);
    utimesSync(delivery.path, 1, 1);
    const report = await pruneStateStorageBudget({ supportDirectory: stateDir, controlHome: join(stateDir, "control") },
      { idleProbe: async () => true });
    expect(report.compressedItems[0]?.sourcePath).toBe(delivery.path);
    expect(existsSync(delivery.path)).toBe(false);

    const runner = new SessionHubRunner({
      hubUrl: mock.hubUrl,
      token,
      hostId: "host_spool",
      hostLabel: "laptop",
      ownerId: "owner_1",
      spaceId: "space_main",
      supportDirectory: stateDir,
      flushIntervalMs: 10,
      heartbeatIntervalMs: 0,
      spoolPollIntervalMs: 0,
    });
    cleanups.push(() => runner.stop());

    await runner.startLocalIngestServer();

    await waitFor(
      () => (mock.eventsBySession.get("sess_spooled")?.length ?? 0) >= 3,
      4_000,
      "spooled events drained and pushed",
    );
    expect(existsSync(report.compressedItems[0]!.archivePath)).toBe(false);

    // Also prove HTTP batch fallback endpoint works cleanly.
    const flushed = await (async () => {
      runner.enqueueEvents("sess_http_only", [
        {
          eventId: "ev_http_1",
          kind: "turn.user",
          payload: { text: "fallback test" },
          at: Date.now(),
        },
      ]);
      // Close WS immediately or flush directly via HTTP fallback
      return runner.flushSessionViaHttp("sess_http_only");
    })();
    expect(flushed).toBe(true);
    expect(mock.httpEventsBySession.get("sess_http_only")?.map((e) => e.eventId)).toEqual(["ev_http_1"]);
  });
});
