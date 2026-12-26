import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudePlugin, createScoutRuntime, GoldenBaseSessionResolver } from "./index.js";

const MOCK_CLAUDE_BIN = join(import.meta.dir, "testing", "mock-claude-cli.ts");
chmodSync(MOCK_CLAUDE_BIN, 0o755);

describe("GoldenBaseSessionResolver (zero-hardcoded specialist fork profiles)", () => {
  test("auto-forks from <agentsDir>/<name>/base-session.json, inherits golden memory, isolates child turns, and rejects tamper/traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-golden-fork-"));
    const agentsDir = join(dir, "agents");
    const claudeDir = join(dir, ".claude");
    const workDir = join(dir, "workspace");
    mkdirSync(workDir, { recursive: true });

    const prevBin = process.env.OPENSCOUT_CLAUDE_BIN;
    const prevState = process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.OPENSCOUT_CLAUDE_BIN = MOCK_CLAUDE_BIN;
    process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = join(dir, "mock-state");
    process.env.CLAUDE_CONFIG_DIR = claudeDir;

    const runtime = createScoutRuntime({
      localNodeId: "mac-local",
      storePath: join(dir, "v2.sqlite"),
      goldenAgentsDir: agentsDir,
      plugins: [claudePlugin({ provider: { claudeDir } })],
    });
    // Replace default resolver with explicit claudeDir for SHA-256 test isolation.
    runtime.registry.registerResolver(new GoldenBaseSessionResolver({ agentsDir, claudeDir }));

    try {
      // 1. Seed a golden mock Claude session containing canonical memory.
      const seed = await runtime.pipeline.dispatch({
        target: { kind: "project", dir: workDir, harness: "claude" },
        body: "REMEMBER:GOLDEN_CANON_42",
        senderId: "seeder",
      });
      expect(seed.ok).toBe(true);
      if (!seed.ok) return;
      const seedDone = await runtime.pipeline.waitForFlight(seed.flight.id, 5_000);
      expect(seedDone?.output).toBe("ACK:GOLDEN_CANON_42");
      const goldenNativeId = runtime.store.getSession(seed.session.id)!.nativeId!;
      await runtime.pipeline.control({ target: { kind: "session", id: seed.session.id }, action: "close", senderId: "seeder" });

      // Write a transcript file matching Claude's project slug and seal its SHA-256 in base-session.json.
      const slug = workDir.replace(/[^a-zA-Z0-9]/g, "-");
      const transcriptDir = join(claudeDir, "projects", slug);
      mkdirSync(transcriptDir, { recursive: true });
      const transcriptPath = join(transcriptDir, `${goldenNativeId}.jsonl`);
      const transcriptContent = `${JSON.stringify({ cwd: workDir, sessionId: goldenNativeId })}\n`;
      writeFileSync(transcriptPath, transcriptContent, "utf8");
      const sha256 = createHash("sha256").update(transcriptContent).digest("hex");

      const specDir = join(agentsDir, "demo-specialist");
      mkdirSync(specDir, { recursive: true });
      writeFileSync(
        join(specDir, "base-session.json"),
        JSON.stringify({
          agent: "demo-specialist",
          baseVersion: "v1",
          harness: "claude",
          model: "mock-opus",
          cwd: workDir,
          nativeSessionId: goldenNativeId,
          transcriptSha256: sha256,
        }),
      );

      // 2. Dispatch to { kind: "agent", id: "demo-specialist" } (without even specifying mode: "fork"!)
      const fork1 = await runtime.pipeline.dispatch({
        target: { kind: "agent", id: "demo-specialist" },
        body: "RECALL",
        senderId: "art",
      });
      expect(fork1.ok).toBe(true);
      if (!fork1.ok) return;
      const fork1Done = await runtime.pipeline.waitForFlight(fork1.flight.id, 5_000);
      expect(fork1Done?.state).toBe("completed");
      expect(fork1Done?.output).toBe("RECALLED:GOLDEN_CANON_42");

      const child1 = runtime.store.getSession(fork1.session.id)!;
      expect(child1.nativeId).toBeTruthy();
      expect(child1.nativeId).not.toBe(goldenNativeId);
      expect(child1.metadata.forceFork).toBeUndefined();
      expect(child1.metadata.goldenBase).toBe(true);

      // 3. Follow-up on child1 modifies child1's state (does NOT re-fork and does NOT pollute golden base!).
      const childTurn2 = await runtime.pipeline.dispatch({
        target: { kind: "session", id: child1.id },
        body: "REMEMBER:CHILD1_ONLY",
        senderId: "art",
      });
      expect(childTurn2.ok).toBe(true);
      if (childTurn2.ok) {
        const d2 = await runtime.pipeline.waitForFlight(childTurn2.flight.id, 5_000);
        expect(d2?.output).toBe("ACK:CHILD1_ONLY");
      }

      // 4. A second independent dispatch to "demo-specialist" forks cleanly from the untouched golden base!
      const fork2 = await runtime.pipeline.dispatch({
        target: { kind: "agent", id: "demo-specialist" },
        body: "RECALL",
        senderId: "art",
      });
      expect(fork2.ok).toBe(true);
      if (fork2.ok) {
        const fork2Done = await runtime.pipeline.waitForFlight(fork2.flight.id, 5_000);
        expect(fork2Done?.output).toBe("RECALLED:GOLDEN_CANON_42");
        const child2 = runtime.store.getSession(fork2.session.id)!;
        expect(child2.nativeId).not.toBe(goldenNativeId);
        expect(child2.nativeId).not.toBe(child1.nativeId);
      }

      // 5. Path traversal rejected cleanly.
      const traversal = await runtime.pipeline.dispatch({
        target: { kind: "agent", id: "../demo-specialist" },
        body: "hi",
        senderId: "art",
      });
      expect(traversal.ok).toBe(false);
      if (!traversal.ok) expect(traversal.error.code).toBe("session_not_found");

      // 6. Tampered golden transcript fails closed on SHA-256 mismatch!
      writeFileSync(transcriptPath, `${transcriptContent}{"tampered":true}\n`, "utf8");
      const tampered = await runtime.pipeline.dispatch({
        target: { kind: "agent", id: "demo-specialist" },
        body: "RECALL",
        senderId: "art",
      });
      expect(tampered.ok).toBe(false);
      if (!tampered.ok) {
        expect(tampered.error.code).toBe("session_not_found");
        expect(tampered.error.message).toContain("SHA-256 mismatch");
      }
    } finally {
      await runtime.shutdown();
      if (prevBin === undefined) delete process.env.OPENSCOUT_CLAUDE_BIN;
      else process.env.OPENSCOUT_CLAUDE_BIN = prevBin;
      if (prevState === undefined) delete process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
      else process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = prevState;
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
