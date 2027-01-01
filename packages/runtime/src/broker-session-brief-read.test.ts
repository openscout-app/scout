import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  registerSecretValue,
  resetSecretRegistryForTests,
} from "@openscout/agent-sessions/secret-redaction";
import {
  OBSERVED_SESSION_BRIEF_LIMITS,
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  type AgentEndpoint,
  type ObservedSessionBrief,
  type ObservedSessionRadar,
  type ObservedSessionWorkspaceFootprint,
} from "@openscout/protocol";
import { createBrokerHttpRouter, type BrokerHttpRouterDeps } from "./broker-http-router.js";
import {
  classifyToolAction,
  createSessionBriefRead,
  createSessionRadarRead,
  SESSION_BRIEF_FULL_READ_MAX_BYTES,
  SESSION_BRIEF_HEAD_READ_BYTES,
  SESSION_BRIEF_TAIL_READ_BYTES,
} from "./broker-session-brief-read.js";
import { SessionAttributionStore } from "./attribution/index.js";
import { meshRouteTierFor } from "./mesh-route-matrix.js";
import { readWorkspaceFootprint } from "./session-workspace.js";
import { execSystemFile } from "./system-probes/exec.js";
import type { DiscoveredTranscript, DiscoverySnapshot } from "./tail/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "scout-session-brief-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => resetSecretRegistryForTests());

let seq = 0;
const BASE_NOW_MS = Date.parse("2026-06-15T12:00:30Z");

const STUB_WORKSPACE: ObservedSessionWorkspaceFootprint = {
  available: true,
  repoRoot: root,
  repoName: basename(root),
  branch: "feat/briefs",
  headCommit: "abc1234",
  dirtyFiles: ["src/a.ts"],
  changedCount: 1,
  ahead: 2,
  behind: 0,
};

function writeJsonl(records: unknown[]): string {
  const path = join(root, `transcript-${++seq}.jsonl`);
  const content = records
    .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
    .join("\n");
  writeFileSync(path, `${content}\n`);
  return path;
}

function makeCache(
  transcripts: DiscoveredTranscript[],
  sources: Array<{ harness: string; availability: "available" | "unavailable" | "unknown" | "not_scanned" }> = [
    { harness: "claude", availability: "available" },
    { harness: "codex", availability: "available" },
    { harness: "pi", availability: "available" },
  ],
): DiscoverySnapshot {
  return {
    generatedAt: BASE_NOW_MS,
    processes: [],
    transcripts,
    totals: {
      total: 0,
      transcripts: transcripts.length,
      scoutManaged: 0,
      hudsonManaged: 0,
      unattributed: transcripts.length,
    },
    readStatus: {
      initialized: true,
      scope: "shallow",
      sources: sources.map((source) => ({ ...source, processes: "available" as const })),
    },
  };
}

function transcriptEntry(
  overrides: Partial<DiscoveredTranscript> & { source: string; sessionId: string; transcriptPath: string },
): DiscoveredTranscript {
  return {
    cwd: root,
    project: basename(root),
    harness: "unattributed",
    mtimeMs: BASE_NOW_MS - 5_000,
    size: 128,
    ...overrides,
  };
}

