import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveOtlpLimits } from "./otlp/config.js";
import { sanitizeOtlpRequest } from "./otlp/sanitize.js";
import { OtlpObservationStore } from "./otlp/store.js";
import {
  AcpRegistrySessionProvider,
  OrcaSessionProvider,
  OtlpPassiveSessionProvider,
  TELEMETRY_PIPE_PRIORITY,
  aggregateUpstreamSessions,
  createDefaultUpstreamProviders,
  readGitWorktreeBranch,
  type UpstreamSessionProvider,
  type TelemetrySessionRecord,
} from "./upstream-session-providers.js";

const tempDirs = new Set<string>();
const openStores = new Set<OtlpObservationStore>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

afterEach(() => {
  for (const store of openStores) {
    store.close();
  }
  openStores.clear();
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.clear();
});

describe("OrcaSessionProvider", () => {
  test("normalizes Orca worktree agents with git worktree branch, attribution, and handoff", async () => {
    const root = makeTempDir("openscout-orca-wt-");
    const mainGitDir = join(root, "main.git", "worktrees", "feat-telemetry");
    const worktreeDir = join(root, "scout-0-11");
    mkdirSync(mainGitDir, { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    writeFileSync(join(mainGitDir, "HEAD"), "ref: refs/heads/feat/scout-0-11-telemetry\n");
    writeFileSync(join(worktreeDir, ".git"), `gitdir: ${mainGitDir}\n`);

    expect(await readGitWorktreeBranch(worktreeDir)).toBe("feat/scout-0-11-telemetry");

    let clock = 1_700_000_000_000;
    const provider = new OrcaSessionProvider({
      host: "mac-studio",
      now: () => clock,
      readAgents: async () => [
        {
          paneKey: "pane-42",
          agentType: "claude-code",
          state: "blocked",
          worktreeId: "wt-telemetry",
          worktreePath: worktreeDir,
          lastAssistantMessage: "Waiting for permission to run bun test\nSecond line ignored",
        },
        {
          paneKey: "pane-99",
          agentType: "codex",
          state: "working",
          worktreeId: "repo/fix-auth",
          worktreePath: null,
          lastAssistantMessage: null,
        },
      ],
    });

    const sessions = await provider.listSessions();
    expect(sessions).toHaveLength(2);

    const first = sessions[0]!;
    expect(first).toMatchObject({
      id: "orca:pane-42",
      agentId: "orca:wt-telemetry:pane-42",
      harness: "claude",
      host: "mac-studio",
      title: "Waiting for permission to run bun test",
      repo: "scout-0-11",
      cwd: worktreeDir,
      branch: "feat/scout-0-11-telemetry",
      pipe: "PTY",
      origin: "observed",
      provider: "Orca",
      attribution: "Powered by Orca + PTY",
      canSteer: false,
      status: "blocked",
      pendingApprovals: 1,
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });
    expect(first.handoff).toEqual({
      label: "Open in Orca",
      uri: `orca://worktree/wt-telemetry?pane=pane-42&path=${encodeURIComponent(worktreeDir)}`,
      app: "orca",
    });

    const second = sessions[1]!;
    expect(second.harness).toBe("codex");
    expect(second.branch).toBe("fix-auth");
    expect(second.status).toBe("working");
    expect(second.pendingApprovals).toBe(0);

    // Subsequent poll preserves startedAt while advancing updatedAt.
    clock += 5_000;
    const secondPoll = await provider.listSessions();
    expect(secondPoll[0]!.startedAt).toBe(1_700_000_000_000);
    expect(secondPoll[0]!.updatedAt).toBe(1_700_000_005_000);
  });

  test("passes through live PTY scrollback via line-tail with incremental reads and unfinished-line safety", async () => {
    const root = makeTempDir("openscout-orca-pty-");
    const scrollbackPath = join(root, "pane-1.pty.log");
    writeFileSync(scrollbackPath, "line 1\nline 2\npartial");

    const provider = new OrcaSessionProvider({
      readAgents: async () => [
        {
          paneKey: "pane-1",
          agentType: "claude",
          state: "working",
          worktreeId: "wt-1",
          worktreePath: root,
          lastAssistantMessage: null,
        },
      ],
      resolveScrollbackPath: (agent) => (agent.paneKey === "pane-1" ? scrollbackPath : null),
    });

    await provider.listSessions();

    // Explicit offset read handles unfinished trailing line without losing it.
    const fromZero = await provider.readTail("orca:pane-1", { offset: 0 });
    expect(fromZero).not.toBeNull();
    expect(fromZero!.pipe).toBe("PTY");
    expect(fromZero!.lines).toEqual(["line 1", "line 2"]);
    expect(fromZero!.unfinished).toBe(true);

    // Complete the partial line and append a 4th line.
    appendFileSync(scrollbackPath, " line 3\nline 4\n");

    const resumed = await provider.readTail("orca:pane-1", { offset: fromZero!.nextOffset });
    expect(resumed!.lines).toEqual(["partial line 3", "line 4"]);
    expect(resumed!.unfinished).toBe(false);

    // Stateful cached tail without explicit offset streams newly appended lines cleanly.
    const statefulFirst = await provider.readTail("pane-1", { limit: 2 });
    expect(statefulFirst!.lines).toEqual(["partial line 3", "line 4"]);
    appendFileSync(scrollbackPath, "line 5\n");
    const statefulSecond = await provider.readTail("pane-1");
    expect(statefulSecond!.lines).toEqual(["line 5"]);

    expect(await provider.readTail("orca:nonexistent")).toBeNull();
  });

  test("returns an empty array when Orca CLI is unavailable", async () => {
    const provider = new OrcaSessionProvider({
      readAgents: async () => {
        throw new Error("Orca isn't installed");
      },
    });
    expect(await provider.listSessions()).toEqual([]);
  });

  test("caches listSessions() within cacheTtlMs and refreshes after expiry (and bypasses when cacheTtlMs is 0)", async () => {
    let clock = 1_700_000_000_000;
    let pollCount = 0;
    const provider = new OrcaSessionProvider({
      now: () => clock,
      readAgents: async () => {
        pollCount += 1;
        return [
          {
            paneKey: "pane-cached",
            agentType: "claude-code",
            state: pollCount === 1 ? "working" : "waiting",
            worktreeId: "repo/main",
            worktreePath: null,
            lastAssistantMessage: `poll-${pollCount}`,
          },
        ];
      },
    });

    const first = await provider.listSessions();
    expect(pollCount).toBe(1);
    expect(first[0]!.title).toBe("poll-1");

    // Within default 5_000ms TTL, should hit cache without calling readAgents again.
    clock += 4_999;
    const cached = await provider.listSessions();
    expect(pollCount).toBe(1);
    expect(cached[0]!.title).toBe("poll-1");

    // Once TTL elapses, should re-poll Orca.
    clock += 1;
    const refreshed = await provider.listSessions();
    expect(pollCount).toBe(2);
    expect(refreshed[0]!.title).toBe("poll-2");
    expect(refreshed[0]!.status).toBe("waiting");

    // cacheTtlMs: 0 disables caching completely.
    let uncachedCalls = 0;
    const uncached = new OrcaSessionProvider({
      now: () => clock,
      cacheTtlMs: 0,
      readAgents: async () => {
        uncachedCalls += 1;
        return [];
      },
    });
    await uncached.listSessions();
    await uncached.listSessions();
    expect(uncachedCalls).toBe(2);
  });

  test("coalesces concurrent cache-miss listSessions() calls and preserves last good snapshot on transient failure", async () => {
    const root = makeTempDir("openscout-orca-concurrency-");
    const scrollbackPath = join(root, "pane-1.pty.log");
    writeFileSync(scrollbackPath, "hello\n");

    let clock = 1_700_000_000_000;
    let pollCount = 0;
    let shouldFail = false;
    let releaseFirstPoll: (() => void) | null = null;

    const provider = new OrcaSessionProvider({
      now: () => clock,
      resolveScrollbackPath: (agent) => (agent.paneKey === "pane-1" ? scrollbackPath : null),
      readAgents: async () => {
        pollCount += 1;
        if (pollCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstPoll = resolve;
          });
        }
        if (shouldFail) {
          throw new Error("transient orca timeout");
        }
        return [
          {
            paneKey: "pane-1",
            agentType: "claude-code",
            state: "working",
            worktreeId: "repo/main",
            worktreePath: root,
            lastAssistantMessage: `poll-${pollCount}`,
          },
        ];
      },
    });

    // Three concurrent cache-miss calls must coalesce into one readAgents call.
    const p1 = provider.listSessions();
    const p2 = provider.listSessions();
    const p3 = provider.listSessions();
    releaseFirstPoll!();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(pollCount).toBe(1);
    expect(r1[0]!.title).toBe("poll-1");
    expect(r2[0]!.title).toBe("poll-1");
    expect(r3[0]!.title).toBe("poll-1");

    // Advance past TTL and fail transiently: last good snapshot and readTail map stay intact.
    clock += 5_000;
    shouldFail = true;
    const staleFallback = await provider.listSessions();
    expect(pollCount).toBe(2);
    expect(staleFallback).toHaveLength(1);
    expect(staleFallback[0]!.title).toBe("poll-1");
    const tailDuringOutage = await provider.readTail("orca:pane-1", { offset: 0 });
    expect(tailDuringOutage?.lines).toEqual(["hello"]);

    // Next call retries immediately (didn't cache empty array for 5s) and picks up recovery.
    shouldFail = false;
    const recovered = await provider.listSessions();
    expect(pollCount).toBe(3);
    expect(recovered[0]!.title).toBe("poll-3");
  });
});

