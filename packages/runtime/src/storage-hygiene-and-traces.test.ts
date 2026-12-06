import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import type { AgentEndpoint, ControlEvent } from "@openscout/protocol";

import { compactEndpointForEvent, createInMemoryControlRuntime } from "./broker.js";
import { rotateLogFileIfNeeded } from "./log-rotation.js";
import {
  applyMacosChurnExclusion,
  inspectMacosPathHygiene,
  isPathSparedBySpotlight,
  METADATA_NEVER_INDEX_FILE,
  resolveNoIndexSubdir,
} from "./macos-storage-hygiene.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";
import {
  digestTraceContent,
  GitHubForgeTraceBackend,
  HttpObjectTraceBackend,
  LocalTraceArchiveBackend,
  redactSecrets,
  rotateTraces,
} from "./trace-rotation/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("endpoint event compaction & SQLite freelist reclamation", () => {
  test("compactEndpointForEvent strips oversized systemPrompt blobs from emitted events but preserves registry state", async () => {
    const bigPrompt = "You are Scoutbot.\n".repeat(400); // > 7 KB
    const endpoint: AgentEndpoint = {
      id: "endpoint.scoutbot.1",
      agentId: "scoutbot",
      nodeId: "node-1",
      harness: "codex",
      transport: "codex_app_server",
      state: "idle",
      metadata: {
        systemPrompt: bigPrompt,
        roleConfig: {
          roleId: "scoutbot",
          systemPrompt: bigPrompt,
        },
        keepMe: "ok",
      },
    };

    const compacted = compactEndpointForEvent(endpoint);
    expect(compacted.metadata?.systemPrompt).toBeUndefined();
    expect(typeof compacted.metadata?.systemPromptSha256).toBe("string");
    expect(compacted.metadata?.systemPromptBytes).toBe(Buffer.byteLength(bigPrompt, "utf8"));
    const compactedRole = compacted.metadata?.roleConfig as Record<string, unknown>;
    expect(compactedRole.systemPrompt).toBeUndefined();
    expect(compactedRole.systemPromptSha256).toBe(compacted.metadata?.systemPromptSha256);
    expect(compacted.metadata?.keepMe).toBe("ok");

    // Verify full prompt remains intact in the live runtime registry while emitted event is compacted
    const runtime = createInMemoryControlRuntime();
    const events: ControlEvent[] = [];
    runtime.subscribe((evt) => events.push(evt));
    await runtime.upsertEndpoint(endpoint);

    expect(runtime.snapshot().endpoints[endpoint.id]?.metadata?.systemPrompt).toBe(bigPrompt);
    const upserted = events.find((e) => e.kind === "agent.endpoint.upserted");
    expect(upserted).toBeDefined();
    if (upserted?.kind === "agent.endpoint.upserted") {
      expect(upserted.payload.endpoint.metadata?.systemPrompt).toBeUndefined();
      expect(upserted.payload.endpoint.metadata?.systemPromptBytes).toBe(Buffer.byteLength(bigPrompt, "utf8"));
    }
  });

  test("virgin SQLiteControlPlaneStore enables incremental auto_vacuum and reclaims freed pages", () => {
    const dir = makeTempDir("scout-sqlite-vacuum-");
    const dbPath = join(dir, "control-plane.sqlite");
    const store = new SQLiteControlPlaneStore(dbPath);
    try {
      const initial = store.storageStats();
      expect(initial.autoVacuum).toBe(2); // INCREMENTAL

      // Populate events to allocate pages, then delete to create freelist pages
      const bigBody = "x".repeat(4000);
      for (let i = 0; i < 60; i += 1) {
        store.recordEventDurably({
          id: `evt-vac-${i}`,
          kind: "node.upserted",
          ts: 1_700_000_000_000 + i,
          actorId: "node-1",
          nodeId: "node-1",
          payload: {
            node: {
              id: "node-1",
              meshId: "mesh-1",
              name: bigBody,
              advertiseScope: "local",
              registeredAt: 1_700_000_000_000,
            },
          },
        });
      }
      store.writerDb.exec("DELETE FROM events WHERE id LIKE 'evt-vac-%';");
      const before = store.storageStats();
      expect(before.freelistCount).toBeGreaterThan(0);

      const reclaimed = store.reclaimFreelist({ maxPages: 512 });
      expect(reclaimed.autoVacuum).toBe(2);
      expect(reclaimed.reclaimedPages).toBeGreaterThan(0);
      expect(reclaimed.freelistAfter).toBeLessThan(reclaimed.freelistBefore);
    } finally {
      store.close();
    }
  });
});