class MockResponse extends EventEmitter {
  status = 0;
  body = "";
  writableEnded = false;
  writeHead(status: number) {
    this.status = status;
  }
  end(chunk = "") {
    this.body += chunk;
    this.writableEnded = true;
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const res = await execSystemFile("git", args, {
    cwd,
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Test Operator",
      GIT_AUTHOR_EMAIL: "operator@example.invalid",
      GIT_COMMITTER_NAME: "Test Operator",
      GIT_COMMITTER_EMAIL: "operator@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeoutMs: 5_000,
  });
  return res.stdout;
}

describe("createSessionBriefRead", () => {
  test("extracts redacted goal, latestIntent, bounded recentActions, touchedFiles, and zero raw stdout", async () => {
    const secret = "sk-live-super-secret-credential-987654";
    registerSecretValue(secret, "test:secret");

    // Place secret across the 280-char goal boundary to prove redaction runs before clipping.
    const longPrefix = "Implement deterministic session briefs ".repeat(7); // 273 chars
    const rawStdoutCanary = "RAW_STDOUT_CANARY_MUST_NEVER_APPEAR";
    const fileBodyCanary = "FILE_BODY_CANARY_MUST_NEVER_APPEAR";

    const path = writeJsonl([
      { type: "system", subtype: "init", session_id: "claude-1", cwd: root, timestamp: "2026-06-15T12:00:00Z" },
      {
        type: "user",
        timestamp: "2026-06-15T12:00:01Z",
        message: {
          role: "user",
          content: `<system-reminder>Internal reminder</system-reminder>${longPrefix}${secret} and verify checks`,
        },
      },
      {
        type: "assistant",
        timestamp: "2026-06-15T12:00:05Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: `Inspecting runtime router with token ${secret}.` },
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: join(root, "src/router.ts") } },
            { type: "tool_use", id: "t2", name: "Edit", input: { file_path: "src/router.ts", old_string: "a", new_string: fileBodyCanary } },
            { type: "tool_use", id: "t3", name: "Write", input: { file_path: "src/brief.ts", content: fileBodyCanary } },
            { type: "tool_use", id: "t4", name: "Read", input: { file_path: "../outside-secret.ts" } },
            { type: "tool_use", id: "t5", name: "Bash", input: { command: `TOKEN=${secret} bun test packages/runtime` } },
          ],
        },
      },
      {
        type: "user",
        timestamp: "2026-06-15T12:00:10Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: rawStdoutCanary },
            { type: "tool_result", tool_use_id: "t2", content: "ok" },
            { type: "tool_result", tool_use_id: "t3", content: "ok" },
            { type: "tool_result", tool_use_id: "t4", content: rawStdoutCanary },
            { type: "tool_result", tool_use_id: "t5", content: `Exit code 0\n${rawStdoutCanary}` },
          ],
        },
      },
      {
        type: "assistant",
        timestamp: "2026-06-15T12:00:20Z",
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "All runtime brief checks passed cleanly." }],
        },
      },
    ]);

    const cached = makeCache([
      transcriptEntry({ source: "claude", sessionId: "claude-1", transcriptPath: path, title: `Task ${secret}` }),
    ]);
    const read = createSessionBriefRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readCache: () => cached,
      readEndpoints: () => ({
        ep1: { id: "ep1", agentId: "builder-agent", nodeId: "node-1", harness: "claude", sessionId: "claude-1" } as AgentEndpoint,
      }),
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });

    const res = await read(new URL("http://local/v1/observed-sessions/brief?ref=builder-agent"));
    expect(res.status).toBe(200);
    const brief = res.body as ObservedSessionBrief;
    expect(brief.schema).toBe(OBSERVED_SESSION_BRIEF_SCHEMA);
    expect(brief.identity).toEqual({ nodeId: "node-1", harness: "claude", nativeSessionId: "claude-1" });
    expect(brief.links).toEqual([{ kind: "agent", id: "builder-agent" }]);
    expect(brief.title).toBe("Task [redacted]");
    expect(brief.goal?.length).toBeLessThanOrEqual(OBSERVED_SESSION_BRIEF_LIMITS.goalChars);
    expect(brief.goal).not.toContain("Internal reminder");
    expect(brief.latestIntent).toBe("All runtime brief checks passed cleanly.");
    expect(brief.activity).toEqual({
      state: "idle",
      lastActivityAt: Date.parse("2026-06-15T12:00:20Z"),
      ageSeconds: 10,
      activeTool: null,
    });
    expect(brief.touchedFiles.map((f) => [f.path, f.state, f.touches])).toEqual([
      ["src/router.ts", "modified", 2],
      ["src/brief.ts", "modified", 1],
    ]);
    expect(brief.recentActions).toHaveLength(5);
    expect(brief.recentActions.at(-1)).toEqual({
      kind: "command",
      tool: "Bash",
      target: "TOKEN=[redacted] bun test packages/runtime",
      status: "completed",
      at: Date.parse("2026-06-15T12:00:05Z"),
    });
    expect(brief.coverage).toMatchObject({
      headTailTruncated: false,
      gitAvailable: true,
      redacted: true,
      scannedAt: BASE_NOW_MS,
    });

    const serialized = JSON.stringify(brief);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(secret.slice(0, 12));
    expect(serialized).not.toContain(rawStdoutCanary);
    expect(serialized).not.toContain(fileBodyCanary);
    expect(serialized).not.toContain(path);
  });

  test("reads > 512 KB active transcripts via bounded 64 KB head + 256 KB newline-snapped tail without 413", async () => {
    const headRecords = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "huge-1", cwd: root, timestamp: "2026-06-15T11:00:00Z" }),
      JSON.stringify({
        type: "user",
        timestamp: "2026-06-15T11:00:01Z",
        message: { role: "user", content: "Original operator goal at the very top of a huge session." },
      }),
    ];
    // Pad the middle well past 512 KB so head and tail windows are disjoint.
    const fillerLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-15T11:30:00Z",
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(2_048) }] },
    });
    const fillerCount = Math.ceil((SESSION_BRIEF_FULL_READ_MAX_BYTES + 120_000) / (fillerLine.length + 1));
    const tailRecords = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-06-15T12:00:25Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Running final verification in tail window." },
            { type: "tool_use", id: "live-tool", name: "Bash", input: { command: "bun run check" } },
          ],
        },
      }),
    ];

    const path = join(root, `huge-${++seq}.jsonl`);
    writeFileSync(path, [...headRecords, ...Array.from({ length: fillerCount }, () => fillerLine), ...tailRecords].join("\n") + "\n");

    const cached = makeCache([transcriptEntry({ source: "claude", sessionId: "huge-1", transcriptPath: path })]);
    const read = createSessionBriefRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readCache: () => cached,
      readEndpoints: () => ({}),
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });

    const res = await read(new URL("http://local/v1/observed-sessions/brief?nodeId=node-1&harness=claude&nativeSessionId=huge-1"));
    expect(res.status).toBe(200);
    const brief = res.body as ObservedSessionBrief;
    expect(brief.coverage.headTailTruncated).toBe(true);
    expect(brief.coverage.transcriptBytes).toBe(SESSION_BRIEF_HEAD_READ_BYTES + SESSION_BRIEF_TAIL_READ_BYTES);
    expect(brief.goal).toBe("Original operator goal at the very top of a huge session.");
    expect(brief.latestIntent).toBe("Running final verification in tail window.");
    expect(brief.activity).toMatchObject({
      state: "working",
      activeTool: "Bash",
      ageSeconds: 5,
    });
    expect(brief.recentActions.at(-1)).toMatchObject({
      kind: "command",
      tool: "Bash",
      target: "bun run check",
      status: "running",
    });
  });

  test("refuses symlinked, missing, and mismatched-identity transcripts cleanly", async () => {
    const realPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "real-1", cwd: root, timestamp: "2026-06-15T12:00:00Z" },
    ]);
    const symlinkPath = join(root, `symlink-${++seq}.jsonl`);
    symlinkSync(realPath, symlinkPath);
    const missingPath = join(root, `missing-${++seq}.jsonl`);
    const mismatchPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "wrong-id", cwd: root, timestamp: "2026-06-15T12:00:00Z" },
    ]);

    const cached = makeCache([
      transcriptEntry({ source: "claude", sessionId: "sym-1", transcriptPath: symlinkPath }),
      transcriptEntry({ source: "claude", sessionId: "miss-1", transcriptPath: missingPath }),
      transcriptEntry({ source: "claude", sessionId: "expected-1", transcriptPath: mismatchPath }),
    ]);
    const read = createSessionBriefRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readCache: () => cached,
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });

    expect((await read(new URL("http://local/v1/observed-sessions/brief?ref=sym-1"))).status).toBe(503);
    expect((await read(new URL("http://local/v1/observed-sessions/brief?ref=miss-1"))).status).toBe(503);
    expect(await read(new URL("http://local/v1/observed-sessions/brief?ref=expected-1"))).toMatchObject({
      status: 409,
      body: { error: "session_brief_identity_mismatch" },
    });
  });

  test("reads a remembered session from its transcript when the harness scan is indeterminate, never when it failed", async () => {
    const path = writeJsonl([
      { type: "system", subtype: "init", session_id: "idle-1", cwd: root, timestamp: "2026-06-15T12:00:00Z" },
    ]);
    const entry = transcriptEntry({ source: "claude", sessionId: "idle-1", transcriptPath: path });
    const readWith = (availability: "unknown" | "unavailable") => createSessionBriefRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readCache: () => makeCache([entry], [{ harness: "claude", availability }]),
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });
    const exact = new URL("http://local/v1/observed-sessions/brief?nodeId=node-1&harness=claude&nativeSessionId=idle-1");

    const stale = await readWith("unknown")(exact);
    expect(stale.status).toBe(200);
    expect((stale.body as ObservedSessionBrief).coverage.sourceStale).toBe(true);
    expect((await readWith("unknown")(new URL("http://local/v1/observed-sessions/brief?ref=idle-1"))).status).toBe(200);

    expect(await readWith("unavailable")(exact)).toMatchObject({ status: 503, body: { error: "session_source_unavailable" } });
  });

  test("distinguishes waiting_for_approval, working (<30s open turn), idle (>=30s quiet), errored, and unknown", async () => {
    const secret = "ghp_secretApprovalToken1234567890";
    registerSecretValue(secret, "test:gh");

    const waitingPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "wait-1", cwd: root, timestamp: "2026-06-15T12:00:00Z" },
      { type: "user", timestamp: "2026-06-15T12:00:01Z", message: { role: "user", content: "Deploy preview" } },
      {
        type: "tool_use",
        tool_name: "AskUserQuestion",
        tool_use_id: "q1",
        input: { questions: [{ question: `Approve deploy using ${secret}?` }] },
        timestamp: "2026-06-15T12:00:20Z",
      },
    ]);

    const openRecentPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "open-recent", cwd: root, timestamp: "2026-06-15T12:00:10Z" },
      { type: "user", timestamp: "2026-06-15T12:00:20Z", message: { role: "user", content: "Analyze module" } },
    ]);

    const openStalePath = writeJsonl([
      { type: "system", subtype: "init", session_id: "open-stale", cwd: root, timestamp: "2026-06-15T11:58:00Z" },
      { type: "user", timestamp: "2026-06-15T11:59:00Z", message: { role: "user", content: "Old unfinished turn" } },
    ]);

    const erroredPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "err-1", cwd: root, timestamp: "2026-06-15T12:00:00Z" },
      { type: "user", timestamp: "2026-06-15T12:00:01Z", message: { role: "user", content: "Run build" } },
      {
        type: "tool_use",
        tool_name: "Bash",
        tool_use_id: "b1",
        input: { command: `AUTH=${secret} bun run build` },
        timestamp: "2026-06-15T12:00:15Z",
      },
      {
        type: "tool_result",
        tool_use_id: "b1",
        is_error: true,
        content: "Command exited with code 2.\nSECRET_STDOUT_SHOULD_NOT_LEAK",
        timestamp: "2026-06-15T12:00:16Z",
      },
    ]);

    const unknownPath = writeJsonl(["{corrupt-json"]);

    const cached = makeCache([
      transcriptEntry({ source: "claude", sessionId: "wait-1", transcriptPath: waitingPath }),
      transcriptEntry({ source: "claude", sessionId: "open-recent", transcriptPath: openRecentPath }),
      transcriptEntry({ source: "claude", sessionId: "open-stale", transcriptPath: openStalePath }),
      transcriptEntry({ source: "claude", sessionId: "err-1", transcriptPath: erroredPath }),
      transcriptEntry({ source: "claude", sessionId: "unk-1", transcriptPath: unknownPath }),
    ]);

    const read = createSessionBriefRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readCache: () => cached,
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });

    const waitBrief = (await read(new URL("http://local/v1/observed-sessions/brief?ref=wait-1"))).body as ObservedSessionBrief;
    expect(waitBrief.activity.state).toBe("waiting_for_approval");
    expect(waitBrief.activity.activeTool).toBe("AskUserQuestion");
    expect(waitBrief.blockers).toEqual(["Awaiting answer (AskUserQuestion): Approve deploy using [redacted]?"]);

    const recentBrief = (await read(new URL("http://local/v1/observed-sessions/brief?ref=open-recent"))).body as ObservedSessionBrief;
    expect(recentBrief.activity.state).toBe("working");

    const staleBrief = (await read(new URL("http://local/v1/observed-sessions/brief?ref=open-stale"))).body as ObservedSessionBrief;
    expect(staleBrief.activity.state).toBe("idle");

    const errBrief = (await read(new URL("http://local/v1/observed-sessions/brief?ref=err-1"))).body as ObservedSessionBrief;
    expect(errBrief.activity.state).toBe("errored");
    expect(errBrief.blockers).toEqual(["Failed Bash (exit 2): AUTH=[redacted] bun run build"]);
    expect(JSON.stringify(errBrief)).not.toContain("SECRET_STDOUT_SHOULD_NOT_LEAK");

    const unkBrief = (await read(new URL("http://local/v1/observed-sessions/brief?ref=unk-1"))).body as ObservedSessionBrief;
    expect(unkBrief.activity.state).toBe("unknown");
  });

  test("supports Codex apply_patch + AGENTS.md framing and strict selector / ref disambiguation", async () => {
    const codexPath = writeJsonl([
      { type: "session_meta", payload: { id: "shared-id", cwd: root }, timestamp: "2026-06-15T12:00:00Z" },
      {
        type: "response_item",
        timestamp: "2026-06-15T12:00:01Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions for repo\n<INSTRUCTIONS>rules</INSTRUCTIONS>" }],
        },
      },
      {
        type: "response_item",
        timestamp: "2026-06-15T12:00:02Z",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "## My request for Codex:\nWire radar endpoint cleanly" }],
        },
      },
      {
        type: "response_item",
        timestamp: "2026-06-15T12:00:05Z",
        payload: {
          type: "custom_tool_call",
          call_id: "patch-1",
          name: "apply_patch",
          input: "*** Begin Patch\n*** Update File: packages/runtime/router.ts\n@@\n-old\n+new\n*** End Patch",
        },
      },
      {
        type: "response_item",
        timestamp: "2026-06-15T12:00:06Z",
        payload: {
          type: "custom_tool_call_output",
          call_id: "patch-1",
          output: "Success. Updated the following files:\nM packages/runtime/router.ts",
        },
      },
      {
        type: "response_item",
        timestamp: "2026-06-15T12:00:08Z",
        payload: {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "Radar endpoint is wired.\n::git-commit{sha=\"123\"}" }],
        },
      },
    ]);

    const claudeDuplicateIdPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "shared-id", cwd: root, timestamp: "2026-06-15T12:00:00Z" },
    ]);

    const cached = makeCache([
      transcriptEntry({ source: "codex", sessionId: "shared-id", transcriptPath: codexPath }),
      transcriptEntry({ source: "claude", sessionId: "shared-id", transcriptPath: claudeDuplicateIdPath }),
    ]);
    const read = createSessionBriefRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readEndpoints: () => ({}),
      readCache: () => cached,
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });

    // Unqualified collision across harnesses -> 409 with candidates
    const collision = await read(new URL("http://local/v1/observed-sessions/brief?ref=shared-id"));
    expect(collision.status).toBe(409);
    expect((collision.body as { candidates: unknown[] }).candidates).toHaveLength(2);

    // Narrowed by harness -> 200
    const codexRes = await read(new URL("http://local/v1/observed-sessions/brief?ref=shared-id&harness=codex"));
    expect(codexRes.status).toBe(200);
    const brief = codexRes.body as ObservedSessionBrief;
    expect(brief.goal).toBe("Wire radar endpoint cleanly");
    expect(brief.latestIntent).toBe("Radar endpoint is wired.");
    expect(brief.touchedFiles).toMatchObject([{ path: "packages/runtime/router.ts", state: "modified", touches: 1 }]);

    // Not found when inventory is available -> 404; invalid/mixed queries -> 400
    expect(await read(new URL("http://local/v1/observed-sessions/brief?ref=session-unlinked"))).toMatchObject({ status: 404, body: { hint: expect.stringContaining("scout status <flightId>") } });
    expect((await read(new URL("http://local/v1/observed-sessions/brief?ref=shared-id&nativeSessionId=shared-id"))).status).toBe(400);
    expect((await read(new URL("http://local/v1/observed-sessions/brief?harness=codex"))).status).toBe(400);
    expect((await read(new URL("http://local/v1/observed-sessions/brief?ref=shared-id&extra=1"))).status).toBe(400);
  });
});

