import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeChannelSocketPath } from "@openscout/adapters";
import { deliverSessionInputViaV2 } from "./v2-session-input-bridge.js";
import { acceptSessionInput } from "./broker-session-input-delivery.js";

describe("Seam 1: v2-session-input-bridge & shadow-actor deduplication", () => {
  test("delivers live Claude session input directly via v2 claude-channel without invoking legacy fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam1-"));
    const claudeDir = join(dir, ".claude");
    const sessionsDir = join(claudeDir, "sessions");
    const projectsDir = join(claudeDir, "projects", "-tmp-seam1");
    const sockDir = join(dir, "cc");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(projectsDir, { recursive: true });
    mkdirSync(sockDir, { recursive: true });

    const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    writeFileSync(join(projectsDir, `${nativeId}.jsonl`), `${JSON.stringify({ cwd: "/tmp/seam1" })}\n`);
    writeFileSync(join(sessionsDir, "51515.json"), JSON.stringify({ pid: 51515, sessionId: nativeId, cwd: "/tmp/seam1", status: "idle" }));

    const alive = new Set<number>([51515]);
    const sockPath = claudeChannelSocketPath(nativeId, sockDir);
    let delivered = "";
    const srv = createServer((sock) => {
      let buf = "";
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        buf += chunk;
        if (!buf.includes("\n")) return;
        const req = JSON.parse(buf.trim()) as { op: string; body?: string };
        if (req.op === "deliver") delivered = req.body ?? "";
        sock.write(`${JSON.stringify({ ok: true, sessionId: nativeId, hostPid: 51515 })}\n`);
        sock.end();
      });
    });
    await new Promise<void>((r) => srv.listen(sockPath, r));

    let fallbackCalls = 0;
    try {
      const res = await deliverSessionInputViaV2(
        { sessionId: nativeId, harness: "claude", body: "hello seam 1" },
        {
          claude: { claudeDir, isPidAlive: (pid) => alive.has(pid) },
          claudeChannel: { socketDir: sockDir, timeoutMs: 1_000 },
          fallbackSubmit: async () => {
            fallbackCalls += 1;
            return { ok: false, code: "not_live" };
          },
        },
      );
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.via).toBe("claude-channel");
      expect(delivered).toBe("hello seam 1");
      expect(fallbackCalls).toBe(0);

      // 2 live Claude PIDs -> session_ambiguous BEFORE touching fallback!
      writeFileSync(join(sessionsDir, "62626.json"), JSON.stringify({ pid: 62626, sessionId: nativeId, cwd: "/tmp/seam1", status: "idle" }));
      alive.add(62626);
      const multi = await deliverSessionInputViaV2(
        { sessionId: nativeId, harness: "claude", body: "ambiguous" },
        {
          claude: { claudeDir, isPidAlive: (pid) => alive.has(pid) },
          claudeChannel: { socketDir: sockDir, timeoutMs: 1_000 },
          fallbackSubmit: async () => {
            fallbackCalls += 1;
            return { ok: false, code: "not_live" };
          },
        },
      );
      expect(multi).toEqual({ ok: false, code: "session_ambiguous" });
      expect(fallbackCalls).toBe(0);

      // Corrupt/half-written Claude record -> fails closed (`in_place_failed`, `nothingSent: true`) without touching fallback!
      alive.clear();
      writeFileSync(join(sessionsDir, "broken.json"), "{corrupt");
      const corrupt = await deliverSessionInputViaV2(
        { sessionId: nativeId, harness: "claude", body: "corrupt check" },
        {
          claude: { claudeDir, isPidAlive: () => false },
          claudeChannel: { socketDir: sockDir, timeoutMs: 1_000 },
          fallbackSubmit: async () => {
            fallbackCalls += 1;
            return { ok: false, code: "not_live" };
          },
        },
      );
      expect(corrupt.ok).toBe(false);
      if (!corrupt.ok) {
        expect(corrupt.code).toBe("in_place_failed");
        expect("nothingSent" in corrupt && corrupt.nothingSent).toBe(true);
      }
      expect(fallbackCalls).toBe(0);

      // Cold session with clean records and no fallback -> returns not_live cleanly!
      rmSync(join(sessionsDir, "broken.json"), { force: true });
      const cold = await deliverSessionInputViaV2(
        { sessionId: nativeId, harness: "claude", body: "cold check" },
        {
          claude: { claudeDir, isPidAlive: () => false },
          claudeChannel: { socketDir: sockDir, timeoutMs: 1_000 },
        },
      );
      expect(cold).toEqual({ ok: false, code: "not_live" });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores stale relay-agent-registry twin shadow actor so single live Claude session never throws false session_ambiguous", async () => {
    let submitted = 0;
    const posted: unknown[] = [];
    const snapshot = {
      nodes: {},
      actors: {
        "real-session": { id: "real-session", kind: "session", displayName: "Real", labels: [], metadata: { source: "broker-session-input" } },
        "shadow-twin": { id: "shadow-twin", kind: "agent", displayName: "Shadow", labels: [], metadata: { source: "relay-agent-registry" } },
      },
      agents: {},
      endpoints: {
        ep1: { id: "ep1", agentId: "real-session", nodeId: "node-1", harness: "claude", sessionId: "native-1", metadata: { nativeSessionId: "native-1" } },
        ep2: { id: "ep2", agentId: "shadow-twin", nodeId: "node-1", harness: "claude", sessionId: "native-1", metadata: { nativeSessionId: "native-1" } },
      },
      conversations: {},
      messages: {},
      flights: {},
      bindings: {},
    };

    const res = await acceptSessionInput(
      {
        requestId: "req-no-false-ambig",
        intent: "consult",
        sessionDelivery: "in_place_or_resume",
        target: { kind: "session_id", sessionId: "native-1", harness: "claude" },
        body: "continue cleanly",
      },
      { requesterId: "operator", requesterNodeId: "node-1", createdAt: Date.now() },
      {
        nodeId: "node-1",
        runtimeSnapshot: () => snapshot as never,
        submitSessionInput: async () => {
          submitted += 1;
          return { ok: true, via: "claude-channel", location: "channel:native-1" };
        },
        upsertSessionInputActor: async () => {},
        ensureBrokerActorForDelivery: async () => {},
        ensureBrokerDeliveryConversation: async () => ({ id: "conv-1" }) as never,
        messageVisibilityForConversation: () => "private" as never,
        postConversationMessage: async (msg) => {
          posted.push(msg);
        },
      } as never,
    );

    expect(submitted).toBe(1);
    expect(res).toMatchObject({ kind: "delivery", accepted: true, targetAgentId: "real-session" });
    expect(posted.length).toBe(1);
  });

  test("falls through to fallbackSubmit when a shared v2Runtime cold-spawn adapter lacks a CLI binary on PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam1-missing-cli-"));
    const prevClaudeBin = process.env.OPENSCOUT_CLAUDE_BIN;
    const prevPath = process.env.PATH;
    process.env.OPENSCOUT_CLAUDE_BIN = join(dir, "does-not-exist-claude");
    process.env.PATH = dir;

    const { createScoutRuntime, claudePlugin } = await import("@openscout/adapters");
    const sessionsDir = join(dir, "sessions");
    const projectsDir = join(dir, "projects", "p1");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(projectsDir, { recursive: true });
    const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-222222222222";
    writeFileSync(join(projectsDir, `${nativeId}.jsonl`), `${JSON.stringify({ cwd: dir })}\n`);
    writeFileSync(join(sessionsDir, "54321.json"), JSON.stringify({ pid: 54321, sessionId: nativeId, cwd: dir, status: "idle" }));

    const v2Runtime = createScoutRuntime({
      localNodeId: "local",
      storePath: join(dir, "v2.sqlite"),
      plugins: [
        claudePlugin({
          provider: { claudeDir: dir, isPidAlive: () => true },
          channel: { socketDir: join(dir, "sock") },
        }),
      ],
    });

    try {
      let fallbackCalls = 0;
      const res = await deliverSessionInputViaV2(
        { sessionId: nativeId, harness: "claude", body: "hello operator pane" },
        {
          pipeline: v2Runtime.pipeline,
          fallbackSubmit: async () => {
            fallbackCalls += 1;
            return { ok: true, via: "tmux", location: "operator pane" };
          },
        },
      );
      expect(fallbackCalls).toBe(1);
      expect(res).toEqual({ ok: true, via: "tmux", location: "operator pane" });
    } finally {
      await v2Runtime.shutdown();
      if (prevClaudeBin === undefined) delete process.env.OPENSCOUT_CLAUDE_BIN;
      else process.env.OPENSCOUT_CLAUDE_BIN = prevClaudeBin;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