describe("AcpRegistrySessionProvider", () => {
  test("reads structured ACP seats for T3 Code, kimi-acp, grok-acp, and opencode-acp without .jsonl files", async () => {
    const provider = new AcpRegistrySessionProvider({
      host: "dev-box",
      now: () => 1_700_000_100_000,
      resolveBranch: () => "main",
      probeNativeSession: async (poolKey) => {
        if (poolKey === "kimi-acp\u0000seat-kimi") {
          return {
            observe: () => ({ state: "active", sessionId: "native-kimi-1", steer: true }),
          };
        }
        return undefined;
      },
      initialSeats: [
        {
          id: "t3-seat-1",
          adapterType: "t3-code",
          harness: "claude",
          cwd: "/workspace/openscout",
          title: "Refactor OTLP store",
          toolCalls: 6,
          tokensTotal: 14_500,
          costUsd: 0.04,
          status: "working",
          recentEvents: ["turn:start", "tool:edit_file", "turn:active"],
        },
        {
          id: "seat-kimi",
          poolKey: "kimi-acp\u0000seat-kimi",
          adapterType: "kimi-acp",
          cwd: "/workspace/infra",
        },
      ],
      listSeats: async () => [
        {
          id: "seat-grok",
          adapterType: "grok-acp",
          cwd: "/workspace/docs",
          status: "idle",
        },
        {
          id: "seat-opencode",
          adapterType: "opencode-acp",
          cwd: "/workspace/web",
          status: "waiting",
          pendingApprovals: 2,
        },
      ],
    });

    const sessions = await provider.listSessions();
    expect(sessions).toHaveLength(4);

    const t3 = sessions.find((s) => s.id === "t3-seat-1")!;
    expect(t3).toMatchObject({
      pipe: "ACP",
      origin: "scout-burst",
      provider: "T3 Code / ACP",
      attribution: "Powered by T3 Code / ACP",
      canSteer: true,
      harness: "claude",
      repo: "openscout",
      branch: "main",
      status: "working",
      toolCalls: 6,
      tokensTotal: 14_500,
      costUsd: 0.04,
      handoff: {
        label: "Open in T3 Code",
        uri: "t3code://session/t3-seat-1",
        app: "t3-code",
      },
    });

    const kimi = sessions.find((s) => s.id === "seat-kimi")!;
    expect(kimi.harness).toBe("kimi");
    expect(kimi.status).toBe("working"); // probed from nativeAttention.observe().state === "active"
    expect(kimi.attribution).toBe("Powered by T3 Code / ACP");

    const grok = sessions.find((s) => s.id === "seat-grok")!;
    expect(grok.harness).toBe("grok");
    expect(grok.status).toBe("idle");

    const opencode = sessions.find((s) => s.id === "seat-opencode")!;
    expect(opencode.harness).toBe("opencode");
    expect(opencode.pendingApprovals).toBe(2);

    // Structured in-memory ACP event tailing
    const tail1 = provider.readTail("t3-seat-1", { limit: 2 });
    expect(tail1).toEqual({
      sessionId: "t3-seat-1",
      pipe: "ACP",
      lines: ["tool:edit_file", "turn:active"],
      nextOffset: 3,
      unfinished: false,
    });

    provider.appendEvent("t3-seat-1", "turn:end");
    const tail2 = provider.readTail("t3-seat-1", { offset: tail1!.nextOffset });
    expect(tail2!.lines).toEqual(["turn:end"]);
    expect(tail2!.nextOffset).toBe(4);
  });
});

