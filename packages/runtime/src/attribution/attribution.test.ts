import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertAction } from "../sql-gate.js";
import {
  extractSessionAttribution,
  SessionAttributionStore,
  tokenizeQueryTerms,
  type SessionAttributionRecord,
} from "./index.js";

describe("SessionAttributionStore and incremental extractor", () => {
  let root: string;
  let store: SessionAttributionStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "scout-attribution-test-"));
    store = new SessionAttributionStore(join(root, "session-attribution.sqlite"));
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  test("extracts cross-repo paths, model, milestones, and supports cache_hit + incremental append", async () => {
    const transcriptPath = join(root, "codex-lead.jsonl");
    const primaryCwd = join(root, "dev", "talkie-rune");
    const siblingWorktree = join(root, "dev", "openscout-app", "scout-platform-rune-launch");
    const t0 = Date.parse("2026-12-19T14:00:00Z");

    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "sess-lead", cwd: primaryCwd }, timestamp: new Date(t0).toISOString() }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.3-astra", cwd: primaryCwd }, timestamp: new Date(t0 + 1_000).toISOString() }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Switch Scout worktree windows between Electron and Rune from Settings" }, timestamp: new Date(t0 + 2_000).toISOString() }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "c1",
            arguments: JSON.stringify({ cmd: `git -C ${siblingWorktree} status -sb` }),
          },
          timestamp: new Date(t0 + 3_000).toISOString(),
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "c2",
            input: `*** Begin Patch\n*** Update File: ${siblingWorktree}/packages/web/client/screens/settings/DesktopRuntimeSection.tsx\n@@\n*** End Patch`,
          },
          timestamp: new Date(t0 + 4_000).toISOString(),
        }),
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Wired the Settings toggle to switch between Electron and Rune." }, timestamp: new Date(t0 + 5_000).toISOString() }),
      ].join("\n") + "\n",
    );

    // 1. Full extract on first sight.
    const first = await extractSessionAttribution({
      sessionKey: "mini:codex:sess-lead",
      nodeId: "mini",
      harness: "codex",
      nativeSessionId: "sess-lead",
      transcriptPath,
      title: "Adapt framework for HudsonKit",
      cwd: primaryCwd,
      repoName: "talkie-rune",
      branch: "experiment/rune",
      activityState: "working",
      now: t0 + 10_000,
    });
    expect(first.mode).toBe("full");
    expect(first.record.model).toBe("gpt-6.3-astra");
    expect(first.record.touchedRepos).toContain("talkie-rune");
    expect(first.record.touchedRepos).toContain("scout-platform-rune-launch");
    expect(first.record.touchedPaths.some((p) => p.path.includes("DesktopRuntimeSection.tsx") && p.state === "modified")).toBe(true);
    expect(first.record.milestones.length).toBeGreaterThanOrEqual(2);
    store.upsert(first.record);

    // 2. Unchanged file -> cache hit without re-parsing.
    const second = await extractSessionAttribution({
      sessionKey: "mini:codex:sess-lead",
      nodeId: "mini",
      harness: "codex",
      nativeSessionId: "sess-lead",
      transcriptPath,
      existing: store.get("mini:codex:sess-lead"),
      activityState: "working",
      now: t0 + 15_000,
    });
    expect(second.mode).toBe("cache_hit");

    // 3. Append a new turn -> incremental delta read only.
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", message: "Rune showed its window in 0.76 seconds versus 2.22 for Electron." },
        timestamp: new Date(t0 + 20_000).toISOString(),
      }) + "\n",
    );
    const third = await extractSessionAttribution({
      sessionKey: "mini:codex:sess-lead",
      nodeId: "mini",
      harness: "codex",
      nativeSessionId: "sess-lead",
      transcriptPath,
      existing: store.get("mini:codex:sess-lead"),
      activityState: "working",
      now: t0 + 25_000,
    });
    expect(third.mode).toBe("incremental");
    expect(third.record.goal).toContain("Switch Scout worktree windows");
    expect(third.record.latestIntent).toContain("0.76 seconds versus 2.22 for Electron");
    expect(third.record.milestones.some((m) => m.text.includes("Wired the Settings toggle"))).toBe(true);
    expect(third.record.milestones.some((m) => m.text.includes("0.76 seconds"))).toBe(true);
    store.upsert(third.record);

    // Add a child subagent and an unrelated session.
    const childPath = join(root, "codex-carver.jsonl");
    writeFileSync(
      childPath,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "sess-carver", cwd: primaryCwd }, timestamp: new Date(t0 + 6_000).toISOString() }),
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.3-astra", cwd: primaryCwd }, timestamp: new Date(t0 + 6_500).toISOString() }),
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "The CPU figures check out. Rune used 123.55% of one CPU core, with 104.08% in WebKit GPU." }, timestamp: new Date(t0 + 7_000).toISOString() }),
      ].join("\n") + "\n",
    );
    const child = await extractSessionAttribution({
      sessionKey: "mini:codex:sess-carver",
      nodeId: "mini",
      harness: "codex",
      nativeSessionId: "sess-carver",
      parentSessionId: "sess-lead",
      subagentId: "sess-carver",
      agentNickname: "Carver",
      transcriptPath: childPath,
      cwd: primaryCwd,
      repoName: "talkie-rune",
      branch: "experiment/rune",
      activityState: "idle",
      now: t0 + 25_000,
    });
    store.upsert(child.record);

    const unrelatedPath = join(root, "claude-other.jsonl");
    writeFileSync(
      unrelatedPath,
      [
        JSON.stringify({ type: "user", cwd: join(root, "dev", "blog"), timestamp: new Date(t0).toISOString(), message: { role: "user", content: "Fix CSS padding on mobile nav" } }),
        JSON.stringify({ type: "assistant", timestamp: new Date(t0 + 1_000).toISOString(), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Updated mobile nav spacing." }] } }),
      ].join("\n") + "\n",
    );
    const other = await extractSessionAttribution({
      sessionKey: "mini:claude:sess-blog",
      nodeId: "mini",
      harness: "claude",
      nativeSessionId: "sess-blog",
      transcriptPath: unrelatedPath,
      cwd: join(root, "dev", "blog"),
      repoName: "blog",
      branch: "main",
      activityState: "idle",
      now: t0 + 25_000,
    });
    store.upsert(other.record);

    // Query 1: Natural-language swarm lookup ("rune vs electron work by astra").
    const swarmHits = store.search({ query: "rune vs electron work by astra", now: t0 + 30_000 });
    expect(swarmHits[0]?.record.nativeSessionId).toBe("sess-lead");
    expect(swarmHits[0]?.matchedFields).toContain("identity");
    expect(swarmHits[0]?.matchedTerms).toContain("astra");
    expect(swarmHits[0]?.matchedTerms).toContain("rune");
    expect(swarmHits[0]?.matchedTerms).toContain("electron");

    // Query 2: Cross-repo file & camelCase component match even though cwd was talkie-rune!
    const fileHits = store.search({ query: "DesktopRuntimeSection", now: t0 + 30_000 });
    expect(fileHits[0]?.record.nativeSessionId).toBe("sess-lead");
    expect(fileHits[0]?.matchedFields).toContain("paths");

    // Query 3: Cross-repo worktree filter matches sibling worktree!
    const projectHits = store.search({ project: "scout-platform-rune-launch", now: t0 + 30_000 });
    expect(projectHits.map((h) => h.record.nativeSessionId)).toEqual(["sess-lead"]);

    // Query 4: Subagent finding routes to Carver and retains parentSessionId link.
    const gpuHits = store.search({ query: "WebKit GPU 104%", now: t0 + 30_000 });
    expect(gpuHits[0]?.record.nativeSessionId).toBe("sess-carver");
    expect(gpuHits[0]?.record.agentNickname).toBe("Carver");
    expect(gpuHits[0]?.record.parentSessionId).toBe("sess-lead");
    expect(store.childrenOf("sess-lead").map((c) => c.agentNickname)).toEqual(["Carver"]);

    // Query 5: Model filter isolates Astra vs Opus.
    const modelHits = store.search({ model: "astra", now: t0 + 30_000 });
    expect(modelHits.every((h) => h.record.model === "gpt-6.3-astra")).toBe(true);
    expect(modelHits).toHaveLength(2);
  });

  test("refuses symlinked transcripts and prunes old/excess records cleanly", async () => {
    const realFile = join(root, "real.jsonl");
    const linkFile = join(root, "link.jsonl");
    writeFileSync(realFile, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
    symlinkSync(realFile, linkFile);

    await expect(
      extractSessionAttribution({
        sessionKey: "mini:claude:symlink",
        nodeId: "mini",
        harness: "claude",
        nativeSessionId: "symlink",
        transcriptPath: linkFile,
      }),
    ).rejects.toThrow();

    const smallStore = new SessionAttributionStore(join(root, "small.sqlite"), { maxSessions: 2, maxAgeMs: 60_000 });
    try {
      const now = 1_000_000;
      for (let i = 0; i < 4; i += 1) {
        smallStore.upsert({
          sessionKey: `mini:codex:s-${i}`,
          nodeId: "mini",
          harness: "codex",
          nativeSessionId: `s-${i}`,
          parentSessionId: null,
          subagentId: null,
          agentNickname: null,
          model: "gpt-6.3-astra",
          title: `Task ${i}`,
          links: [],
          cwd: "/tmp/proj",
          repoName: "proj",
          branch: "main",
          headCommit: null,
          touchedRepos: ["proj"],
          touchedPaths: [],
          goal: `Goal ${i}`,
          latestIntent: `Intent ${i}`,
          milestones: [],
          commands: [],
          blockers: [],
          activityState: "idle",
          lastActivityAt: now - (3 - i) * 1_000,
          transcriptPath: `/tmp/t-${i}.jsonl`,
          mtimeMs: now,
          sizeBytes: 100,
          lastByteOffset: 100,
          headTailTruncated: false,
          updatedAt: now,
        });
      }
      expect(smallStore.prune(now)).toBe(2);
      expect(smallStore.count()).toBe(2);
      expect(smallStore.get("mini:codex:s-0")).toBeNull();
      expect(smallStore.get("mini:codex:s-3")).not.toBeNull();
    } finally {
      smallStore.close();
    }
  });

  test("tokenizes natural-language questions without losing technical identifiers", () => {
    expect(tokenizeQueryTerms("can you find the current rune vs electron work being conducted by astra?")).toEqual([
      "rune",
      "electron",
      "astra",
    ]);
    expect(tokenizeQueryTerms("DesktopRuntimeSection.tsx gpt-6.3-astra")).toEqual([
      "desktopruntimesection.tsx",
      "gpt-6.3-astra",
    ]);
  });

  test("extracts Codex model from token_usage_record when turn_context is outside the tail window", async () => {
    const path = join(root, "codex-token-usage.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "sess-usage-model", cwd: join(root, "dev", "talkie-rune") }, timestamp: "2026-12-19T16:00:00Z" }),
        JSON.stringify({ type: "token_usage_record", payload: { model: "gpt-6.3-astra", usage: { input_tokens: 100 } }, timestamp: "2026-12-19T16:00:02Z" }),
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Benchmarked Rune vs Electron." }, timestamp: "2026-12-19T16:00:03Z" }),
      ].join("\n") + "\n",
    );
    const extracted = await extractSessionAttribution({
      sessionKey: "mini:codex:sess-usage-model",
      nodeId: "mini",
      harness: "codex",
      nativeSessionId: "sess-usage-model",
      transcriptPath: path,
      cwd: join(root, "dev", "talkie-rune"),
      repoName: "talkie-rune",
    });
    expect(extracted.record.model).toBe("gpt-6.3-astra");
  });

  test("getMany is one indexed statement whatever the size of the list or the index", () => {
    const at = 1_000_000_000_000;
    const base: SessionAttributionRecord = {
      sessionKey: "", nodeId: "n", harness: "claude", nativeSessionId: "s", parentSessionId: null, subagentId: null, agentNickname: null,
      model: "opus", title: "Title", links: [{ kind: "agent", id: "a1" }], cwd: "/repo", repoName: "repo", branch: null, headCommit: null,
      touchedRepos: ["repo"], touchedPaths: [{ path: "src/a.ts", repo: "repo", state: "modified", touches: 2, lastTouchedAt: at }],
      goal: "Goal", latestIntent: "Intent", milestones: [{ kind: "user", text: "Goal", at }], commands: ["bun test"], blockers: [],
      activityState: "idle", lastActivityAt: at, transcriptPath: "/t.jsonl", mtimeMs: at, sizeBytes: 10, lastByteOffset: 10,
      headTailTruncated: false, updatedAt: at,
    };
    for (const size of [40, 400]) {
      const sized = new SessionAttributionStore(join(root, `many-${size}.sqlite`));
      const records = Array.from({ length: size }, (_, i) => ({ ...base, sessionKey: `key-${i}`, nativeSessionId: `s${i}` }));
      for (const record of records) sized.upsert(record);
      const keys = records.slice(0, 20).map((record) => record.sessionKey);
      const found = assertAction(sized.db as never, () => sized.getMany([...keys, "key-none"]), { statements: 1, rows: 20 });
      expect([...found.values()].sort((a, b) => a.sessionKey.localeCompare(b.sessionKey)))
        .toEqual(records.slice(0, 20).sort((a, b) => a.sessionKey.localeCompare(b.sessionKey)));
      expect(found.get("key-3")).toEqual(sized.get("key-3")!);
      sized.close();
    }
  });
});
