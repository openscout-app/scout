// Real-stdio wire-faithful mock harness tests ($0 LLM cost, 0 API keys, < 1s).
// Exercises REAL createClaudeCodeAdapter & REAL createAcpAdapter spawning REAL OS subprocesses
// over REAL stdin/stdout pipes: spawn, cold --resume memory, --fork-session parent isolation,
// control_request interrupt, crash-and-respawn, ACP reasoning-block filtering, and interactive permission gates!

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpAdapter } from "@openscout/agent-sessions";
import { acpPlugin, claudePlugin, createScoutRuntime } from "../index.js";

const MOCK_CLAUDE_BIN = join(import.meta.dir, "mock-claude-cli.ts");
const MOCK_ACP_BIN = join(import.meta.dir, "mock-acp-cli.ts");

chmodSync(MOCK_CLAUDE_BIN, 0o755);
chmodSync(MOCK_ACP_BIN, 0o755);

describe("Zero-LLM Real-Stdio Wire Mock Harness", () => {
  test("Claude real-stdio mock: spawn -> cold --resume memory -> --fork-session isolation -> crash & respawn -> interrupt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-wire-claude-"));
    const prevBin = process.env.OPENSCOUT_CLAUDE_BIN;
    const prevState = process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
    process.env.OPENSCOUT_CLAUDE_BIN = MOCK_CLAUDE_BIN;
    process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = join(dir, "mock-state");

    const runtime = createScoutRuntime({
      localNodeId: "wire-mock-node",
      storePath: join(dir, "scout.sqlite"),
      plugins: [claudePlugin({ provider: { claudeDir: join(dir, ".claude") } })],
    });

    try {
      // 1. Spawn fresh session & remember codeword over real Claude stream-json wire!
      const t1 = await runtime.pipeline.dispatch({
        target: { kind: "project", dir, harness: "claude" },
        body: "REMEMBER:FALCON_77",
        senderId: "art",
        policy: { sandbox: "read-only" },
        runtime: { model: "mock-opus" },
      });
      expect(t1.ok).toBe(true);
      if (!t1.ok) return;
      const f1 = await runtime.pipeline.waitForFlight(t1.flight.id, 5_000);
      expect(f1?.state).toBe("completed");
      expect(f1?.output).toBe("ACK:FALCON_77");
      const parentNativeId = runtime.store.getSession(t1.session.id)?.nativeId;
      expect(parentNativeId).toBeTruthy();

      // 2. Close live subprocess completely, then cold --resume and verify memory round-trip!
      await runtime.pipeline.control({ target: { kind: "session", id: t1.session.id }, action: "close", senderId: "art" });
      const t2 = await runtime.pipeline.dispatch({
        target: { kind: "session", id: t1.session.id },
        body: "RECALL",
        senderId: "art",
      });
      expect(t2.ok).toBe(true);
      if (!t2.ok) return;
      const f2 = await runtime.pipeline.waitForFlight(t2.flight.id, 5_000);
      expect(f2?.state).toBe("completed");
      expect(f2?.output).toBe("RECALLED:FALCON_77");

      // 3. Real --fork-session inherits parent memory into a NEW child session without mutating parent nativeId!
      const forked = await runtime.pipeline.dispatch({
        target: { kind: "session", id: t1.session.id },
        body: "RECALL",
        mode: "fork",
        senderId: "art",
      });
      expect(forked.ok).toBe(true);
      if (!forked.ok) return;
      const fFork = await runtime.pipeline.waitForFlight(forked.flight.id, 5_000);
      expect(fFork?.state).toBe("completed");
      expect(fFork?.output).toBe("RECALLED:FALCON_77");
      expect(forked.session.id).not.toBe(t1.session.id);
      expect(forked.session.forkedFrom).toBe(t1.session.id);
      expect(runtime.store.getSession(t1.session.id)?.nativeId).toBe(parentNativeId);

      // 4. Mid-turn subprocess crash -> flight fails, dead process evicted, next turn respawns & succeeds!
      const crashed = await runtime.pipeline.dispatch({
        target: { kind: "session", id: t1.session.id },
        body: "[[CRASH]]",
        senderId: "art",
      });
      expect(crashed.ok).toBe(true);
      if (crashed.ok) {
        const fCrash = await runtime.pipeline.waitForFlight(crashed.flight.id, 5_000);
        expect(fCrash?.state).toBe("failed");
      }
      const recovered = await runtime.pipeline.dispatch({
        target: { kind: "session", id: t1.session.id },
        body: "RECALL",
        senderId: "art",
      });
      expect(recovered.ok).toBe(true);
      if (recovered.ok) {
        const fRec = await runtime.pipeline.waitForFlight(recovered.flight.id, 5_000);
        expect(fRec?.state).toBe("completed");
        expect(fRec?.output).toBe("RECALLED:FALCON_77");
      }

      // 5. Real control_request interrupt on a hanging turn!
      const hanging = await runtime.pipeline.dispatch({
        target: { kind: "session", id: t1.session.id },
        body: "[[HANG]]",
        senderId: "art",
      });
      expect(hanging.ok).toBe(true);
      if (hanging.ok) {
        await Bun.sleep(40);
        const intr = await runtime.pipeline.control({
          target: { kind: "session", id: t1.session.id },
          action: "interrupt",
          senderId: "art",
        });
        expect(intr.ok).toBe(true);
        const fIntr = await runtime.pipeline.waitForFlight(hanging.flight.id, 5_000);
        expect(fIntr?.state === "cancelled" || fIntr?.state === "completed").toBe(true);
      }
    } finally {
      await runtime.shutdown();
      if (prevBin === undefined) delete process.env.OPENSCOUT_CLAUDE_BIN;
      else process.env.OPENSCOUT_CLAUDE_BIN = prevBin;
      if (prevState === undefined) delete process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
      else process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = prevState;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ACP real-stdio mock: verifies mcpServers spec, filters reasoning chunks, and completes interactive permission gate round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-wire-acp-"));
    const runtime = createScoutRuntime({
      localNodeId: "wire-acp-node",
      storePath: join(dir, "scout.sqlite"),
      plugins: [
        acpPlugin(
          {
            harness: "mock-acp",
            adapterId: "mock-acp-proto",
            binaryCheck: { command: MOCK_ACP_BIN },
            factory: (cfg) =>
              createAcpAdapter({
                ...cfg,
                options: {
                  ...cfg.options,
                  adapterType: "mock-acp",
                  command: MOCK_ACP_BIN,
                  args: [],
                  requireAuth: false,
                },
              }),
          },
        ),
      ],
    });

    try {
      // 1. Standard turn: thought chunk MUST NOT leak into final output; nativeId bound!
      const t1 = await runtime.pipeline.dispatch({
        target: { kind: "project", dir, harness: "mock-acp" },
        body: "PONG",
        senderId: "art",
      });
      expect(t1.ok).toBe(true);
      if (!t1.ok) return;
      const f1 = await runtime.pipeline.waitForFlight(t1.flight.id, 5_000);
      expect(f1?.state).toBe("completed");
      expect(f1?.output).toBe("PONG");
      expect(f1?.output?.includes("INTERNAL_THOUGHT")).toBe(false);
      expect(runtime.store.getSession(t1.session.id)?.nativeId).toMatch(/^acp_/);

      // 2. Real server -> client `session/request_permission` -> Scout Gate -> control("answer") -> completion!
      const t2 = await runtime.pipeline.dispatch({
        target: { kind: "session", id: t1.session.id },
        body: "[[REQUIRE_APPROVAL]]",
        senderId: "art",
      });
      expect(t2.ok).toBe(true);
      if (!t2.ok) return;

      // Wait briefly for the subprocess to emit `session/request_permission` and open a core Gate.
      let openGates = runtime.store.listOpenGates(t1.session.id);
      for (let i = 0; i < 40 && openGates.length === 0; i++) {
        await Bun.sleep(25);
        openGates = runtime.store.listOpenGates(t1.session.id);
      }
      expect(openGates.length).toBe(1);
      expect(openGates[0]!.kind).toBe("permission");

      const ans = await runtime.pipeline.control({
        target: { kind: "session", id: t1.session.id },
        action: "answer",
        senderId: "art",
        gateId: openGates[0]!.id,
        answer: { decision: "approve", scope: "once" },
      });
      expect(ans.ok).toBe(true);

      const f2 = await runtime.pipeline.waitForFlight(t2.flight.id, 5_000);
      expect(f2?.state).toBe("completed");
      expect(f2?.output).toBe("APPROVED_AND_DONE");
    } finally {
      await runtime.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
