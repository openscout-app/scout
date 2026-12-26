import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BaseAdapter, type AdapterConfig, type Prompt, type QuestionAnswer } from "@openscout/agent-sessions";
import {
  acpPlugin,
  ACP_HARNESS_DESCRIPTORS,
  antigravityPlugin,
  ClaudeProvider,
  claudeChannelSocketPath,
  claudePlugin,
  codexPlugin,
  createScoutRuntime,
  externalSurfacePlugin,
  piPlugin,
  readFirstJsonlCwdBounded,
} from "./index.js";

/** In-memory @openscout/agent-sessions BaseAdapter exercising AgentSessionTransport end-to-end. */
class MockAgentSessionAdapter extends BaseAdapter {
  readonly type = "mock-session";
  lastConfig: AdapterConfig;
  lastDecision: { turnId: string; blockId: string; decision: string } | null = null;
  lastQuestionAnswer: QuestionAnswer | null = null;
  interrupted = false;
  emitApprovalGate = false;

  constructor(config: AdapterConfig) {
    super(config);
    this.lastConfig = config;
  }

  async start(): Promise<void> {
    const sid =
      (this.config.options?.claudeSessionId as string | undefined)
      ?? (this.config.options?.resume as string | undefined)
      ?? (this.config.options?.threadId as string | undefined)
      ?? `native_${this.session.id.slice(0, 8)}`;
    this.session.providerMeta = { claudeSessionId: sid, threadId: sid, pid: 99999 };
    this.setStatus("active");
  }

  send(prompt: Prompt): void {
    const turnId = `turn_${Date.now()}`;
    this.emit("event", {
      event: "turn:start",
      sessionId: this.session.id,
      turn: { id: turnId, sessionId: this.session.id, status: "streaming", startedAt: Date.now() },
    });

    if (this.emitApprovalGate) {
      this.emit("event", {
        event: "block:action:approval",
        sessionId: this.session.id,
        turnId,
        blockId: "blk_perm_1",
        approval: { version: 1, description: "Run shell command", risk: "medium" },
      });
      return;
    }

    queueMicrotask(() => {
      this.emit("event", {
        event: "block:delta",
        sessionId: this.session.id,
        turnId,
        blockId: "blk_1",
        text: `echo:${prompt.text}`,
      });
      this.emit("event", {
        event: "turn:end",
        sessionId: this.session.id,
        turnId,
        status: "completed",
      });
    });
  }

  override decide(turnId: string, blockId: string, decision: "approve" | "deny"): void {
    this.lastDecision = { turnId, blockId, decision };
    queueMicrotask(() => {
      this.emit("event", {
        event: "block:delta",
        sessionId: this.session.id,
        turnId,
        blockId: "blk_out",
        text: `decided:${decision}`,
      });
      this.emit("event", {
        event: "turn:end",
        sessionId: this.session.id,
        turnId,
        status: "completed",
      });
    });
  }

  override answerQuestion(answer: QuestionAnswer): void {
    this.lastQuestionAnswer = answer;
  }

  interrupt(): void {
    this.interrupted = true;
  }

  async shutdown(): Promise<void> {
    this.setStatus("closed");
  }
}

