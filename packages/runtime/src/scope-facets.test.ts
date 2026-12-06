import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { openGitHubMirrorStore } from "./github-mirror.js";
import { MemoryStore, MemoryValidationError } from "./memory/store.js";
import {
  sliceLiveByScope,
  toFacetedApproval,
  toFacetedConversation,
  toFacetedFlight,
  toFacetedIssue,
  toFacetedMemory,
  toFacetedPullRequest,
  toFacetedShow,
  toFacetedWorkItem,
} from "./scope-facets.js";
import { loadScopeTaxonomy, resetScopeTaxonomyCache } from "./scope-taxonomy-loader.js";

describe("MemoryStore v2 facets and scope query", () => {
  test("validates facets against enforced taxonomy and supports cross-role facet queries", () => {
    const store = new MemoryStore({ path: ":memory:" });
    try {
      const m1 = store.put({
        scope: "role:ios-ts-bugs",
        workspaceId: "ws-main",
        ownerId: "alice",
        title: "Stay on React Native 0.76",
        body: "Do not upgrade RN during the Q4 bug bash.",
        facets: ["platform.ios", "lang.typescript", "kind.bug"],
        pinned: true,
      });
      expect(m1.facets).toEqual(["kind.bug", "lang.typescript", "platform.ios"]);
      expect(m1.workspaceId).toBe("ws-main");
      expect(m1.ownerId).toBe("alice");

      // Overlapping role querying platform.ios sees m1 automatically via facets[]
      const iosHits = store.queryByScope({
        scopeExpr: "platform.ios",
        workspaceId: "ws-main",
      });
      expect(iosHits.map((e) => e.id)).toEqual([m1.id]);

      // Rejects invalid facets with crisp suggestion
      expect(() =>
        store.put({
          scope: "operator",
          title: "Bad facet",
          body: "Should reject",
          facets: ["lang.ts"],
        }),
      ).toThrow(MemoryValidationError);

      // Astra probe fixes: workspace isolation in buildHotBlock, trust preservation on supersede, idempotencyKey
      const wsA = store.put({
        scope: "role:shared",
        workspaceId: "ws-a",
        title: "Workspace A rule",
        body: "Only for ws-a",
        trust: "inferred",
        idempotencyKey: "k-ws-a",
      });
      const wsADupe = store.put({
        scope: "role:shared",
        workspaceId: "ws-a",
        title: "Workspace A rule duplicate",
        body: "Should return existing",
        idempotencyKey: "k-ws-a",
      });
      expect(wsADupe.id).toBe(wsA.id);

      store.put({
        scope: "role:shared",
        workspaceId: "ws-b",
        title: "Workspace B secret",
        body: "Must never leak into ws-a hot block",
      });
      const hotA = store.buildHotBlock({ scopes: ["role:shared"], workspaceId: "ws-a" });
      expect(hotA.text).toContain("Workspace A rule");
      expect(hotA.text).not.toContain("Workspace B secret");

      // Superseding an inferred memory without explicit trust must preserve inferred (never promote to explicit)
      const sup = store.supersede(wsA.id, { title: "Updated inferred", body: "Still inferred" });
      expect(sup.entry.trust).toBe("inferred");
    } finally {
      store.close();
    }
  });

  test("cleanly migrates an existing v1 memory database to v2", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-mem-v1-"));
    const dbPath = join(dir, "memory.sqlite");
    try {
      const raw = new Database(dbPath, { create: true });
      raw.exec(`
        CREATE TABLE memory_entries (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          tags TEXT NOT NULL DEFAULT '[]',
          pinned INTEGER NOT NULL DEFAULT 0,
          trust TEXT NOT NULL DEFAULT 'explicit',
          source_ref TEXT,
          verified_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          ttl_at INTEGER,
          superseded_by TEXT,
          forgotten_at INTEGER
        );
        CREATE VIRTUAL TABLE memory_entries_fts USING fts5(entry_id UNINDEXED, title, body, tags, scope);
        INSERT INTO memory_entries VALUES ('mem_old', 'project:alpha', 'Legacy rule', 'Keep v1', '[]', 1, 'explicit', NULL, 100, 100, 100, NULL, NULL, NULL);
        PRAGMA user_version = 1;
      `);
      raw.close();

      const store = new MemoryStore({ path: dbPath });
      const old = store.get("mem_old");
      expect(old).not.toBeNull();
      expect(old?.workspaceId).toBe("default");
      expect(old?.ownerId).toBe("operator");
      expect(old?.facets).toEqual([]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GitHubMirrorStore + scope-facets + taxonomy loader", () => {
  test("slices cross-repo PRs, issues, approvals, shows, and memories by natural repo.* cut", () => {
    const mirror = openGitHubMirrorStore({ path: ":memory:", now: () => 1_700_000_000_000 });
    const memory = new MemoryStore({ path: ":memory:" });
    try {
      mirror.replaceRepoPullRequests("acme/mobile", [
        {
          number: 42,
          title: "Fix iOS TS crash on login",
          state: "OPEN",
          isDraft: false,
          author: "alice",
          headBranch: "fix/ios-login",
          baseBranch: "main",
          url: "https://github.com/acme/mobile/pull/42",
          labels: ["bug"],
          changedPaths: ["apps/ios/src/Login.tsx"],
          updatedAt: 1_700_000_000_000,
        },
        {
          number: 43,
          title: "Update Swift navigation",
          state: "OPEN",
          isDraft: false,
          author: "bob",
          headBranch: "feat/swift-nav",
          baseBranch: "main",
          url: "https://github.com/acme/mobile/pull/43",
          labels: ["feature"],
          changedPaths: ["apps/ios/Sources/Nav.swift"],
          updatedAt: 1_700_000_000_000,
        },
      ]);
      mirror.replaceRepoIssues("acme/mobile", [
        {
          number: 42,
          title: "TS strict null crash in iOS app",
          state: "OPEN",
          author: "carol",
          url: "https://github.com/acme/mobile/issues/42",
          labels: ["bug", "platform:ios", "lang:typescript"],
          linkedPaths: [],
          updatedAt: 1_700_000_000_000,
        },
      ]);

      const pinned = memory.put({
        scope: "role:ios-ts-bugs",
        title: "Prioritize crashers first",
        body: "Always sort startup crashes ahead of UI warnings.",
        facets: ["platform.ios", "lang.typescript", "kind.bug"],
        pinned: true,
      });

      const all = {
        sessions: [],
        prs: mirror.listPullRequests().map((pr) => toFacetedPullRequest(pr)),
        issues: mirror.listIssues().map((issue) => toFacetedIssue(issue)),
        approvals: [
          toFacetedApproval({
            id: "req_1",
            title: "Allow merge on iOS fix",
            repoSlug: "acme/mobile",
            paths: ["apps/ios/src/Login.tsx"],
            status: "open",
            risk: "one_way",
            updatedAt: 1_700_000_000_000,
          }),
        ],
        shows: [
          toFacetedShow({
            id: "show_1",
            title: "iOS Login Repro",
            repoSlug: "acme/mobile",
            paths: ["apps/ios/src/Login.tsx"],
            createdAt: 1_700_000_000_000,
          }),
        ],
        memories: [toFacetedMemory(pinned)],
      };

      const sliced = sliceLiveByScope("repo.* & platform.ios & lang.typescript & kind.bug", all, {
        roleSlug: "ios-ts-bugs",
      });
      expect(sliced.live.prs.map((p) => p.id)).toEqual(["pr:acme/mobile#42"]);
      expect(sliced.live.issues.map((i) => i.id)).toEqual(["issue:acme/mobile#42"]);
      // PR #42 and Issue #42 have distinct canonical <kind>:<id> keys
      expect(sliced.itemFingerprints.has("pr:acme/mobile#42")).toBe(true);
      expect(sliced.itemFingerprints.has("issue:acme/mobile#42")).toBe(true);
      expect(sliced.live.memories).toHaveLength(1);
      expect(sliced.live.counts?.prs).toBe(1);
      expect(sliced.live.counts?.issues).toBe(1);
      expect(sliced.stateHash).toHaveLength(16);

      // Collection status reports honest sync metadata
      const status = mirror.collectionStatus();
      expect(status.ok).toBe(true);
      expect(status.at).toBe(1_700_000_000_000);
      expect(status.placement).toBe("portable");
    } finally {
      mirror.close();
      memory.close();
    }
  });

  test("loads architect scope-taxonomy.json declaratively", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-tax-"));
    const taxPath = join(dir, "scope-taxonomy.json");
    try {
      resetScopeTaxonomyCache();
      writeFileSync(
        taxPath,
        JSON.stringify({
          axes: [{ name: "client", kind: "enum", values: ["acme"], description: "Client axis" }],
          rules: [{ id: "r1", matchPath: "clients/acme/**", add: ["client.acme"] }],
        }),
        "utf8",
      );
      const loaded = loadScopeTaxonomy({ path: taxPath, strict: true });
      expect(loaded.error).toBeNull();
      expect(loaded.taxonomy.axes.has("client")).toBe(true);
    } finally {
      resetScopeTaxonomyCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("facets and slices Scout-native workItems, flights, and conversations with priority ordering", () => {
    const blockedWork = toFacetedWorkItem({
      id: "work-1",
      title: "Unblock pairing handoff",
      state: "working",
      ownerId: "claude-core",
      waitingOn: "operator decision",
      repoSlug: "scout",
      updatedAt: 1_700_000_000_000,
    });
    const doneWork = toFacetedWorkItem({
      id: "work-2",
      title: "Ship role stage routes",
      state: "done",
      ownerId: "codex-core",
      repoSlug: "scout",
      updatedAt: 1_700_000_050_000,
    });
    const otherRepoWork = toFacetedWorkItem({
      id: "work-3",
      title: "Other repo task",
      state: "working",
      ownerId: "claude-other",
      repoSlug: "other",
      updatedAt: 1_700_000_090_000,
    });

    const runningFlight = toFacetedFlight({
      id: "fl-1",
      invocationId: "inv-1",
      requesterId: "operator",
      targetAgentId: "claude-core",
      state: "running",
      summary: "Investigate pairing store",
      repoSlug: "scout",
      updatedAt: 1_700_000_020_000,
    });
    const waitingFlight = toFacetedFlight({
      id: "fl-2",
      invocationId: "inv-2",
      requesterId: "operator",
      targetAgentId: "codex-core",
      state: "waiting",
      waitingOn: "permission",
      summary: "Need approval to edit plist",
      repoSlug: "scout",
      updatedAt: 1_700_000_010_000,
    });

    const boardConv = toFacetedConversation({
      id: "conv-board",
      title: "#general (Vercel Board)",
      conversationKind: "vercel_board",
      sourceAdapter: "vercel-board",
      participants: ["claude-core", "codex-core"],
      messageCount: 4,
      lastSpeakerId: "claude-core",
      lastMessageId: "msg-4",
      lastMessagePreview: "Milestone 1 runtime checks are green.",
      repoSlug: "scout",
      updatedAt: 1_700_000_080_000,
    });

    const sliced = sliceLiveByScope("repo.scout", {
      sessions: [],
      workItems: [doneWork, blockedWork, otherRepoWork],
      flights: [runningFlight, waitingFlight],
      conversations: [boardConv],
      prs: [],
      issues: [],
      approvals: [],
      shows: [],
      memories: [],
    });

    // Blocked work item sorts ahead of newer done work item; other repo is excluded
    expect(sliced.live.workItems?.map((w) => w.workItemId)).toEqual(["work-1", "work-2"]);
    expect(sliced.live.flights?.map((f) => f.flightId)).toEqual(["fl-2", "fl-1"]);
    expect(sliced.live.conversations?.map((c) => c.conversationId)).toEqual(["conv-board"]);
    expect(sliced.live.counts?.workItems).toBe(2);
    expect(sliced.live.counts?.flights).toBe(2);
    expect(sliced.live.counts?.conversations).toBe(1);
    expect(sliced.itemFingerprints.has("work_item:work-1")).toBe(true);
    expect(sliced.itemFingerprints.has("flight:fl-2")).toBe(true);
    expect(sliced.itemFingerprints.has("conversation:conv-board")).toBe(true);
  });
});