test("a tool path is shown relative to the session directory however it is written", () => {
  const cwd = "/work/repo";
  const shown = (path: string) => {
    const { target, touchedPaths } = classifyToolAction("Read", { file_path: path }, cwd);
    return [target, touchedPaths[0]?.path ?? null];
  };
  for (const [path, rel] of [
    ["/work/repo/src/a.ts", "src/a.ts"], ["/work/repo/..hidden/a.ts", "..hidden/a.ts"], ["/work/repo/.env", ".env"],
    ["/work/repo/src/../a.ts", "a.ts"], ["/work/repo/./a.ts", "a.ts"], ["/work/repo//src//a.ts", "src/a.ts"],
    ["/work/repo/src/", "src"], ["src/a.ts", "src/a.ts"], ["./src/a.ts", "src/a.ts"],
  ] as const) expect(shown(path)).toEqual([rel, rel]);
  for (const path of ["/work/repo/../other/a.ts", "/work/repository/a.ts", "/work/repo", "/work/repo/", "/work/repo/.."]) {
    expect(shown(path)).toEqual([path, null]);
  }
});

describe("readWorkspaceFootprint", () => {
  test("reads branch, headCommit, dirtyFiles (preserving leading-space unstaged porcelain), and ahead/behind counts", async () => {
    const bareRemote = join(root, "remote.git");
    const repoDir = join(root, "worktree-repo");
    const nonGitDir = join(root, "plain-folder");
    mkdirSync(bareRemote, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });

    await runGit(bareRemote, ["init", "--bare", "-b", "main"]);
    await runGit(repoDir, ["init", "-b", "main"]);
    writeFileSync(join(repoDir, "tracked.ts"), "export const v = 1;\n");
    await runGit(repoDir, ["add", "tracked.ts"]);
    await runGit(repoDir, ["commit", "-m", "Initial commit"]);
    await runGit(repoDir, ["remote", "add", "origin", bareRemote]);
    await runGit(repoDir, ["push", "-u", "origin", "main"]);

    // Create 1 local ahead commit on main, then modify tracked.ts unstaged (" M tracked.ts") + 21 untracked files.
    writeFileSync(join(repoDir, "ahead.ts"), "export const ahead = true;\n");
    await runGit(repoDir, ["add", "ahead.ts"]);
    await runGit(repoDir, ["commit", "-m", "Local commit"]);
    writeFileSync(join(repoDir, "tracked.ts"), "export const v = 2;\n");
    for (let index = 0; index < 21; index += 1) {
      writeFileSync(join(repoDir, `untracked-${String(index).padStart(2, "0")}.ts`), "// dirty\n");
    }

    const footprint = await readWorkspaceFootprint(repoDir);
    expect(footprint.available).toBe(true);
    expect(footprint.repoRoot).toBe(repoDir);
    expect(footprint.repoName).toBe("worktree-repo");
    expect(footprint.branch).toBe("main");
    expect(footprint.headCommit).toMatch(/^[0-9a-f]{7,}$/u);
    expect(footprint.dirtyFiles).toContain("tracked.ts");
    expect(footprint.dirtyFiles).toHaveLength(OBSERVED_SESSION_BRIEF_LIMITS.dirtyFiles);
    expect(footprint.changedCount).toBe(22);
    expect(footprint.ahead).toBe(1);
    expect(footprint.behind).toBe(0);

    expect(await readWorkspaceFootprint(nonGitDir)).toEqual({
      available: false,
      repoRoot: null,
      repoName: null,
      branch: null,
      headCommit: null,
      dirtyFiles: [],
      changedCount: 0,
      ahead: null,
      behind: null,
    });
    expect((await readWorkspaceFootprint(null)).available).toBe(false);
  });
});