describe("@openscout/adapters v2.1 harness-by-harness plugins", () => {
  test("Harness #1 (Claude): blocks cold --resume when external live PID holds session, routes live channel cleanly, and flags 2 live PIDs as multiple_surfaces", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-claude-test-"));
    const claudeDir = join(dir, ".claude");
    const sessionsDir = join(claudeDir, "sessions");
    const projectsDir = join(claudeDir, "projects", "-tmp-work");
    const sockDir = join(dir, "cc");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(projectsDir, { recursive: true });
    mkdirSync(sockDir, { recursive: true });

    const nativeId = "11111111-2222-3333-4444-555555555555";
    writeFileSync(join(projectsDir, `${nativeId}.jsonl`), `${JSON.stringify({ cwd: "/tmp/work" })}\n`);
    writeFileSync(join(sessionsDir, "42424.json"), JSON.stringify({ pid: 42424, sessionId: nativeId, cwd: "/tmp/work", status: "idle" }));

    let alivePids = new Set<number>([42424]);
    let mockInstance: MockAgentSessionAdapter | null = null;
    const runtime = createScoutRuntime({
      localNodeId: "mac-local",
      plugins: [
        claudePlugin({
          provider: { claudeDir, isPidAlive: (pid) => alivePids.has(pid) },
          channel: { socketDir: sockDir, timeoutMs: 1_000 },
          skipBinaryCheck: true,
          factory: (cfg) => {
            mockInstance = new MockAgentSessionAdapter(cfg);
            return mockInstance;
          },
        }),
      ],
    });

    try {
      // 1. Live external Claude PID with NO channel socket -> MUST refuse with live_session_not_attachable (NEVER double-write via --resume!).
      const refused = await runtime.pipeline.dispatch({
        target: { kind: "native", id: nativeId, harness: "claude" },
        body: "please do not double write",
        senderId: "art",
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error.code).toBe("live_session_not_attachable");
        expect(refused.error.nothingSent).toBe(true);
      }
      expect(mockInstance).toBeNull();

      // 2. Attach structured Claude channel socket with matching hostPid -> delivers via claude-channel!
      const socketPath = claudeChannelSocketPath(nativeId, sockDir);
      let deliveredBody = "";
      const srv = createServer((sock) => {
        let buf = "";
        sock.setEncoding("utf8");
        sock.on("data", (chunk: string) => {
          buf += chunk;
          if (!buf.includes("\n")) return;
          const req = JSON.parse(buf.trim()) as { op: string; body?: string; sessionId: string };
          if (req.op === "deliver") deliveredBody = req.body ?? "";
          sock.write(`${JSON.stringify({ ok: true, sessionId: nativeId, hostPid: 42424 })}\n`);
          sock.end();
        });
      });
      await new Promise<void>((r) => srv.listen(socketPath, r));

      try {
        const viaChannel = await runtime.pipeline.dispatch({
          target: { kind: "native", id: nativeId, harness: "claude" },
          body: "hello via structured channel",
          senderId: "art",
        });
        expect(viaChannel.ok).toBe(true);
        if (viaChannel.ok) {
          expect(viaChannel.adapterId).toBe("claude-channel");
          // Blocker 5 regression: fire-and-forget channel acceptance records `delivered`, NOT `completed`!
          expect(viaChannel.flight.state).toBe("delivered");
        }
        expect(deliveredBody).toBe("hello via structured channel");

        // 3. Second live Claude PID on same session -> multiple_surfaces conflict!
        writeFileSync(join(sessionsDir, "53535.json"), JSON.stringify({ pid: 53535, sessionId: nativeId, cwd: "/tmp/work", status: "idle" }));
        alivePids.add(53535);
        const multi = await runtime.pipeline.dispatch({
          target: { kind: "native", id: nativeId, harness: "claude" },
          body: "ambiguous live",
          senderId: "art",
        });
        expect(multi.ok).toBe(false);
        if (!multi.ok) expect(multi.error.code).toBe("multiple_surfaces");
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }

      // Blocker 3 regression: half-written/corrupt Claude session record MUST fail closed (surface_unavailable), NEVER resume!
      alivePids.clear();
      writeFileSync(join(sessionsDir, "corrupt.json"), "{half-written");
      const corruptRefused = await runtime.pipeline.dispatch({
        target: { kind: "native", id: nativeId, harness: "claude" },
        body: "do not resume when ownership unreadable",
        senderId: "art",
      });
      expect(corruptRefused.ok).toBe(false);
      if (!corruptRefused.ok) expect(corruptRefused.error.code).toBe("surface_unavailable");
      rmSync(join(sessionsDir, "corrupt.json"), { force: true });

      // 4. Once external PIDs exit and session records are clean, cold --resume via AgentSessionTransport works + permission gate round-trip!
      const resumed = await runtime.pipeline.dispatch({
        target: { kind: "native", id: nativeId, harness: "claude" },
        body: "now resume cleanly",
        senderId: "art",
      });
      expect(resumed.ok).toBe(true);
      if (resumed.ok) {
        const done = await runtime.pipeline.waitForFlight(resumed.flight.id, 2_000);
        expect(done?.state).toBe("completed");
        expect(done?.output).toBe("echo:now resume cleanly");
      }

      // 5. Permission gate round-trip via AgentSessionTransport -> control("answer") -> decide().
      mockInstance!.emitApprovalGate = true;
      const gated = await runtime.pipeline.dispatch({
        target: { kind: "native", id: nativeId, harness: "claude" },
        body: "needs approval",
        senderId: "art",
      });
      expect(gated.ok).toBe(true);
      if (gated.ok) {
        await Bun.sleep(20);
        const gates = runtime.store.listOpenGates(gated.session.id);
        expect(gates.length).toBe(1);
        const ans = await runtime.pipeline.control({
          target: { kind: "session", id: gated.session.id },
          action: "answer",
          senderId: "art",
          gateId: gates[0]!.id,
          answer: { decision: "approve" },
        });
        expect(ans.ok).toBe(true);
        const done = await runtime.pipeline.waitForFlight(gated.flight.id, 2_000);
        expect(done?.state).toBe("completed");
        expect(done?.output).toBe("decided:approve");
        expect(mockInstance!.lastDecision?.decision).toBe("approve");
      }
    } finally {
      await runtime.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Harness #2 (Codex): external live PID blocks cold thread/resume; sandbox & model options pass cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-codex-test-"));
    let externalPids: number[] = [77777];
    let capturedConfig: AdapterConfig | null = null;

    const runtime = createScoutRuntime({
      localNodeId: "mac-local",
      plugins: [
        codexPlugin({
          provider: { codexHome: dir, findExternalPids: () => externalPids },
          skipBinaryCheck: true,
          factory: (cfg) => {
            capturedConfig = cfg;
            return new MockAgentSessionAdapter(cfg);
          },
        }),
      ],
    });

    try {
      const sess = runtime.store.upsertSession({
        authorityNode: "mac-local",
        harness: "codex",
        nativeId: "thr_codex_1",
        projectDir: dir,
        policy: { sandbox: "read-only" },
        requestedRuntime: { model: "gpt-5.4", reasoningEffort: "high" },
      });

      const blocked = await runtime.pipeline.dispatch({
        target: { kind: "session", id: sess.id },
        body: "do not collide",
        senderId: "art",
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error.code).toBe("live_session_not_attachable");

      externalPids = [];
      const ok = await runtime.pipeline.dispatch({
        target: { kind: "session", id: sess.id },
        body: "run codex turn",
        senderId: "art",
      });
      expect(ok.ok).toBe(true);
      expect(capturedConfig).not.toBeNull();
      expect(capturedConfig!.options?.threadId).toBe("thr_codex_1");
      expect(capturedConfig!.options?.sandbox).toBe("read-only");
      expect(capturedConfig!.options?.launchArgs).toEqual(["-m", "gpt-5.4", "-c", 'model_reasoning_effort="high"']);
    } finally {
      await runtime.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Harnesses #3-#5 (Antigravity, ACP, Pi), External Surface fail-closed, missing binary check, and bounded JSONL head read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-fleet-test-"));
    const jsonl = join(dir, "big.jsonl");
    writeFileSync(jsonl, `${JSON.stringify({ cwd: "/tmp/bounded-cwd" })}\n${"x".repeat(80_000)}\n`);
    expect(readFirstJsonlCwdBounded(jsonl)).toBe("/tmp/bounded-cwd");

    let extState = "weird-unrecognized-state";
    const sentExternal: string[] = [];

    const runtime = createScoutRuntime({
      localNodeId: "mac-local",
      plugins: [
        antigravityPlugin({ skipBinaryCheck: true, factory: (cfg) => new MockAgentSessionAdapter(cfg) }),
        piPlugin({ skipBinaryCheck: true, factory: (cfg) => new MockAgentSessionAdapter(cfg) }),
        // Real binary check for a nonexistent command -> fails cleanly as surface_unavailable, NEVER crashes!
        acpPlugin({
          ...ACP_HARNESS_DESCRIPTORS[1]!,
          harness: "missing-bin",
          adapterId: "missing-bin-acp",
          binaryCheck: { command: "definitely-nonexistent-scout-binary-xyz" },
        }),
        externalSurfacePlugin({
          id: "ext-herdr",
          harness: "pi",
          surfaceTier: "terminal",
          priority: 5,
          client: {
            async findSurface() {
              return { location: "herdr:pane-1", state: extState };
            },
            async sendText(_loc, body) {
              sentExternal.push(body);
              return { ok: true };
            },
          },
        }),
      ],
    });

    try {
      // Missing binary -> honest surface_unavailable (no uncaught ENOENT crash!).
      const missingRes = await runtime.pipeline.dispatch({
        target: { kind: "project", dir, harness: "missing-bin" },
        body: "hello",
        senderId: "art",
      });
      expect(missingRes.ok).toBe(false);
      if (!missingRes.ok) expect(missingRes.error.code).toBe("surface_unavailable");

      // Inspecting nonexistent native ID returns session_not_found and writes ZERO rows!
      const before = runtime.store.getCounts().sessions;
      const insp = await runtime.pipeline.inspect({ kind: "native", id: "does-not-exist-999" });
      expect(insp.ok).toBe(false);
      expect(runtime.store.getCounts().sessions).toBe(before);

      // External surface with unknown state fails closed (activity_unknown).
      const piSess = runtime.store.upsertSession({
        authorityNode: "mac-local",
        harness: "pi",
        nativeId: "pi-1",
        projectDir: dir,
      });
      const unknown = await runtime.pipeline.dispatch({
        target: { kind: "session", id: piSess.id },
        body: "hello pi",
        senderId: "art",
      });
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.error.code).toBe("activity_unknown");

      // Once external surface reports idle, omitted mode normalizes to "submit" and delivers cleanly!
      extState = "idle";
      const ok = await runtime.pipeline.dispatch({
        target: { kind: "session", id: piSess.id },
        body: "hello idle pi",
        senderId: "art",
      });
      expect(ok.ok).toBe(true);
      expect(sentExternal).toEqual(["hello idle pi"]);

      // Pi cannot enforce sandbox="read-only" -> MUST fail closed with policy_denied!
      const piReadOnly = await runtime.pipeline.dispatch({
        target: { kind: "project", dir, harness: "pi" },
        body: "try read-only on pi",
        policy: { sandbox: "read-only" },
        senderId: "art",
      });
      expect(piReadOnly.ok).toBe(false);
      if (!piReadOnly.ok) expect(piReadOnly.error.code).toBe("policy_denied");
    } finally {
      await runtime.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ClaudeProvider verifies UTC procStart via real ps under non-UTC TZ and ignores flat-* tmux copies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-claude-tz-test-"));
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const prevTz = process.env.TZ;

    try {
      // Read the child's actual UTC lstart (same format Claude writes to procStart).
      const psProc = Bun.spawn(["ps", "-p", String(child.pid), "-o", "lstart="], {
        stdout: "pipe",
        stderr: "ignore",
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      });
      const utcStart = (await new Response(psProc.stdout).text()).trim();
      expect(utcStart.length).toBeGreaterThan(0);

      const nativeId = "aaaaaaaa-bbbb-4ccc-8ddd-111111111111";
      // Real operator session record with UTC procStart
      writeFileSync(
        join(sessionsDir, `${child.pid}.json`),
        JSON.stringify({ pid: child.pid, sessionId: nativeId, cwd: dir, status: "idle", procStart: utcStart }),
      );
      // Scout flat-* tmux copy record sharing the same sessionId must be ignored
      writeFileSync(
        join(sessionsDir, "flat-copy.json"),
        JSON.stringify({
          pid: child.pid,
          sessionId: nativeId,
          cwd: dir,
          status: "idle",
          procStart: utcStart,
          tmux: { session: "flat-claude-copy" },
        }),
      );

      // Force non-UTC local timezone (America/New_York = UTC-5) and call real non-stubbed defaultVerifyPid!
      process.env.TZ = "America/New_York";
      const provider = new ClaudeProvider({ claudeDir: dir });
      const identity = await provider.identify({
        id: "s-tz",
        authorityNode: "local",
        harness: "claude",
        nativeId,
        agentId: null,
        projectDir: dir,
        state: "idle",
        policy: { sandbox: "workspace-write" },
        desiredRuntime: {},
        observedRuntime: {},
        metadata: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      expect(identity).not.toBeNull();
      expect(identity!.livePids).toEqual([child.pid]);
      expect(identity!.externalLivePids).toEqual([child.pid]);
      expect(identity!.resumable).toBe(false);
    } finally {
      child.kill();
      await child.exited.catch(() => {});
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
