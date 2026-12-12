import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, test } from "bun:test";

import { locateHarnessSession } from "./session-locator.js";

const roots: string[] = [];

function makeRoot(prefix: string): string {
  const root = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("locateHarnessSession", () => {
  test("finds a mirrored Claude session only when the mirror is enabled alongside an override", () => {
    const key = "OPENSCOUT_HUB_CLAUDE_MIRROR_ROOT";
    const original = process.env[key];
    try {
      const mirror = makeRoot("claude-mirror");
      const dir = join(mirror, "cloud-label");
      mkdirSync(dir);
      const path = join(dir, "mirror-session.jsonl");
      writeFileSync(path, JSON.stringify({ type: "user", sessionId: "mirror-session", cwd: "/home/user/repo" }) + "\n");
      const input = { nativeSessionId: "mirror-session", harness: "claude" as const, claudeProjectsRoot: makeRoot("claude-local") };
      delete process.env[key];
      expect(locateHarnessSession(input)).toMatchObject({ ok: false, reason: "session_unknown" });
      process.env[key] = mirror;
      expect(locateHarnessSession(input)).toMatchObject({ ok: true, session: { path, harness: "claude" } });
    } finally {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });

  test("does not assign Claude a nonexistent decoded cwd", () => {
    const root = makeRoot("claude-slug");
    const dir = join(root, "-example-worktrees-my-project");
    mkdirSync(dir);
    writeFileSync(join(dir, "late-cwd.jsonl"), JSON.stringify({ type: "last-prompt" }) + "\n");
    const result = locateHarnessSession({
      nativeSessionId: "late-cwd",
      harness: "claude",
      claudeProjectsRoot: root,
      codexSessionsRoot: makeRoot("codex-empty"),
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.session.cwd).toBe("");
  });

  test("reads a long transcript's head only, and still finds its session and folder", () => {
    const root = makeRoot("claude-long");
    const dir = join(root, "-work-app");
    mkdirSync(dir);
    const cwd = makeRoot("claude-long-cwd");
    const sessionId = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000";
    const head = JSON.stringify({ type: "user", sessionId, cwd }) + "\n";
    // A body far past the head, in multi-byte text so the cut can land mid-character.
    const body = (JSON.stringify({ type: "assistant", text: "é".repeat(4_000) }) + "\n").repeat(200);
    writeFileSync(join(dir, "another-name.jsonl"), head + body);

    const result = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "claude",
      claudeProjectsRoot: root,
      codexSessionsRoot: makeRoot("codex-empty"),
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.session).toMatchObject({ nativeSessionId: sessionId, cwd, match: "jsonl" });
  });


  test("finds a Codex rollout by session id and cwd", () => {
    const codexRoot = makeRoot("codex-sessions");
    const day = join(codexRoot, "2026", "08", "03");
    mkdirSync(day, { recursive: true });
    const sessionId = "019fbee7-2a7f-7eb0-84bf-da22717c74d0";
    const path = join(day, `rollout-2026-08-03T12-00-00-${sessionId}.jsonl`);
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "session_meta",
        payload: {
          id: sessionId,
          session_id: sessionId,
          cwd: "/Users/you/dev/blink",
        },
      })}\n`,
    );

    const result = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "codex",
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-empty"),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.session.harness).toBe("codex");
    expect(result.session.nativeSessionId).toBe(sessionId);
    expect(result.session.cwd).toBe("/Users/you/dev/blink");
    expect(result.session.path).toBe(path);
  });

  test("does not offer a Guardian rollout as a resumable Codex session by filename", () => {
    const codexSessionsRoot = makeRoot("codex-review");
    const nativeSessionId = "019fbee7-2a7f-7eb0-84bf-da22717c74d0";
    const payload = { id: nativeSessionId, cwd: "/repo", thread_source: "guardian_review" };
    writeFileSync(join(codexSessionsRoot, `rollout-${nativeSessionId}.jsonl`), JSON.stringify({ type: "session_meta", payload }) + "\n");
    expect(locateHarnessSession({ harness: "codex", nativeSessionId, codexSessionsRoot }))
      .toMatchObject({ ok: false, reason: "session_unknown" });
  });

  test("fails closed on cwd conflict", () => {
    const codexRoot = makeRoot("codex-cwd");
    const day = join(codexRoot, "2026", "08", "03");
    mkdirSync(day, { recursive: true });
    const sessionId = "019fbee7-aaaa-bbbb-cccc-ddddeeeeffff";
    writeFileSync(
      join(day, `rollout-${sessionId}.jsonl`),
      `${JSON.stringify({
        type: "session_meta",
        payload: { id: sessionId, cwd: "/Users/you/dev/blink" },
      })}\n`,
    );

    const result = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "codex",
      projectPath: "/Users/you/dev/openscout",
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-empty-2"),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("session_cwd_conflict");
  });

  test("requires --project when Codex rollout has no cwd", () => {
    const codexRoot = makeRoot("codex-nocwd");
    const day = join(codexRoot, "2026", "08", "03");
    mkdirSync(day, { recursive: true });
    const sessionId = "019fbee7-1111-2222-3333-444455556666";
    writeFileSync(
      join(day, `rollout-${sessionId}.jsonl`),
      `${JSON.stringify({ type: "session_meta", payload: { id: sessionId } })}\n`,
    );

    const missing = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "codex",
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-empty-3"),
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe("session_not_resumable");

    const withProject = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "codex",
      projectPath: "/Users/you/dev/blink",
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-empty-4"),
    });
    expect(withProject.ok).toBe(true);
    if (withProject.ok) expect(withProject.session.cwd).toBe("/Users/you/dev/blink");
  });

  test("the caller's own folder never conflicts with the session's folder", () => {
    const codexRoot = makeRoot("codex-caller-elsewhere");
    const day = join(codexRoot, "2026", "08", "03");
    mkdirSync(day, { recursive: true });
    const sessionId = "019fbee7-7777-8888-9999-aaaabbbbcccc";
    writeFileSync(
      join(day, `rollout-${sessionId}.jsonl`),
      `${JSON.stringify({
        type: "session_meta",
        payload: { id: sessionId, cwd: "/work/blink" },
      })}\n`,
    );

    const result = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "codex",
      fallbackCwd: "/work/openscout",
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-empty-caller-1"),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.session.cwd).toBe("/work/blink");

    // A project the request names still has to match.
    const named = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "codex",
      projectPath: "/work/openscout",
      fallbackCwd: "/work/blink",
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-empty-caller-2"),
    });
    expect(named.ok).toBe(false);
    if (!named.ok) expect(named.reason).toBe("session_cwd_conflict");
  });

  test("the caller's folder fills in a cwd the store does not have", () => {
    const codexRoot = makeRoot("codex-caller-fallback");
    const day = join(codexRoot, "2026", "08", "03");
    mkdirSync(day, { recursive: true });
    const sessionId = "019fbee7-dddd-eeee-ffff-000011112222";
    writeFileSync(
      join(day, `rollout-${sessionId}.jsonl`),
      `${JSON.stringify({ type: "session_meta", payload: { id: sessionId } })}\n`,
    );

    const fromCaller = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "codex",
      fallbackCwd: "/work/openscout",
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-empty-caller-3"),
    });
    expect(fromCaller.ok).toBe(true);
    if (fromCaller.ok) expect(fromCaller.session.cwd).toBe("/work/openscout");

    // The named project wins over where the caller is.
    const named = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "codex",
      projectPath: "/work/blink",
      fallbackCwd: "/work/openscout",
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-empty-caller-4"),
    });
    expect(named.ok).toBe(true);
    if (named.ok) expect(named.session.cwd).toBe("/work/blink");
  });

  test("returns session_unknown when absent", () => {
    const result = locateHarnessSession({
      nativeSessionId: "does-not-exist",
      harness: "codex",
      codexSessionsRoot: makeRoot("codex-none"),
      claudeProjectsRoot: makeRoot("claude-none"),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("session_unknown");
  });

  test("Blink incident id shape is locatable from filename alone", () => {
    const codexRoot = makeRoot("codex-filename");
    const day = join(codexRoot, "2026", "08", "01");
    mkdirSync(day, { recursive: true });
    const sessionId = "019fbee7-2a7f-7eb0-84bf-da22717c74d0";
    writeFileSync(
      join(day, `rollout-2026-08-01T15-57-28-${sessionId}.jsonl`),
      `${JSON.stringify({
        type: "session_meta",
        payload: { id: sessionId, cwd: "/Users/you/dev/blink" },
      })}\n`,
    );

    const result = locateHarnessSession({
      nativeSessionId: sessionId,
      codexSessionsRoot: codexRoot,
      claudeProjectsRoot: makeRoot("claude-fn"),
    });
    expect(result.ok).toBe(true);
  });

  test("locates an Antigravity conversation by brain transcript and workspace_uris index", () => {
    const agyRoot = makeRoot("agy-root");
    const sessionId = "d9f25f4b-452c-40e0-a2ee-747356eeedd3";
    const workspace = makeRoot("agy-workspace");
    const logsDir = join(agyRoot, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, "transcript.jsonl"), `${JSON.stringify({ type: "user", text: "hello" })}\n`);

    const db = new Database(join(agyRoot, "conversation_summaries.db"));
    try {
      db.run("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)");
      db.run("INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)", [
        sessionId,
        JSON.stringify([pathToFileURL(workspace).href]),
      ]);
    } finally {
      db.close();
    }

    const byHarness = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "antigravity",
      codexSessionsRoot: makeRoot("codex-empty-agy"),
      claudeProjectsRoot: makeRoot("claude-empty-agy"),
      antigravityRoots: [agyRoot],
    });
    expect(byHarness.ok).toBe(true);
    if (byHarness.ok) {
      expect(byHarness.session.harness).toBe("antigravity");
      expect(byHarness.session.nativeSessionId).toBe(sessionId);
      expect(byHarness.session.cwd).toBe(workspace);
      expect(byHarness.session.match).toBe("brain_dir");
    }

    const byAlias = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "antigravity_acp",
      codexSessionsRoot: makeRoot("codex-empty-agy-2"),
      claudeProjectsRoot: makeRoot("claude-empty-agy-2"),
      antigravityRoots: [agyRoot],
    });
    expect(byAlias.ok).toBe(true);
    if (byAlias.ok) {
      expect(byAlias.session.harness).toBe("antigravity");
      expect(byAlias.session.cwd).toBe(workspace);
    }

    const conflict = locateHarnessSession({
      nativeSessionId: sessionId,
      harness: "agy",
      projectPath: "/tmp/other-workspace",
      codexSessionsRoot: makeRoot("codex-empty-agy-3"),
      claudeProjectsRoot: makeRoot("claude-empty-agy-3"),
      antigravityRoots: [agyRoot],
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.reason).toBe("session_cwd_conflict");
  });

  test("locates an Antigravity conversation without an index using fallbackCwd", () => {
    const agyRoot = makeRoot("agy-no-db");
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const logsDir = join(agyRoot, "brain", sessionId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, "transcript.jsonl"), `${JSON.stringify({ type: "user", text: "hi" })}\n`);

    const result = locateHarnessSession({
      nativeSessionId: sessionId,
      fallbackCwd: "/work/openscout",
      codexSessionsRoot: makeRoot("codex-empty-agy-4"),
      claudeProjectsRoot: makeRoot("claude-empty-agy-4"),
      antigravityRoots: [agyRoot],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.session.harness).toBe("antigravity");
      expect(result.session.cwd).toBe("/work/openscout");
    }
  });
});