describe("createSessionRadarRead and HTTP router mounts", () => {
  test("sorts active sessions first then recency, filters project & activeOnly, and enforces local HTTP policy", async () => {
    const repoAlpha = join(root, "alpha-service");
    const repoBeta = join(root, "beta-service");

    const idleNewerPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "idle-newer", cwd: repoAlpha, timestamp: "2026-06-15T12:00:28Z" },
      { type: "user", timestamp: "2026-06-15T12:00:28Z", message: { role: "user", content: "Shipped alpha docs" } },
      {
        type: "assistant",
        timestamp: "2026-06-15T12:00:29Z",
        message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Alpha docs completed." }] },
      },
    ]);

    const workingOlderPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "working-1", cwd: repoAlpha, timestamp: "2026-06-15T12:00:00Z" },
      { type: "user", timestamp: "2026-06-15T12:00:05Z", message: { role: "user", content: "Refactor router" } },
      {
        type: "tool_use",
        tool_name: "Bash",
        tool_use_id: "run-1",
        input: { command: "bun test" },
        timestamp: "2026-06-15T12:00:15Z",
      },
    ]);

    const waitingBetaPath = writeJsonl([
      { type: "session", id: "waiting-beta", cwd: repoBeta, timestamp: "2026-06-15T12:00:20Z" },
      {
        type: "message",
        timestamp: "2026-06-15T12:00:22Z",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "text", text: "Need confirmation on migration." },
            { type: "toolCall", id: "q-beta", name: "AskUserQuestion", arguments: { question: "Run migration?" } },
          ],
        },
      },
    ]);

    const cached = makeCache([
      transcriptEntry({ source: "claude", sessionId: "idle-newer", transcriptPath: idleNewerPath, cwd: repoAlpha, project: "alpha-service" }),
      transcriptEntry({ source: "claude", sessionId: "working-1", transcriptPath: workingOlderPath, cwd: repoAlpha, project: "alpha-service" }),
      transcriptEntry({ source: "pi", sessionId: "waiting-beta", transcriptPath: waitingBetaPath, cwd: repoBeta, project: "beta-service" }),
    ]);

    const workspaceStub = async (cwd: string | null): Promise<ObservedSessionWorkspaceFootprint> => ({
      available: Boolean(cwd),
      repoRoot: cwd,
      repoName: cwd ? basename(cwd) : null,
      branch: cwd === repoAlpha ? "feat/alpha" : "feat/beta",
      headCommit: "1112223",
      dirtyFiles: ["index.ts"],
      changedCount: cwd === repoAlpha ? 3 : 1,
      ahead: 0,
      behind: 0,
    });

    const radarRead = createSessionRadarRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readCache: () => cached,
      readWorkspaceFootprint: workspaceStub,
    });

    const allRes = await radarRead(new URL("http://local/v1/observed-sessions/radar"));
    expect(allRes.status).toBe(200);
    const radar = allRes.body as ObservedSessionRadar;
    expect(radar.schema).toBe(OBSERVED_SESSION_RADAR_SCHEMA);
    expect(radar.totalMatched).toBe(3);
    expect(radar.truncated).toBe(false);
    // Active rows (`waiting_for_approval` @ :22Z, `working` @ :15Z) sort ahead of `idle` (@ :29Z)!
    expect(radar.sessions.map((row) => [row.identity.nativeSessionId, row.activity.state, row.hasBlocker])).toEqual([
      ["waiting-beta", "waiting_for_approval", true],
      ["working-1", "working", false],
      ["idle-newer", "idle", false],
    ]);

    const alphaActive = (await radarRead(new URL("http://local/v1/observed-sessions/radar?project=alpha-service&activeOnly=1"))).body as ObservedSessionRadar;
    expect(alphaActive.sessions.map((row) => row.identity.nativeSessionId)).toEqual(["working-1"]);

    const limited = (await radarRead(new URL("http://local/v1/observed-sessions/radar?limit=1"))).body as ObservedSessionRadar;
    expect(limited.totalMatched).toBe(3);
    expect(limited.truncated).toBe(true);
    expect(limited.sessions).toHaveLength(1);

    for (const bad of ["?limit=0", "?limit=101", "?activeOnly=maybe", "?unknown=1"]) {
      expect((await radarRead(new URL(`http://local/v1/observed-sessions/radar${bad}`))).status).toBe(400);
    }

    // Verify HTTP router mounts and machine-local / guest / scoped policy
    const route = createBrokerHttpRouter({
      brokerService: {} as never,
      nodeId: "node-1",
      host: "local",
      port: 1,
      readObservedSessionCache: () => cached,
      readObservedSessionWorkspaceFootprint: workspaceStub,
      runtime: {
        peek: () => ({ endpoints: {} }),
        snapshot() {
          throw new Error("must not call full snapshot");
        },
      },
      webControl: new Proxy({}, {
        get() {
          throw new Error("must not touch webControl");
        },
      }),
    } as unknown as BrokerHttpRouterDeps);

    for (const pathname of ["/v1/observed-sessions/brief?ref=working-1", "/v1/observed-sessions/radar?limit=2"]) {
      for (const transportContext of [undefined, { transport: "remote" }, { transport: "local", guest: {} }, { transport: "local", scoped: {} }]) {
        const response = new MockResponse();
        await route({ method: "GET", url: pathname, headers: {}, transportContext } as never, response as never);
        expect(response.status).toBe(transportContext ? 403 : 200);
      }
      expect(meshRouteTierFor("GET", pathname.split("?")[0]!)).toBe("local");
    }

    // Mesh control-tier twins allow remote peers and refuse guests.
    for (const pathname of ["/v1/mesh/observed-sessions/brief?ref=working-1", "/v1/mesh/observed-sessions/radar?limit=2"]) {
      expect(meshRouteTierFor("GET", pathname.split("?")[0]!)).toBe("control");
      const remoteRes = new MockResponse();
      await route({ method: "GET", url: pathname, headers: {}, transportContext: { transport: "remote" } } as never, remoteRes as never);
      expect(remoteRes.status).toBe(200);

      const guestRes = new MockResponse();
      await route({ method: "GET", url: pathname, headers: {}, transportContext: { transport: "remote", guest: {} } } as never, guestRes as never);
      expect(guestRes.status).toBe(403);
    }
  });

  test("degrades abandoned unclosed tool calls older than 15m from working to idle", async () => {
    const dir = join(root, "stale-open-dir");
    mkdirSync(dir, { recursive: true });

    const stalePath = join(dir, "stale-open.jsonl");
    writeFileSync(
      stalePath,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-29T00:00:00.000Z",
          cwd: dir,
          message: { role: "user", content: "Run the long build." },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-29T00:00:05.000Z",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_abandoned", name: "Bash", input: { command: "bun test" } },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const cached = makeCache([
      transcriptEntry({
        source: "claude",
        sessionId: "stale-open-1",
        transcriptPath: stalePath,
        cwd: dir,
        mtimeMs: Date.parse("2026-11-29T00:00:05.000Z"),
      }),
    ]);

    const briefRead = createSessionBriefRead({
      nodeId: "node-1",
      now: () => Date.parse("2026-11-29T10:00:00.000Z"),
      readCache: () => cached,
      readWorkspaceFootprint: async () => ({
        available: false,
        repoRoot: null,
        repoName: null,
        branch: null,
        headCommit: null,
        dirtyFiles: [],
        changedCount: 0,
        ahead: null,
        behind: null,
      }),
    });

    const res = await briefRead(new URL("http://local/v1/observed-sessions/brief?ref=stale-open-1"));
    expect(res.status).toBe(200);
    const brief = res.body as ObservedSessionBrief;
    expect(brief.activity.state).toBe("idle");
    expect(brief.activity.activeTool).toBeNull();
  });

  test("default radar roll call uses runtime lifecycle inactivityHours (default 24h) while keeping live processes and honoring maxAgeSeconds/all", async () => {
    const dir = join(root, "radar-roll-call");
    mkdirSync(dir, { recursive: true });
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");

    const makeIdleTranscript = (name: string, iso: string) => {
      const file = join(dir, `${name}.jsonl`);
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "user", timestamp: iso, cwd: dir, message: { role: "user", content: `Task ${name}` } }),
          JSON.stringify({ type: "assistant", timestamp: iso, message: { role: "assistant", content: [{ type: "text", text: `Done ${name}` }] } }),
        ].join("\n") + "\n",
      );
      return transcriptEntry({
        source: "claude",
        sessionId: name,
        transcriptPath: file,
        cwd: dir,
        mtimeMs: Date.parse(iso),
      });
    };

    const cached = makeCache([
      makeIdleTranscript("recent-idle", "2026-11-29T06:00:00.000Z"),
      makeIdleTranscript("old-live-proc", "2026-11-28T06:00:00.000Z"),
      makeIdleTranscript("old-idle", "2026-11-28T06:00:00.000Z"),
    ]);
    cached.processes = [
      {
        nativeSessionId: "old-live-proc",
        pid: 4242,
        ppid: 1,
        command: "claude",
        etime: "30:00:00",
        cwd: dir,
        harness: "unattributed",
        parentChain: [],
        source: "claude",
      },
    ];

    const radarRead = createSessionRadarRead({
      nodeId: "node-1",
      now: () => nowMs,
      readCache: () => cached,
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });

    // Default 24h runtime lifecycle window keeps recent-idle (6h) + live process, drops 30h-old idle.
    const defaultRadar = (await radarRead(new URL("http://local/v1/observed-sessions/radar"))).body as ObservedSessionRadar;
    expect(defaultRadar.sessions.map((row) => row.identity.nativeSessionId)).toEqual(["recent-idle", "old-live-proc"]);

    // Explicit maxAgeSeconds=129600 (36h) and all=1 both include old-idle.
    const widened = (await radarRead(new URL("http://local/v1/observed-sessions/radar?maxAgeSeconds=129600"))).body as ObservedSessionRadar;
    expect(widened.sessions.map((row) => row.identity.nativeSessionId)).toEqual(["recent-idle", "old-idle", "old-live-proc"]);

    const allRadar = (await radarRead(new URL("http://local/v1/observed-sessions/radar?all=1"))).body as ObservedSessionRadar;
    expect(allRadar.totalMatched).toBe(3);

    // Combining all=1 with maxAgeSeconds is rejected.
    expect((await radarRead(new URL("http://local/v1/observed-sessions/radar?all=1&maxAgeSeconds=3600"))).status).toBe(400);
  });

  test("radar carries goal, exact approval blockers, bounded files, parent/subagent linkage, and partial sources", async () => {
    const dir = join(root, "radar-fleet-fields");
    mkdirSync(dir, { recursive: true });
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");

    const waitingFile = join(dir, "waiting.jsonl");
    writeFileSync(
      waitingFile,
      [
        JSON.stringify({ type: "session_meta", timestamp: "2026-11-29T11:58:00.000Z", payload: { id: "wait-1", cwd: dir } }),
        JSON.stringify({ type: "event_msg", timestamp: "2026-11-29T11:58:05.000Z", payload: { type: "user_message", message: "Deploy release tag" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-11-29T11:59:10.000Z",
          payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "git push origin v1.0.0" }) },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-11-29T11:59:11.000Z",
          payload: { type: "exec_approval_request", call_id: "c1", reason: "push release tag" },
        }),
      ].join("\n") + "\n",
    );

    const workingFile = join(dir, "working.jsonl");
    writeFileSync(
      workingFile,
      [
        JSON.stringify({ type: "user", timestamp: "2026-11-29T11:55:00.000Z", cwd: dir, session_id: "work-1", message: { role: "user", content: "Wire all-hosts radar" } }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-29T11:59:45.000Z",
          session_id: "work-1",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "e1", name: "Edit", input: { file_path: join(dir, "src/radar.ts") } },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-29T11:59:50.000Z",
          session_id: "work-1",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-29T11:59:55.000Z",
          session_id: "work-1",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "bun test" } }],
          },
        }),
      ].join("\n") + "\n",
    );

    const childFile = join(dir, "child.jsonl");
    writeFileSync(
      childFile,
      [
        JSON.stringify({ type: "user", timestamp: "2026-11-29T11:56:00.000Z", cwd: dir, message: { role: "user", content: "Audit protocol types" } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-11-29T11:57:00.000Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Protocol types look clean." }] } }),
      ].join("\n") + "\n",
    );

    const cached = makeCache([
      transcriptEntry({ source: "codex", sessionId: "wait-1", transcriptPath: waitingFile, cwd: dir, mtimeMs: Date.parse("2026-11-29T11:59:11.000Z") }),
      transcriptEntry({ source: "claude", sessionId: "work-1", transcriptPath: workingFile, cwd: dir, mtimeMs: Date.parse("2026-11-29T11:59:55.000Z") }),
      transcriptEntry({
        source: "claude",
        sessionId: "work-1:agent-sub1",
        parentSessionId: "work-1",
        subagentId: "agent-sub1",
        agentNickname: "type-auditor",
        transcriptPath: childFile,
        cwd: dir,
        mtimeMs: Date.parse("2026-11-29T11:57:00.000Z"),
      }),
    ]);
    cached.readStatus = {
      initialized: true,
      scope: "hot",
      sources: [
        { harness: "claude", availability: "available", processes: "available" },
        { harness: "codex", availability: "available", processes: "available" },
        { harness: "pi", availability: "unavailable", processes: "unavailable" },
      ],
    };

    const radarRead = createSessionRadarRead({
      nodeId: "node-1",
      now: () => nowMs,
      readCache: () => cached,
      readClaudeDelivery: async id => id === "work-1" ? { via: "claude-attach", state: "busy" } : undefined,
      readWorkspaceFootprint: async () => ({
        ...STUB_WORKSPACE,
        repoRoot: dir,
        repoName: "scout",
        branch: "radar-all-hosts",
        dirtyFiles: ["src/other.ts"],
        changedCount: 2,
      }),
    });

    const radar = (await radarRead(new URL("http://local/v1/observed-sessions/radar"))).body as ObservedSessionRadar;
    expect(radar.availability).toBe("partial");
    expect(radar.sources).toEqual([
      { harness: "claude", availability: "available", processes: "available" },
      { harness: "codex", availability: "available", processes: "available" },
      { harness: "pi", availability: "unavailable", processes: "unavailable" },
    ]);

    const waitRow = radar.sessions.find((s) => s.identity.nativeSessionId === "wait-1")!;
    expect(waitRow.activity.state).toBe("waiting_for_approval");
    expect(waitRow.blockers).toEqual(["Awaiting approval for exec_command: git push origin v1.0.0 — push release tag"]);
    expect(waitRow.goal).toBe("Deploy release tag");

    const workRow = radar.sessions.find((s) => s.identity.nativeSessionId === "work-1")!;
    expect(workRow.activity.state).toBe("working");
    expect(workRow.delivery).toEqual({ via: "claude-attach", state: "busy" });
    expect(workRow.goal).toBe("Wire all-hosts radar");
    expect(workRow.files).toEqual(["src/radar.ts", "src/other.ts"]);
    expect(workRow.parentSessionId).toBeUndefined();

    const childRow = radar.sessions.find((s) => s.identity.nativeSessionId === "work-1:agent-sub1")!;
    expect(childRow.activity.state).toBe("idle");
    expect(childRow.parentSessionId).toBe("work-1");
    expect(childRow.subagentId).toBe("agent-sub1");
    expect(childRow.agentNickname).toBe("type-auditor");
  });

  test("radar with limit=1 over 220 distinct cwds probes workspace only for the returned page and coalesces identical concurrent scans", async () => {
    const dir = join(root, "radar-220-probe");
    mkdirSync(dir, { recursive: true });
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");

    const transcripts: DiscoveredTranscript[] = [];
    for (let i = 0; i < 220; i += 1) {
      const cwd = join(dir, `repo-${String(i).padStart(3, "0")}`);
      const file = join(dir, `sess-${String(i).padStart(3, "0")}.jsonl`);
      const ts = new Date(nowMs - (220 - i) * 1000).toISOString();
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "user", timestamp: ts, cwd, session_id: `sess-${i}`, message: { role: "user", content: `Task ${i}` } }),
          JSON.stringify({
            type: "assistant",
            timestamp: ts,
            session_id: `sess-${i}`,
            message: { role: "assistant", content: [{ type: "tool_use", id: `t-${i}`, name: "Bash", input: { command: "bun test" } }] },
          }),
        ].join("\n") + "\n",
      );
      transcripts.push(
        transcriptEntry({
          source: "claude",
          sessionId: `sess-${i}`,
          transcriptPath: file,
          cwd,
          mtimeMs: Date.parse(ts),
        }),
      );
    }

    const cached = makeCache(transcripts);
    const probedCwds: string[] = [];
    const radarRead = createSessionRadarRead({
      nodeId: "node-1",
      now: () => nowMs,
      readCache: () => cached,
      readWorkspaceFootprint: async (cwd) => {
        probedCwds.push(cwd ?? "<null>");
        await new Promise((resolve) => setTimeout(resolve, 15));
        return {
          ...STUB_WORKSPACE,
          repoRoot: cwd,
          repoName: cwd ? cwd.split("/").at(-1) ?? null : null,
          branch: "main",
        };
      },
    });

    // 6 simultaneous identical requests coalesce onto 1 scan (zero 503s) and probe only 1 workspace for limit=1.
    const results = await Promise.all(
      Array.from({ length: 6 }, () => radarRead(new URL("http://local/v1/observed-sessions/radar?limit=1"))),
    );

    expect(results.every((res) => res.status === 200)).toBe(true);
    const radar = results[0]!.body as ObservedSessionRadar;
    expect(radar.sessions).toHaveLength(1);
    expect(radar.sessions[0]!.identity.nativeSessionId).toBe("sess-219");
    expect(radar.sessions[0]!.repoName).toBe("repo-219");
    expect(radar.totalMatched).toBe(200);
    expect(radar.truncated).toBe(true);
    expect(probedCwds).toHaveLength(1);
    expect(probedCwds[0]).toBe(join(dir, "repo-219"));
  });

  test("radar applies activeOnly and maxAge filters before probing workspaces even when project filter is set", async () => {
    const dir = join(root, "radar-filter-before-git");
    mkdirSync(dir, { recursive: true });
    const nowMs = Date.parse("2026-11-29T12:00:00.000Z");

    const transcripts: DiscoveredTranscript[] = [];
    for (let i = 0; i < 15; i += 1) {
      const cwd = join(dir, `idle-repo-${i}`);
      const file = join(dir, `idle-${i}.jsonl`);
      const ts = "2026-11-29T11:50:00.000Z";
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "user", timestamp: ts, cwd, session_id: `idle-${i}`, message: { role: "user", content: `Idle ${i}` } }),
          JSON.stringify({ type: "assistant", timestamp: ts, session_id: `idle-${i}`, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done" }] } }),
        ].join("\n") + "\n",
      );
      transcripts.push(transcriptEntry({ source: "claude", sessionId: `idle-${i}`, transcriptPath: file, cwd, mtimeMs: Date.parse(ts) }));
    }

    const activeCwd = join(dir, "active-target");
    const activeFile = join(dir, "active-0.jsonl");
    const activeTs = "2026-11-29T11:59:55.000Z";
    writeFileSync(
      activeFile,
      [
        JSON.stringify({ type: "user", timestamp: activeTs, cwd: activeCwd, session_id: "active-0", message: { role: "user", content: "Active work" } }),
        JSON.stringify({ type: "assistant", timestamp: activeTs, session_id: "active-0", message: { role: "assistant", content: [{ type: "tool_use", id: "t-a", name: "Bash", input: { command: "bun test" } }] } }),
      ].join("\n") + "\n",
    );
    transcripts.push(transcriptEntry({ source: "claude", sessionId: "active-0", transcriptPath: activeFile, cwd: activeCwd, mtimeMs: Date.parse(activeTs) }));

    const probedCwds: string[] = [];
    const radarRead = createSessionRadarRead({
      nodeId: "node-1",
      now: () => nowMs,
      readCache: () => makeCache(transcripts),
      readWorkspaceFootprint: async (cwd) => {
        probedCwds.push(cwd ?? "<null>");
        return { ...STUB_WORKSPACE, repoRoot: cwd, repoName: cwd?.split("/").at(-1) ?? null };
      },
    });

    const res = await radarRead(new URL("http://local/v1/observed-sessions/radar?activeOnly=1&project=active-target"));
    expect(res.status).toBe(200);
    const radar = res.body as ObservedSessionRadar;
    expect(radar.sessions.map((s) => s.identity.nativeSessionId)).toEqual(["active-0"]);
    expect(probedCwds).toEqual([activeCwd]);
  });

  test("radar reads an unchanged active transcript once, until time or its prompt changes what it means", async () => {
    const at = Date.parse("2026-11-29T12:00:00.000Z");
    const line = (text: string) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), session_id: "held-1",
      message: { role: "assistant", content: [{ type: "text", text }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }] } });
    const transcriptPath = writeJsonl([line("First words")]);
    const { atime, mtime } = statSync(transcriptPath);
    const entry = transcriptEntry({ source: "claude", sessionId: "held-1", transcriptPath, cwd: root, mtimeMs: at });
    let cached = makeCache([entry]);
    let nowMs = at + 5_000;
    const radarRead = createSessionRadarRead({
      nodeId: "node-1", now: () => nowMs, readCache: () => cached, readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });
    const read = async () => {
      const [row] = ((await radarRead(new URL("http://local/v1/observed-sessions/radar?all=1"))).body as ObservedSessionRadar).sessions;
      return { state: row!.activity.state, age: row!.activity.ageSeconds, headline: row!.headline };
    };
    expect(await read()).toEqual({ state: "working", age: 5, headline: "First words" });

    // Same size and time, other words: only a second file read could show them.
    writeFileSync(transcriptPath, `${line("Other words")}\n`);
    utimesSync(transcriptPath, atime, mtime);
    nowMs = at + 60_000;
    expect(await read()).toEqual({ state: "working", age: 60, headline: "First words" });

    // A prompt that only discovery sees changes the state without a file change.
    cached = makeCache([{ ...entry, status: "waiting", waitingFor: "permission" }]);
    expect((await read()).state).toBe("waiting_for_approval");
    cached = makeCache([entry]);
    expect((await read()).state).toBe("working");

    // The open tool call is abandoned at 15 minutes, with no write to say so.
    nowMs = at + 15 * 60_000 - 1;
    expect((await read()).state).toBe("working");
    nowMs = at + 15 * 60_000;
    expect((await read()).state).toBe("idle");
  });

  test("radar asks the attribution index once for all new sessions, and not at all for unchanged ones", async () => {
    const at = Date.parse("2026-11-29T12:00:00.000Z");
    const line = (id: string, text: string) => ({ type: "assistant", timestamp: new Date(at).toISOString(), session_id: id,
      message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } });
    const entries = Array.from({ length: 30 }, (_, i) => transcriptEntry({
      source: "claude", sessionId: `attr-${i}`, transcriptPath: writeJsonl([line(`attr-${i}`, `Topic ${i}`)]), cwd: root, mtimeMs: at,
    }));
    const store = new SessionAttributionStore(join(root, "attr-once.sqlite"));
    const calls = { read: 0, write: 0 };
    const counted = new Proxy(store, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (key === "get" || key === "getMany") calls.read += 1;
        if (key === "upsert") calls.write += 1;
        return value.apply(target, args);
      };
    } });
    const open = () => createSessionRadarRead({ nodeId: "node-1", now: () => at + 1_000, readCache: () => makeCache(entries),
      readWorkspaceFootprint: async () => STUB_WORKSPACE, readClaudeDelivery: async () => undefined, attributionStore: counted });
    const url = new URL("http://local/v1/observed-sessions/radar?query=topic&limit=100");

    const radarRead = open();
    const first = (await radarRead(url)).body as ObservedSessionRadar;
    expect(first.totalMatched).toBe(30);
    expect(calls).toEqual({ read: 1, write: 30 });
    expect((await radarRead(url)).body).toEqual(first);
    expect(calls).toEqual({ read: 1, write: 30 });

    // One transcript grows: its held record is continued without a read.
    writeFileSync(entries[0]!.transcriptPath, `${JSON.stringify(line("attr-0", "Topic 0"))}\n${JSON.stringify(line("attr-0", "Zebra crossing"))}\n`);
    const grown = (await radarRead(new URL("http://local/v1/observed-sessions/radar?query=zebra"))).body as ObservedSessionRadar;
    expect(grown.sessions.map((row) => row.identity.nativeSessionId)).toEqual(["attr-0"]);
    expect(calls).toEqual({ read: 1, write: 31 });

    // A new process starts from the index and writes nothing back.
    expect((await open()(url)).status).toBe(200);
    expect(calls).toEqual({ read: 2, write: 31 });
    store.close();
  });

  test("radar does not permanently cache a synchronous readCache failure", async () => {
    let calls = 0;
    const radarRead = createSessionRadarRead({
      nodeId: "node-1",
      now: () => Date.parse("2026-11-29T12:00:00.000Z"),
      readCache: () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("transient_cache_failure");
        }
        return makeCache([]);
      },
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });

    const first = await radarRead(new URL("http://local/v1/observed-sessions/radar"));
    expect(first.status).toBe(503);
    const second = await radarRead(new URL("http://local/v1/observed-sessions/radar"));
    expect(second.status).toBe(200);
    expect(calls).toBe(2);
  });

  test("reports a Codex turn that ended with an error as errored", async () => {
    const transcriptPath = writeJsonl([
      { type: "session_meta", payload: { id: "failed-id", cwd: root }, timestamp: "2026-06-15T12:00:00Z" },
      { type: "event_msg", payload: { type: "user_message", message: "Draft the overview" }, timestamp: "2026-06-15T12:00:01Z" },
      {
        type: "event_msg",
        payload: { type: "task_complete", last_agent_message: null, error: { message: "Model is not supported." } },
        timestamp: "2026-06-15T12:00:02Z",
      },
    ]);
    const read = createSessionBriefRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readEndpoints: () => ({}),
      readCache: () => makeCache([transcriptEntry({ source: "codex", sessionId: "failed-id", transcriptPath })]),
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    });
    const brief = (await read(new URL("http://local/v1/observed-sessions/brief?ref=failed-id"))).body as ObservedSessionBrief;
    expect(brief.activity.state).toBe("errored");
    expect(JSON.stringify(brief)).toContain("Model is not supported.");
  });

  test("extracts latest recorded model onto both session brief and radar rows", async () => {
    const transcriptPath = writeJsonl([
      { type: "session_meta", payload: { id: "codex-model-1", cwd: root }, timestamp: "2026-06-15T12:00:00Z" },
      { type: "turn_context", payload: { model: "gpt-6.1-sol", cwd: root }, timestamp: "2026-06-15T12:00:01Z" },
      { type: "event_msg", payload: { type: "user_message", message: "Compare startup times" }, timestamp: "2026-06-15T12:00:02Z" },
      { type: "turn_context", payload: { model: "gpt-6.3-astra", cwd: root }, timestamp: "2026-06-15T12:00:03Z" },
      { type: "event_msg", payload: { type: "agent_message", message: "Running Rune vs Electron trial." }, timestamp: "2026-06-15T12:00:04Z" },
    ]);
    const deps = {
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readEndpoints: () => ({}),
      readCache: () => makeCache([transcriptEntry({ source: "codex", sessionId: "codex-model-1", transcriptPath, mtimeMs: BASE_NOW_MS })]),
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
    };
    const brief = (await createSessionBriefRead(deps)(new URL("http://local/v1/observed-sessions/brief?ref=codex-model-1"))).body as ObservedSessionBrief;
    expect(brief.model).toBe("gpt-6.3-astra");

    const radar = (await createSessionRadarRead(deps)(new URL("http://local/v1/observed-sessions/radar"))).body as ObservedSessionRadar;
    const row = radar.sessions.find((s) => s.identity.nativeSessionId === "codex-model-1");
    expect(row?.model).toBe("gpt-6.3-astra");
  });

  test("radar supports query and model filters, cross-repo touched worktrees, and populates SessionAttributionStore", async () => {
    const { SessionAttributionStore, resolveLiveAttributionRoute } = await import("./attribution/index.js");
    const attrStore = new SessionAttributionStore(join(root, "radar-attr.sqlite"));
    try {
      const siblingWorktree = join(root, "dev", "openscout-app", "scout-platform-rune-launch");
      const astraPath = writeJsonl([
        { type: "session_meta", payload: { id: "astra-rune-1", cwd: join(root, "dev", "talkie-rune") }, timestamp: "2026-06-15T12:00:00Z" },
        { type: "turn_context", payload: { model: "gpt-6.3-astra", cwd: join(root, "dev", "talkie-rune") }, timestamp: "2026-06-15T12:00:01Z" },
        { type: "event_msg", payload: { type: "user_message", message: "Compare Rune vs Electron startup" }, timestamp: "2026-06-15T12:00:02Z" },
        {
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "p1",
            input: `*** Begin Patch\n*** Update File: ${siblingWorktree}/apps/electron/build/desktop-runtime.ts\n@@\n*** End Patch`,
          },
          timestamp: "2026-06-15T12:00:03Z",
        },
        { type: "event_msg", payload: { type: "agent_message", message: "Rune showed its window in 0.76s vs 2.22s for Electron." }, timestamp: "2026-06-15T12:00:04Z" },
      ]);
      const opusPath = writeJsonl([
        { type: "user", cwd: join(root, "dev", "blog"), session_id: "opus-blog-1", timestamp: "2026-06-15T12:00:00Z", message: { role: "user", content: "Edit blog header" } },
        { type: "assistant", session_id: "opus-blog-1", timestamp: "2026-06-15T12:00:05Z", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Updated blog header spacing." }] } },
      ]);
      const radarRead = createSessionRadarRead({
        nodeId: "node-1",
        now: () => BASE_NOW_MS,
        readEndpoints: () => ({}),
        readCache: () => makeCache([
          transcriptEntry({ source: "codex", sessionId: "astra-rune-1", transcriptPath: astraPath, cwd: join(root, "dev", "talkie-rune"), mtimeMs: BASE_NOW_MS }),
          transcriptEntry({ source: "claude", sessionId: "opus-blog-1", transcriptPath: opusPath, cwd: join(root, "dev", "blog"), mtimeMs: BASE_NOW_MS }),
        ]),
        readWorkspaceFootprint: async (cwd) => ({
          ...STUB_WORKSPACE,
          repoRoot: cwd,
          repoName: cwd?.endsWith("talkie-rune") ? "talkie-rune" : "blog",
          branch: cwd?.endsWith("talkie-rune") ? "experiment/rune" : "main",
        }),
        attributionStore: attrStore,
      });

      const byQuery = (await radarRead(new URL("http://local/v1/observed-sessions/radar?query=rune+electron+astra"))).body as ObservedSessionRadar;
      expect(byQuery.sessions.map((s) => s.identity.nativeSessionId)).toEqual(["astra-rune-1"]);

      const byModel = (await radarRead(new URL("http://local/v1/observed-sessions/radar?model=opus"))).body as ObservedSessionRadar;
      expect(byModel.sessions.map((s) => s.identity.nativeSessionId)).toEqual(["opus-blog-1"]);

      const byCrossRepo = (await radarRead(new URL("http://local/v1/observed-sessions/radar?project=scout-platform-rune-launch"))).body as ObservedSessionRadar;
      expect(byCrossRepo.sessions.map((s) => s.identity.nativeSessionId)).toEqual(["astra-rune-1"]);

      const routed = resolveLiveAttributionRoute("desktop-runtime astra", { now: BASE_NOW_MS }, attrStore);
      expect(routed?.result.outcome).toBe("resolved");
      expect(routed?.hits[0]?.record.nativeSessionId).toBe("astra-rune-1");
    } finally {
      attrStore.close();
    }
  });

  test("unwraps Antigravity string-wrapped tool args so radar and brief report unquoted file paths", async () => {
    const repoDir = join(root, "agy-repo");
    mkdirSync(repoDir, { recursive: true });
    const targetFile = join(repoDir, "src", "index.ts");
    const agyTranscript = writeJsonl([
      {
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        step_index: 1,
        timestamp: "2026-06-15T12:00:00.000Z",
        content: "<USER_REQUEST>\nFix Antigravity radar file paths\n</USER_REQUEST>",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        timestamp: "2026-06-15T12:00:10.000Z",
        content: "Editing index.ts",
        tool_calls: [
          {
            name: "edit_file",
            args: {
              Path: JSON.stringify(targetFile),
              Target: JSON.stringify("old"),
              Replacement: JSON.stringify("new"),
            },
          },
        ],
      },
      {
        type: "GENERIC",
        source: "MODEL",
        step_index: 3,
        status: "OK",
        timestamp: "2026-06-15T12:00:12.000Z",
        content: "Edited file",
      },
    ]);

    const cached = makeCache(
      [
        transcriptEntry({
          source: "antigravity",
          sessionId: "agy-conv-1",
          transcriptPath: agyTranscript,
          cwd: repoDir,
          mtimeMs: BASE_NOW_MS,
        }),
      ],
      [
        { harness: "claude", availability: "available" },
        { harness: "codex", availability: "available" },
        { harness: "pi", availability: "available" },
        { harness: "antigravity", availability: "available" },
      ],
    );

    const radarRead = createSessionRadarRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readCache: () => cached,
      readWorkspaceFootprint: async () => ({
        ...STUB_WORKSPACE,
        repoRoot: repoDir,
        repoName: "agy-repo",
        branch: "main",
        dirtyFiles: [],
        changedCount: 0,
      }),
    });

    const radar = (await radarRead(new URL("http://local/v1/observed-sessions/radar"))).body as ObservedSessionRadar;
    const row = radar.sessions.find((s) => s.identity.nativeSessionId === "agy-conv-1")!;
    expect(row.files).toEqual(["src/index.ts"]);
    expect(row.files.some((f) => f.includes('"'))).toBe(false);
  });

  test("surfaces live pending broker permissions in brief blockers and flips activity to waiting_for_approval", async () => {
    const transcriptPath = writeJsonl([
      { type: "system", subtype: "init", session_id: "claude-perm-live", cwd: root, timestamp: "2026-06-15T12:00:00Z" },
      { type: "user", timestamp: "2026-06-15T12:00:01Z", message: { role: "user", content: "Inspect repository status" } },
      { type: "assistant", timestamp: "2026-06-15T12:00:05Z", message: { role: "assistant", content: "Running command now." } },
    ]);
    const cached = makeCache([
      transcriptEntry({
        source: "claude",
        sessionId: "claude-perm-live",
        transcriptPath,
        cwd: root,
        mtimeMs: BASE_NOW_MS,
      }),
    ]);

    const briefRead = createSessionBriefRead({
      nodeId: "node-1",
      now: () => BASE_NOW_MS,
      readCache: () => cached,
      readWorkspaceFootprint: async () => STUB_WORKSPACE,
      pendingPermissionsForSession: (sessionId) => sessionId === "claude-perm-live"
        ? [{
          id: "permission-77",
          title: "Approve Command",
          detail: "gh repo view example/repo",
          actionKind: "command",
          createdAt: BASE_NOW_MS - 1_000,
        }]
        : [],
    });

    const res = await briefRead(new URL("http://local/v1/observed-sessions/brief?ref=claude-perm-live"));
    expect(res.status).toBe(200);
    const brief = res.body as ObservedSessionBrief;
    expect(brief.activity.state).toBe("waiting_for_approval");
    expect(brief.blockers).toContain("Waiting on permission (permission-77): gh repo view example/repo");
  });
});