describe("log rotation & macOS storage hygiene", () => {
  test("rotateLogFileIfNeeded gzips and truncates in place with copyTruncate and prunes old generations", () => {
    const dir = makeTempDir("scout-log-rot-");
    const logPath = join(dir, "supervised-web.log");

    writeFileSync(logPath, "line-one\n".repeat(200), "utf8");
    const first = rotateLogFileIfNeeded(logPath, { maxBytes: 100, maxFiles: 2, copyTruncate: true });
    expect(first.rotated).toBe(true);
    expect(existsSync(`${logPath}.1.gz`)).toBe(true);
    expect(readFileSync(logPath, "utf8")).toBe("");
    expect(gunzipSync(readFileSync(`${logPath}.1.gz`)).toString("utf8")).toContain("line-one");

    writeFileSync(logPath, "line-two\n".repeat(200), "utf8");
    const second = rotateLogFileIfNeeded(logPath, { maxBytes: 100, maxFiles: 2, copyTruncate: true });
    expect(second.rotated).toBe(true);
    expect(existsSync(`${logPath}.2.gz`)).toBe(true);

    writeFileSync(logPath, "line-three\n".repeat(200), "utf8");
    rotateLogFileIfNeeded(logPath, { maxBytes: 100, maxFiles: 2, copyTruncate: true });
    expect(existsSync(`${logPath}.3.gz`)).toBe(false);
    expect(gunzipSync(readFileSync(`${logPath}.1.gz`)).toString("utf8")).toContain("line-three");
  });

  test("macOS hygiene marks churn paths with .metadata_never_index, tmutil exclusion, and .noindex helpers", async () => {
    const dir = makeTempDir("scout-macos-hygiene-");
    const churnDir = join(dir, "runtime");
    mkdirSync(churnDir, { recursive: true });

    expect(isPathSparedBySpotlight("/Users/example/.openscout/state")).toBe(true);
    expect(isPathSparedBySpotlight("/Users/example/Library/Application Support/OpenScout/runtime.noindex/sessions")).toBe(true);
    expect(isPathSparedBySpotlight("/Users/example/Library/Application Support/OpenScout/runtime")).toBe(false);
    expect(resolveNoIndexSubdir(dir, "trace-archives", "darwin")).toBe(join(dir, "trace-archives.noindex"));
    expect(resolveNoIndexSubdir(dir, "runtime", "darwin")).toBe(churnDir); // existing plain dir preserved

    const calls: string[][] = [];
    const report = await applyMacosChurnExclusion([churnDir], {
      platform: "darwin",
      allowInTests: true,
      exec: async (file, args) => {
        calls.push([file, ...args]);
        return { stdout: "", stderr: "" };
      },
    });
    expect(report.applied).toBe(true);
    expect(report.excludedPaths).toEqual([churnDir]);
    expect(existsSync(join(churnDir, METADATA_NEVER_INDEX_FILE))).toBe(true);
    expect(calls).toEqual([["tmutil", "addexclusion", churnDir]]);

    const status = await inspectMacosPathHygiene([churnDir], {
      platform: "darwin",
      exec: async () => ({ stdout: `[Excluded] ${churnDir}\n`, stderr: "" }),
    });
    expect(status[0]?.timeMachineExcluded).toBe(true);
    expect(status[0]?.hasMetadataNeverIndex).toBe(true);
  });
});