describe("OtlpPassiveSessionProvider", () => {
  test("reads real OtlpObservationStore rows for Codex, Claude Code, and Gemini CLI with handoffs and metrics", async () => {
    let now = 1_700_000_500_000;
    const store = new OtlpObservationStore(":memory:", resolveOtlpLimits(), () => now);
    openStores.add(store);

    // 1. Codex CLI trace + tool call + error + tokens
    const codexTraces = sanitizeOtlpRequest(
      "traces",
      {
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "codex-cli" } },
                { key: "session.id", value: { stringValue: "codex-sess-1" } },
              ],
            },
            scopeSpans: [
              {
                scope: { name: "openai.codex" },
                spans: [
                  {
                    traceId: "a".repeat(32),
                    spanId: "1".repeat(16),
                    status: { code: 1 },
                    attributes: [
                      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                      { key: "gen_ai.tool.name", value: { stringValue: "shell" } },
                      { key: "gen_ai.tool.call.id", value: { stringValue: "call-1" } },
                      { key: "gen_ai.usage.input_tokens", value: { intValue: 1200 } },
                      { key: "gen_ai.usage.output_tokens", value: { intValue: 300 } },
                    ],
                  },
                  {
                    traceId: "a".repeat(32),
                    spanId: "2".repeat(16),
                    status: { code: 2 },
                    attributes: [
                      { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                      { key: "gen_ai.tool.name", value: { stringValue: "patch" } },
                      { key: "gen_ai.tool.call.id", value: { stringValue: "call-2" } },
                      { key: "error.type", value: { stringValue: "tool_failed" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      now - 10_000,
      resolveOtlpLimits(),
    );

    // 2. Claude Code metric (cost + tokens), active recently
    const claudeMetrics = sanitizeOtlpRequest(
      "metrics",
      {
        resourceMetrics: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "claude-code" } },
                { key: "gen_ai.conversation.id", value: { stringValue: "claude-sess-7" } },
              ],
            },
            scopeMetrics: [
              {
                scope: { name: "anthropic.claude_code" },
                metrics: [
                  {
                    name: "claude_code.cost.usage",
                    sum: {
                      dataPoints: [{ asDouble: 0.125 }],
                    },
                  },
                  {
                    name: "claude_code.token.usage",
                    sum: {
                      dataPoints: [{ asInt: "8500" }],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
      now - 5_000,
      resolveOtlpLimits(),
    );

    // 3. Gemini CLI log (idle — older than activeWindowMs)
    const geminiLogs = sanitizeOtlpRequest(
      "logs",
      {
        resourceLogs: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "gemini-cli" } },
                { key: "conversation.id", value: { stringValue: "gem-sess-3" } },
              ],
            },
            scopeLogs: [
              {
                scope: { name: "google.gemini" },
                logRecords: [
                  {
                    eventName: "gen_ai.turn.complete",
                    attributes: [
                      { key: "gen_ai.request.model", value: { stringValue: "gemini-2.5-pro" } },
                      { key: "input_tokens", value: { intValue: 400 } },
                      { key: "output_tokens", value: { intValue: 100 } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      now - 300_000,
      resolveOtlpLimits(),
    );

    store.append([
      ...codexTraces.observations,
      ...claudeMetrics.observations,
      ...geminiLogs.observations,
    ]);

    const provider = new OtlpPassiveSessionProvider({
      store,
      host: "mac-studio",
      now: () => now,
      activeWindowMs: 60_000,
      resolveContext: (id) =>
        id === "claude-sess-7"
          ? { cwd: "/workspace/openscout", branch: "feat/telemetry" }
          : id === "gem-sess-3"
            ? { cwd: "/workspace/gemini-app" }
            : null,
    });

    const sessions = await provider.listSessions();
    expect(sessions).toHaveLength(3);

    const codex = sessions.find((s) => s.id === "otlp:codex-sess-1")!;
    expect(codex).toMatchObject({
      harness: "codex",
      pipe: "OTLP",
      origin: "observed",
      provider: "OpenTelemetry",
      attribution: "Powered by OpenTelemetry",
      canSteer: false,
      status: "error",
      toolCalls: 2,
      toolErrors: 1,
      tokensTotal: 1500,
      handoff: {
        label: "Open in Codex",
        uri: "codex://sessions/codex-sess-1",
        app: "codex",
      },
    });

    const claude = sessions.find((s) => s.id === "otlp:claude-sess-7")!;
    expect(claude).toMatchObject({
      harness: "claude",
      pipe: "OTLP",
      origin: "observed",
      provider: "OpenTelemetry",
      attribution: "Powered by OpenTelemetry",
      canSteer: false,
      status: "working",
      cwd: "/workspace/openscout",
      repo: "openscout",
      branch: "feat/telemetry",
      tokensTotal: 8500,
      costUsd: 0.125,
      handoff: {
        label: "Open in Claude",
        uri: "claude://sessions/claude-sess-7",
        app: "claude",
      },
    });

    const gemini = sessions.find((s) => s.id === "otlp:gem-sess-3")!;
    expect(gemini).toMatchObject({
      harness: "gemini",
      pipe: "OTLP",
      canSteer: false,
      status: "idle",
      tokensTotal: 500,
      handoff: {
        label: "Open in Gemini CLI",
        uri: "file:///workspace/gemini-app",
        app: "gemini",
      },
    });
  });
});

describe("createDefaultUpstreamProviders & aggregateUpstreamSessions", () => {
  test("creates all three default providers in ACP, PTY, OTLP order", () => {
    const providers = createDefaultUpstreamProviders({ host: "test-host" });
    expect(providers.map((p) => p.pipe)).toEqual(["ACP", "PTY", "OTLP"]);
    expect(TELEMETRY_PIPE_PRIORITY).toEqual({ ACP: 3, PTY: 2, OTLP: 1 });
  });

  test("deduplicates cross-pipe sessions preferring ACP > PTY > OTLP and backfills OTLP telemetry", async () => {
    const baseTime = 1_700_001_000_000;

    const acpRecord: TelemetrySessionRecord = {
      id: "acp:repo-a",
      agentId: "acp:repo-a",
      agentName: "T3 Code · repo-a",
      harness: "claude",
      host: "h1",
      title: "ACP session in repo-a",
      repo: "repo-a",
      cwd: "/dev/repo-a",
      branch: "main",
      pipe: "ACP",
      origin: "scout-burst",
      provider: "T3 Code / ACP",
      attribution: "Powered by T3 Code / ACP",
      canSteer: true,
      status: "working",
      pendingApprovals: 0,
      toolCalls: 0,
      toolErrors: 0,
      tokensTotal: 0,
      costUsd: 0,
      startedAt: baseTime,
      updatedAt: baseTime + 1_000,
    };

    const ptyRepoA: TelemetrySessionRecord = {
      ...acpRecord,
      id: "orca:pane-a",
      agentId: "orca:wt-a:pane-a",
      agentName: "claude · repo-a",
      title: "PTY session in repo-a",
      pipe: "PTY",
      origin: "observed",
      provider: "Orca",
      attribution: "Powered by Orca + PTY",
      handoff: { label: "Open in Orca", uri: "orca://worktree/wt-a?pane=pane-a", app: "orca" },
    };

    const ptyRepoB: TelemetrySessionRecord = {
      ...ptyRepoA,
      id: "orca:pane-b",
      agentId: "orca:wt-b:pane-b",
      agentName: "claude · repo-b",
      title: "PTY session in repo-b",
      repo: "repo-b",
      cwd: "/dev/repo-b",
      updatedAt: baseTime + 2_000,
    };

    const ptyRepoBSecondPane: TelemetrySessionRecord = {
      ...ptyRepoB,
      id: "orca:pane-b2",
      agentId: "orca:wt-b:pane-b2",
      title: "Second PTY pane in repo-b",
      updatedAt: baseTime + 2_500,
    };

    const otlpRepoA: TelemetrySessionRecord = {
      ...acpRecord,
      id: "otlp:sess-a",
      agentId: "otlp:claude:sess-a",
      pipe: "OTLP",
      origin: "observed",
      provider: "OpenTelemetry",
      attribution: "Powered by OpenTelemetry",
      canSteer: false,
      toolCalls: 4,
      toolErrors: 1,
      tokensTotal: 22_000,
      costUsd: 0.09,
      handoff: { label: "Open in Claude", uri: "claude://sessions/sess-a", app: "claude" },
    };

    const otlpRepoB: TelemetrySessionRecord = {
      ...otlpRepoA,
      id: "otlp:sess-b",
      agentId: "otlp:claude:sess-b",
      repo: "repo-b",
      cwd: "/dev/repo-b/", // trailing slash should normalize to match /dev/repo-b
      tokensTotal: 9_000,
      costUsd: 0.03,
    };

    const otlpCodexRepoB: TelemetrySessionRecord = {
      ...otlpRepoB,
      id: "otlp:codex-b",
      agentId: "otlp:codex:codex-b",
      harness: "codex",
      title: "Codex CLI in repo-b",
      handoff: { label: "Open in Codex", uri: "codex://sessions/codex-b", app: "codex" },
    };

    const makeProvider = (
      id: string,
      pipe: TelemetrySessionRecord["pipe"],
      sessions: TelemetrySessionRecord[],
    ): UpstreamSessionProvider => ({
      id,
      pipe,
      provider: id,
      attribution: `Powered by ${id}`,
      listSessions: () => sessions,
    });

    const failingProvider: UpstreamSessionProvider = {
      id: "broken",
      pipe: "OTLP",
      provider: "Broken",
      attribution: "Broken",
      listSessions: async () => {
        throw new Error("boom");
      },
    };

    const errors: string[] = [];
    // Deliberately pass OTLP before PTY before ACP to prove priority is independent of provider order.
    const aggregated = await aggregateUpstreamSessions(
      [
        failingProvider,
        makeProvider("otlp", "OTLP", [otlpRepoA, otlpRepoB, otlpCodexRepoB]),
        makeProvider("orca", "PTY", [ptyRepoA, ptyRepoB, ptyRepoBSecondPane]),
        makeProvider("acp", "ACP", [acpRecord]),
      ],
      {
        onProviderError: (provider) => errors.push(provider.id),
      },
    );

    expect(errors).toEqual(["broken"]);

    // repo-a: ACP beats PTY and OTLP, and inherits OTLP telemetry counters.
    const repoAResults = aggregated.filter((s) => s.cwd === "/dev/repo-a");
    expect(repoAResults).toHaveLength(1);
    expect(repoAResults[0]!.pipe).toBe("ACP");
    expect(repoAResults[0]!.provider).toBe("T3 Code / ACP");
    expect(repoAResults[0]!.canSteer).toBe(true);
    expect(repoAResults[0]!.tokensTotal).toBe(22_000);
    expect(repoAResults[0]!.costUsd).toBe(0.09);
    expect(repoAResults[0]!.toolCalls).toBe(4);

    // repo-b: PTY beats OTLP for claude, both distinct PTY panes survive, and codex OTLP survives separately.
    const repoBResults = aggregated.filter((s) => s.cwd === "/dev/repo-b" || s.cwd === "/dev/repo-b/");
    expect(repoBResults).toHaveLength(3);
    expect(repoBResults.filter((s) => s.pipe === "PTY" && s.harness === "claude")).toHaveLength(2);
    const enrichedPty = repoBResults.find((s) => s.id === "orca:pane-b2")!;
    expect(enrichedPty.tokensTotal).toBe(9_000);
    expect(enrichedPty.costUsd).toBe(0.03);
    expect(repoBResults.some((s) => s.id === "otlp:codex-b" && s.pipe === "OTLP")).toBe(true);
  });
});