describe("trace rotation, secret redaction, and pluggable backends", () => {
  const sampleCodexJsonl = [
    JSON.stringify({
      type: "session_meta",
      timestamp: "2026-10-20T12:00:00.000Z",
      payload: { cwd: "/workspace/demo" },
    }),
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-10-20T12:00:05.000Z",
      payload: {
        type: "user_message",
        message: "Fix auth token handling (sample key sk-proj-1234567890abcdefghijklmno and ghp_abcdefghijklmnopqrstuvwxyz123456)",
      },
    }),
    JSON.stringify({
      type: "event_msg",
      timestamp: "2026-10-20T12:01:00.000Z",
      payload: {
        type: "agent_message",
        message: "Opened https://github.com/example/repo/pull/42\n[main 1a2b3c4d] Fix auth token handling",
      },
    }),
  ].join("\n");

  test("redactSecrets and digestTraceContent scrub secrets and extract PRs, commits, and turns", () => {
    const scrubbed = redactSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def");
    expect(scrubbed.redactionsCount).toBe(1);
    expect(scrubbed.text).toContain("[REDACTED:bearer-token]");

    const digest = digestTraceContent(
      {
        id: "01a1678c-9269-7352-b199-301f7d7d4d62",
        harness: "codex-background",
        sourcePath: "/tmp/rollout-2026-10-20-01a1678c-9269-7352-b199-301f7d7d4d62.jsonl",
        sizeBytes: Buffer.byteLength(sampleCodexJsonl, "utf8"),
        mtimeMs: Date.parse("2026-10-20T12:01:00.000Z"),
        openByProcess: false,
      },
      sampleCodexJsonl,
    );
    expect(digest.cwd).toBe("/workspace/demo");
    expect(digest.prs).toEqual(["https://github.com/example/repo/pull/42"]);
    expect(digest.commits).toEqual(["1a2b3c4d (main) Fix auth token handling"]);
    expect(digest.turnCount).toBe(1);
    expect(digest.redactionsCount).toBeGreaterThanOrEqual(2);
    expect(digest.markdown).not.toContain("sk-proj-1234567890");
    expect(digest.markdown).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
  });

  test("rotateTraces skips open and recent sessions, archives locally with SHA-256 receipt, and evicts only on --evict", async () => {
    const dir = makeTempDir("scout-trace-rot-");
    const sessionsDir = join(dir, "runtime", "codex-background-home", "sessions", "2026", "10");
    mkdirSync(sessionsDir, { recursive: true });

    const oldFile = join(sessionsDir, "rollout-2026-10-20T12-00-00-01a1678c-9269-7352-b199-301f7d7d4d62.jsonl");
    const openFile = join(sessionsDir, "rollout-2026-10-20T12-00-00-01a1678c-9269-7352-b199-301f7d7d4d63.jsonl");
    const freshFile = join(sessionsDir, "rollout-2026-12-04T12-00-00-01a1678c-9269-7352-b199-301f7d7d4d64.jsonl");
    writeFileSync(oldFile, sampleCodexJsonl, "utf8");
    writeFileSync(openFile, sampleCodexJsonl, "utf8");
    writeFileSync(freshFile, sampleCodexJsonl, "utf8");

    const nowMs = Date.parse("2026-12-04T17:00:00.000Z");
    const thirtyDaysAgo = new Date(nowMs - 30 * 86_400_000);
    utimesSync(oldFile, thirtyDaysAgo, thirtyDaysAgo);
    utimesSync(openFile, thirtyDaysAgo, thirtyDaysAgo);
    utimesSync(freshFile, new Date(nowMs - 3600_000), new Date(nowMs - 3600_000));

    const archiveRoot = join(dir, "trace-archives.noindex");
    const report = await rotateTraces({
      harnesses: ["codex-background"],
      olderThanMs: 14 * 86_400_000,
      nowMs,
      evictRaw: true,
      host: "test-host",
      supportDirectory: dir,
      archiveRoot,
      isOpenByProcess: async (p) => p === openFile,
    });

    expect(report.discovered).toBe(3);
    expect(report.skippedOpen).toBe(1);
    expect(report.skippedTooNew).toBe(1);
    expect(report.archived).toBe(1);
    expect(report.evicted).toBe(1);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(openFile)).toBe(true);
    expect(existsSync(freshFile)).toBe(true);

    const receipt = report.receipts[0]!;
    expect(receipt.digestRef && existsSync(receipt.digestRef)).toBe(true);
    const localBackend = new LocalTraceArchiveBackend(archiveRoot);
    const restored = gunzipSync(await localBackend.fetchBlob(receipt.blobRef)).toString("utf8");
    expect(restored).toContain("[REDACTED:openai-key]");
    expect(restored).not.toContain("sk-proj-1234567890");
  });

  test("GitHubForgeTraceBackend commits digests to private repo and uploads gzipped blobs as Release assets", async () => {
    const dir = makeTempDir("scout-gh-forge-");
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const oldFile = join(sessionsDir, "rollout-2026-10-20T12-00-00-01a1678c-9269-7352-b199-301f7d7d4d62.jsonl");
    writeFileSync(oldFile, sampleCodexJsonl, "utf8");
    const oldDate = new Date(Date.parse("2026-10-20T12:00:00.000Z"));
    utimesSync(oldFile, oldDate, oldDate);

    const checkoutDir = join(dir, "trace-forge-repo.noindex");
    mkdirSync(join(checkoutDir, ".git"), { recursive: true });
    const commands: Array<{ file: string; args: string[] }> = [];

    const backend = new GitHubForgeTraceBackend({
      repo: "example/agent-traces",
      checkoutDir,
      stagingDir: join(dir, "staging"),
      exec: async (file, args) => {
        commands.push({ file, args });
        if (file === "gh" && args[0] === "release" && args[1] === "view") {
          throw new Error("release not found");
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: "?? digests/test-host/codex-background/2026-10/2026-10-20-01a1678c-9269-73.md\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const report = await rotateTraces({
      harnesses: ["codex-background"],
      olderThanMs: 86_400_000,
      nowMs: Date.parse("2026-12-04T17:00:00.000Z"),
      host: "test-host",
      archiveRoot: join(dir, "archive"),
      customRoots: { "codex-background": [sessionsDir] },
      backend,
      isOpenByProcess: async () => false,
    });

    expect(report.archived).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.receipts[0]?.blobRef).toContain("github-release://example/agent-traces/traces-test-host-2026-10/");
    expect(commands.some((c) => c.file === "gh" && c.args[0] === "release" && c.args[1] === "create")).toBe(true);
    expect(commands.some((c) => c.file === "gh" && c.args[0] === "release" && c.args[1] === "upload")).toBe(true);
    expect(commands.some((c) => c.file === "git" && c.args[0] === "commit")).toBe(true);
    expect(commands.some((c) => c.file === "git" && c.args[0] === "push")).toBe(true);
  });

  test("HttpObjectTraceBackend uploads and fetches blobs via presigned HTTP URLs", async () => {
    const dir = makeTempDir("scout-http-obj-");
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const oldFile = join(sessionsDir, "session-abc.jsonl");
    writeFileSync(oldFile, sampleCodexJsonl, "utf8");
    const oldDate = new Date(Date.parse("2026-10-20T12:00:00.000Z"));
    utimesSync(oldFile, oldDate, oldDate);

    const store = new Map<string, Buffer>();
    const backend = new HttpObjectTraceBackend({
      prefix: "r2://scout-traces",
      resolveUploadUrl: async (key) => ({ url: `https://r2.example.test/${encodeURIComponent(key)}` }),
      resolveDownloadUrl: async (blobRef) => ({ url: `https://r2.example.test/${encodeURIComponent(blobRef)}` }),
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const key = decodeURIComponent(String(url).replace("https://r2.example.test/", ""));
        if (init?.method === "PUT") {
          store.set(key, Buffer.from(init.body as Uint8Array));
          return new Response("", { status: 200 });
        }
        const buf = store.get(key);
        return buf ? new Response(new Uint8Array(buf), { status: 200 }) : new Response("", { status: 404 });
      }) as typeof fetch,
    });

    const report = await rotateTraces({
      harnesses: ["codex-background"],
      olderThanMs: 86_400_000,
      nowMs: Date.parse("2026-12-04T17:00:00.000Z"),
      host: "test-host",
      archiveRoot: join(dir, "archive"),
      customRoots: { "codex-background": [sessionsDir] },
      backend,
      isOpenByProcess: async () => false,
    });

    expect(report.archived).toBe(1);
    const fetched = await backend.fetchBlob(report.receipts[0]!.blobRef);
    expect(gunzipSync(fetched).toString("utf8")).toContain("Fix auth token handling");
  });
});
