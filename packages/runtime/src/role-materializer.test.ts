import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoleStageLiveSlice, SourceCollectionStatus } from "@openscout/protocol";
import { openLocalEveRoleStore } from "./eve-role-store.js";
import {
  RoleMaterializer,
  isWithinQuietHours,
  openMaterializationStore,
  parseIntervalMs,
  shouldMaterializeRole,
} from "./role-materializer.js";
import { toFacetedIssue, toFacetedPullRequest } from "./scope-facets.js";

function sampleLive(): RoleStageLiveSlice {
  return {
    sessions: [],
    prs: [
      toFacetedPullRequest({
        repoSlug: "acme/mobile",
        number: 10,
        title: "Fix iOS TS null deref",
        state: "OPEN",
        isDraft: false,
        author: "alice",
        headBranch: "fix/ios-null",
        baseBranch: "main",
        url: "https://github.com/acme/mobile/pull/10",
        labels: ["bug"],
        changedPaths: ["apps/ios/src/App.tsx"],
        updatedAt: 1_700_000_000_000,
        syncedAt: 1_700_000_000_000,
      }),
    ],
    issues: [
      toFacetedIssue({
        repoSlug: "acme/mobile",
        number: 11,
        title: "iOS TS crash on cold launch",
        state: "OPEN",
        author: "bob",
        url: "https://github.com/acme/mobile/issues/11",
        labels: ["bug", "platform:ios", "lang:typescript"],
        linkedPaths: [],
        updatedAt: 1_700_000_000_000,
        syncedAt: 1_700_000_000_000,
      }),
    ],
    approvals: [],
    shows: [],
    memories: [],
  };
}

const SAMPLE_COLLECTED: Record<string, SourceCollectionStatus> = {
  github: { at: 1_700_000_000_000, ok: true, coverage: "complete", generation: 1, placement: "portable", itemCount: 2 },
  radar: { at: 1_700_000_005_000, ok: true, coverage: "complete", generation: 1, placement: "edge-only", itemCount: 0 },
};

describe("Eve role store + isolated RoleMaterializer", () => {
  test("discovers plain-object Eve role folder, runs routine.ts in isolated subprocess, and tracks stale & new refs", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "scout-eve-roles-"));
    const roleDir = join(rootDir, "ios-ts-bugs");
    mkdirSync(join(roleDir, "view"), { recursive: true });
    writeFileSync(
      join(roleDir, "agent.ts"),
      `export default {
        slug: "ios-ts-bugs",
        title: "iOS TypeScript Bug Lead",
        scope: "repo.* & platform.ios & lang.typescript & kind.bug",
      };`,
      "utf8",
    );
    writeFileSync(join(roleDir, "instructions.md"), "Triage crashers first.", "utf8");
    writeFileSync(
      join(roleDir, "routine.ts"),
      `export default {
        mode: "script",
        triggers: { onScopeChange: { debounceSec: 60 }, every: "30m" },
        materialize({ role, live }) {
          return {
            payload: {
              summary: role.title + " tracking " + (live.prs.length + live.issues.length) + " items",
              prNumbers: live.prs.map((p) => p.number),
              issueNumbers: live.issues.map((i) => i.number),
            },
            citedRefs: [...live.prs, ...live.issues].map((i) => ({ kind: i.kind, id: i.id, fingerprint: i.fingerprint })),
          };
        },
      };`,
      "utf8",
    );
    writeFileSync(
      join(roleDir, "limits.ts"),
      `export default { autonomy: "read", maxRunning: 1, startsPerHour: 10, timeoutSec: 15 };`,
      "utf8",
    );
    writeFileSync(join(roleDir, "view", "index.tsx"), "export default function View() { return null; }", "utf8");

    let clock = 1_700_000_100_000;
    const matStore = openMaterializationStore({ path: ":memory:" });
    try {
      const roleStore = openLocalEveRoleStore({ rootDir });
      const role = await roleStore.getRole("ios-ts-bugs");
      expect(role).not.toBeNull();
      expect(role?.scopeError).toBeNull();
      expect(role?.hasView).toBe(true);
      expect(role?.viewDigest).toBeTruthy();

      const materializer = new RoleMaterializer({ store: matStore, now: () => clock });
      const live1 = sampleLive();

      const res1 = await materializer.materialize({
        role: role!,
        allLive: live1,
        collected: SAMPLE_COLLECTED,
      });
      expect(res1.ran).toBe(true);
      expect(res1.reason).toBe("initial");
      expect(res1.stage.provenance.refreshing).toBe(false);
      expect(res1.stage.materialized.data).toEqual({
        summary: "iOS TypeScript Bug Lead tracking 2 items",
        prNumbers: [10],
        issueNumbers: [11],
      });
      expect(res1.stage.provenance.staleRefs).toEqual([]);
      expect(res1.stage.provenance.newSinceMaterializedIds).toEqual([]);
      expect(res1.stage.provenance.collected.github?.ok).toBe(true);

      // Re-running with same stateHash is a no-op (up_to_date)
      clock += 10_000;
      const res2 = await materializer.materialize({
        role: role!,
        allLive: live1,
        collected: SAMPLE_COLLECTED,
      });
      expect(res2.ran).toBe(false);
      expect(res2.reason).toBe("up_to_date");

      // Mutating PR #10 and adding Issue #12 surfaces both staleRefs and newSinceMaterializedIds immediately on read!
      const live2: RoleStageLiveSlice = {
        ...live1,
        prs: [
          toFacetedPullRequest({
            repoSlug: "acme/mobile",
            number: 10,
            title: "Fix iOS TS null deref (ready for review)",
            state: "OPEN",
            isDraft: false,
            author: "alice",
            headBranch: "fix/ios-null",
            baseBranch: "main",
            url: "https://github.com/acme/mobile/pull/10",
            labels: ["bug"],
            changedPaths: ["apps/ios/src/App.tsx"],
            updatedAt: 1_700_000_200_000,
            syncedAt: 1_700_000_200_000,
          }),
        ],
        issues: [
          ...live1.issues,
          toFacetedIssue({
            repoSlug: "acme/mobile",
            number: 12,
            title: "New iOS TS crash",
            state: "OPEN",
            author: "dave",
            url: "https://github.com/acme/mobile/issues/12",
            labels: ["bug", "platform:ios", "lang:typescript"],
            linkedPaths: [],
            updatedAt: 1_700_000_200_000,
            syncedAt: 1_700_000_200_000,
          }),
        ],
      };

      const stageBeforeRefresh = await materializer.buildStageRead({
        role: role!,
        allLive: live2,
        collected: SAMPLE_COLLECTED,
      });
      expect(stageBeforeRefresh.provenance.staleRefs).toEqual(["pr:acme/mobile#10"]);
      expect(stageBeforeRefresh.provenance.newSinceMaterializedIds).toEqual(["issue:acme/mobile#12"]);

      // Interval elapsed re-runs even when stateHash has NOT changed
      clock += 31 * 60_000;
      const resInterval = await materializer.materialize({
        role: role!,
        allLive: live1,
        collected: SAMPLE_COLLECTED,
      });
      expect(resInterval.ran).toBe(true);
      expect(resInterval.reason).toBe("interval_elapsed");

      // Editing routine.ts changes definitionDigest and invalidates the cache (even with console.log inside routine.ts!)
      writeFileSync(
        join(roleDir, "routine.ts"),
        `export default {
          mode: "script",
          triggers: { onScopeChange: { debounceSec: 60 }, every: "30m" },
          materialize({ live }) {
            console.log("debug noise that must not corrupt stdout json");
            return { payload: { version: 2, total: live.prs.length + live.issues.length } };
          },
        };`,
        "utf8",
      );
      const updatedRole = await roleStore.getRole("ios-ts-bugs");
      expect(updatedRole?.definitionDigest).not.toBe(role?.definitionDigest);
      clock += 1_000;
      const resDefChanged = await materializer.materialize({
        role: updatedRole!,
        allLive: live1,
        collected: SAMPLE_COLLECTED,
      });
      expect(resDefChanged.ran).toBe(true);
      expect(resDefChanged.reason).toBe("definition_changed");
      expect(resDefChanged.stage.materialized.data).toEqual({ version: 2, total: 2 });
    } finally {
      matStore.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("isolates broken routine.ts errors cleanly into provenance.lastError without crashing", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "scout-eve-broken-"));
    const roleDir = join(rootDir, "broken-role");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(join(roleDir, "agent.ts"), `export default { title: "Broken", scope: "*" };`, "utf8");
    writeFileSync(
      join(roleDir, "routine.ts"),
      `export default { materialize() { throw new Error("boom in user routine"); } };`,
      "utf8",
    );

    const matStore = openMaterializationStore({ path: ":memory:" });
    try {
      const roleStore = openLocalEveRoleStore({ rootDir });
      const role = await roleStore.getRole("broken-role");
      const materializer = new RoleMaterializer({ store: matStore });
      const res = await materializer.materialize({
        role: role!,
        allLive: sampleLive(),
        collected: SAMPLE_COLLECTED,
      });
      expect(res.ran).toBe(true);
      expect(res.stage.provenance.lastError?.message).toContain("boom in user routine");
      expect(res.stage.provenance.lastError?.code).toBe("routine_failed");
    } finally {
      matStore.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("parses intervals and quiet hours accurately", () => {
    expect(parseIntervalMs("30m")).toBe(1_800_000);
    expect(parseIntervalMs("2h")).toBe(7_200_000);
    expect(parseIntervalMs("bogus")).toBeNull();
    const midnight = new Date(2026, 0, 1, 23, 30).getTime();
    const noon = new Date(2026, 0, 1, 12, 0).getTime();
    expect(isWithinQuietHours("22:00-07:00", midnight)).toBe(true);
    expect(isWithinQuietHours("22:00-07:00", noon)).toBe(false);
  });

  test("Astra 4-part Ship Gate: unattended update, zero-subprocess GET, 501-PR & partial-scan safety, monotonic fencing, and broken-edit resilience", async () => {
    const { createBrokerRoleStageRoutes } = await import("./broker-role-stage-routes.js");
    const { openGitHubMirrorStore } = await import("./github-mirror.js");
    const { MemoryStore } = await import("./memory/store.js");

    const rootDir = mkdtempSync(join(tmpdir(), "scout-ship-gate-"));
    const roleDir = join(rootDir, "ios-ts-bugs");
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(
      join(roleDir, "agent.ts"),
      `export default { title: "iOS TS Lead", scope: "repo.* & platform.ios & lang.typescript & kind.bug" };`,
      "utf8",
    );
    writeFileSync(
      join(roleDir, "routine.ts"),
      `export default {
        mode: "script",
        triggers: { onScopeChange: { debounceSec: 0 }, every: "30m" },
        materialize({ live, workingState }) {
          const runs = (Number(workingState?.runs ?? 0)) + 1;
          return {
            payload: { prCount: live.prs.length, runs },
            workingState: { runs },
          };
        },
      };`,
      "utf8",
    );

    let clock = 1_700_000_000_000;
    const ghMirror = openGitHubMirrorStore({ path: ":memory:", now: () => clock });
    const memStore = new MemoryStore({ path: ":memory:", now: () => clock });
    const matStore = openMaterializationStore({ path: ":memory:" });
    const roleStore = openLocalEveRoleStore({ rootDir });

    const routes = createBrokerRoleStageRoutes({
      roleStore,
      materializationStore: matStore,
      githubMirrorStore: ghMirror,
      memoryStore: memStore,
      now: () => clock,
    });

    try {
      // 1. 501-PR probe: oldest PR (#1) is the only iOS TS bug; 500 newer non-matching PRs must NOT hide it
      const manyPrs = Array.from({ length: 500 }, (_, idx) => ({
        number: idx + 2,
        title: `Web chore ${idx + 2}`,
        state: "OPEN",
        isDraft: false,
        author: "bot",
        headBranch: `chore/web-${idx + 2}`,
        baseBranch: "main",
        url: null,
        labels: ["chore"],
        changedPaths: ["packages/web/index.ts"],
        updatedAt: clock + idx + 1,
      }));
      ghMirror.replaceRepoPullRequests("acme/mobile", [
        ...manyPrs,
        {
          number: 1,
          title: "Oldest iOS TS bug",
          state: "OPEN",
          isDraft: false,
          author: "alice",
          headBranch: "fix/ios-old",
          baseBranch: "main",
          url: null,
          labels: ["bug"],
          changedPaths: ["apps/ios/src/Old.tsx"],
          updatedAt: clock,
        },
      ]);

      // Gate 1: Unattended background tick publishes gen 1 with NO UI open
      const tick1 = await routes.tickBackgroundRefresh("default");
      expect(tick1[0]?.ran).toBe(true);
      expect(tick1[0]?.generation).toBe(1);
      const originalAggregatedAt = (await matStore.getLatest("ios-ts-bugs"))!.materializedAt;

      // Opening GET /stage reads published gen 1 and spawns ZERO child processes!
      const evalsBeforeGet = roleStore.getSubprocessEvalCount();
      const stage1Res = await routes.getRoleStage("ios-ts-bugs", new URL("http://local/v1/roles/ios-ts-bugs/stage?viewerId=alice"));
      expect(stage1Res.status).toBe(200);
      expect(roleStore.getSubprocessEvalCount()).toBe(evalsBeforeGet);
      const stage1 = stage1Res.body as {
        role: { configError?: string | null; scope: string };
        provenance: { publishedGeneration: number; aggregatedAt: number; sinceLastSeen?: { leftCutIds: string[] } | null };
        materialized: { data: { prCount: number; runs: number } };
        live: { prs: Array<{ number: number; id: string; fingerprint: string }> };
      };
      expect(stage1.live.prs.map((p) => p.number)).toEqual([1]);
      expect(stage1.materialized.data).toEqual({ prCount: 1, runs: 1 });

      // Mark seen at gen 1, then verify older tab (gen 0) CANNOT roll back newer cursor
      const seen1 = await routes.markRoleSeen("ios-ts-bugs", {
        viewerId: "alice",
        generation: 1,
        seenItems: { [stage1.live.prs[0]!.id]: { kind: "pr", fingerprint: stage1.live.prs[0]!.fingerprint } },
      });
      expect((seen1.body as { advanced: boolean }).advanced).toBe(true);
      const staleTab = await routes.markRoleSeen("ios-ts-bugs", {
        viewerId: "alice",
        generation: 0,
        seenItems: {},
      });
      expect((staleTab.body as { advanced: boolean }).advanced).toBe(false);

      // Gate 2: Capped/partial GitHub scan missing PR #1 must NOT delete PR #1 or invent a closure/leftCutIds
      clock += 60_000;
      ghMirror.replaceRepoPullRequests("acme/mobile", manyPrs.slice(0, 50), { coverage: "partial", note: "capped at 50" });
      const stageAfterPartial = (
        await routes.getRoleStage("ios-ts-bugs", new URL("http://local/v1/roles/ios-ts-bugs/stage?viewerId=alice"))
      ).body as {
        provenance: { collected: { github: { coverage: string } }; sinceLastSeen: { leftCutIds: string[] } };
        live: { prs: Array<{ number: number }> };
      };
      expect(stageAfterPartial.provenance.collected.github.coverage).toBe("partial");
      expect(stageAfterPartial.live.prs.map((p) => p.number)).toEqual([1]);
      expect(stageAfterPartial.provenance.sinceLastSeen.leftCutIds).toEqual([]);

      // Gate 3: Publication fencing rejects an older/stale writer trying to overwrite gen 1
      const fenced = matStore.publishFenced({
        expectedPriorGeneration: 0,
        record: {
          workspaceId: "default",
          ownerId: "operator",
          roleSlug: "ios-ts-bugs",
          scopeExpr: stage1.role.scope,
          stateHash: "old",
          mode: "script",
          payload: { stale: true },
          citedRefs: [],
          snapshotItemIds: [],
          sourceCollected: {},
          artifactPath: null,
          durationMs: 1,
          materializedAt: clock,
        },
      });
      expect(fenced.ok).toBe(false);
      if (!fenced.ok) expect(fenced.code).toBe("stale_generation");

      // Gate 4: Corrupt agent.ts on disk — last good view stays readable with its REAL original aggregatedAt + configError
      clock += 60_000;
      writeFileSync(join(roleDir, "agent.ts"), `export default { syntax error {{{`, "utf8");
      const tickBroken = await routes.tickBackgroundRefresh("default");
      expect(tickBroken[0]?.ran).toBe(false);
      expect(tickBroken[0]?.reason).toBe("config_error");
      expect(tickBroken[0]?.configError).toBeTruthy();

      const evalsBeforeBrokenGet = roleStore.getSubprocessEvalCount();
      const stageBrokenRes = await routes.getRoleStage("ios-ts-bugs", new URL("http://local/v1/roles/ios-ts-bugs/stage"));
      expect(stageBrokenRes.status).toBe(200);
      expect(roleStore.getSubprocessEvalCount()).toBe(evalsBeforeBrokenGet);
      const stageBroken = stageBrokenRes.body as {
        role: { scope: string; configError: string | null };
        provenance: { aggregatedAt: number; publishedGeneration: number };
        materialized: { data: { prCount: number; runs: number } };
      };
      expect(stageBroken.role.scope).toBe("repo.* & platform.ios & lang.typescript & kind.bug"); // NEVER widened to "*"
      expect(stageBroken.role.configError).toContain("Role config evaluation failed");
      expect(stageBroken.provenance.aggregatedAt).toBe(originalAggregatedAt); // Real original aggregation time preserved
      expect(stageBroken.materialized.data).toEqual({ prCount: 1, runs: 1 });
    } finally {
      routes.close();
      ghMirror.close();
      memStore.close();
      matStore.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  test("cascading multi-level role discovery (repo > workspace > host) with default repo scope and Scout spine + memory mutations", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "scout-cascade-roles-"));
    const hostAgents = join(tmpBase, "home-agents");
    const wsRoot = join(tmpBase, "openscout");
    const wsAgents = join(wsRoot, ".agents");
    const repoRoot = join(wsRoot, "scout");
    const repoAgents = join(repoRoot, ".agents");

    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    mkdirSync(join(hostAgents, "pm-overview"), { recursive: true });
    mkdirSync(join(wsAgents, "pm-overview"), { recursive: true });
    mkdirSync(join(repoAgents, "eng-overview"), { recursive: true });

    writeFileSync(
      join(hostAgents, "pm-overview", "agent.ts"),
      `export default { title: "Host PM", scope: "*" };\n`,
      "utf8",
    );
    writeFileSync(
      join(wsAgents, "pm-overview", "agent.ts"),
      `export default { title: "Workspace PM" };\n`,
      "utf8",
    );
    writeFileSync(
      join(wsAgents, "pm-overview", "routine.ts"),
      `export default {
        triggers: { onScopeChange: { debounceSec: 0 } },
        materialize({ live }) {
          return {
            payload: {
              workCount: (live.workItems ?? []).length,
              flightCount: (live.flights ?? []).length,
              conversationCount: (live.conversations ?? []).length,
              milestoneCount: live.memories.filter((m) => m.facets.includes("kind.milestone")).length,
            },
          };
        },
      };\n`,
      "utf8",
    );
    // Repo-level role omits `scope` -> should automatically default to `repo.scout`!
    writeFileSync(
      join(repoAgents, "eng-overview", "agent.ts"),
      `export default { title: "Scout Core TLM" };\n`,
      "utf8",
    );

    const { createBrokerRoleStageRoutes } = await import("./broker-role-stage-routes.js");
    const { openGitHubMirrorStore } = await import("./github-mirror.js");
    const { openMemoryStore } = await import("./memory/store.js");

    const ghMirror = openGitHubMirrorStore({ path: ":memory:" });
    const memStore = openMemoryStore({ path: ":memory:" });
    const matStore = openMaterializationStore({ path: ":memory:" });
    const roleStore = openLocalEveRoleStore({
      env: { OPENSCOUT_GLOBAL_AGENTS_DIR: hostAgents },
      resolveContextDirs: () => [repoRoot],
    });
    const routes = createBrokerRoleStageRoutes({
      roleStore,
      materializationStore: matStore,
      githubMirrorStore: ghMirror,
      memoryStore: memStore,
      readWorkItems: async () => [
        {
          id: "w1",
          title: "Land agent-centric role spine",
          state: "working",
          ownerId: "claude-scout",
          repoSlug: "scout",
          updatedAt: 1_700_000_000_000,
        },
      ],
      readFlights: async () => [
        {
          id: "f1",
          invocationId: "inv1",
          requesterId: "operator",
          targetAgentId: "claude-scout",
          state: "running",
          summary: "Wiring work items into role stage",
          repoSlug: "scout",
          updatedAt: 1_700_000_000_000,
        },
      ],
      readConversations: async () => [
        {
          id: "c1",
          title: "#general (Vercel Board)",
          conversationKind: "vercel_board",
          sourceAdapter: "vercel-board",
          participants: ["claude-scout", "codex-web"],
          messageCount: 2,
          lastSpeakerId: "claude-scout",
          lastMessageId: "m2",
          lastMessagePreview: "Ready for web UI hookup",
          repoSlug: "scout",
          updatedAt: 1_700_000_000_000,
        },
      ],
    });

    try {
      const defsRes = await routes.listRoleDefinitions(new URL("http://local/v1/roles/definitions"));
      expect(defsRes.status).toBe(200);
      const defs = (defsRes.body as { roles: Array<{ slug: string; title: string; origin: string; scope: string }> }).roles;
      const eng = defs.find((r) => r.slug === "eng-overview");
      const pm = defs.find((r) => r.slug === "pm-overview");
      expect(eng?.origin).toBe("repo");
      expect(eng?.scope).toBe("repo.scout");
      // Workspace pm-overview overrides host pm-overview
      expect(pm?.origin).toBe("workspace");
      expect(pm?.title).toBe("Workspace PM");

      // Add a milestone memory via POST /v1/roles/pm-overview/memory
      const putRes = await routes.mutateRoleMemory("pm-overview", {
        action: "put",
        title: "M1: Agent-centric PM & TLM overviews",
        body: "Live sessions, work items, flights, and conversations materialized without GitHub.",
        facets: ["kind.milestone", "repo.scout"],
        pinned: true,
      });
      expect(putRes.status).toBe(200);
      const memId = (putRes.body as { entry: { id: string } }).entry.id;

      // Materialize workspace pm-overview and confirm all Scout-native spine streams + milestone flowed in
      const matRes = await routes.materializeRole("pm-overview", { force: true });
      expect(matRes.status).toBe(200);
      const stage = (matRes.body as {
        stage: {
          materialized: { data: { workCount: number; flightCount: number; conversationCount: number; milestoneCount: number } };
          live: { workItems: unknown[]; flights: unknown[]; conversations: unknown[]; memories: unknown[] };
        };
      }).stage;
      expect(stage.materialized.data).toEqual({
        workCount: 1,
        flightCount: 1,
        conversationCount: 1,
        milestoneCount: 1,
      });
      expect(stage.live.workItems).toHaveLength(1);
      expect(stage.live.flights).toHaveLength(1);
      expect(stage.live.conversations).toHaveLength(1);

      // Unpin and forget memory cleanly
      const unpinRes = await routes.mutateRoleMemory("pm-overview", { action: "unpin", id: memId });
      expect(unpinRes.status).toBe(200);
      const unpinnedId = (unpinRes.body as { entry: { id: string; pinned: boolean } }).entry.id;
      expect((unpinRes.body as { entry: { pinned: boolean } }).entry.pinned).toBe(false);
      const forgetRes = await routes.mutateRoleMemory("pm-overview", { action: "forget", id: unpinnedId });
      expect(forgetRes.status).toBe(200);

      // Direct non-deterministic wake + publish cycle with automatic prevDiagram carry-forward and clue persistence
      const pub1 = await routes.publishRole("pm-overview", {
        payload: { thesis: "Pass 1", diagram: { id: "d1", nodes: { a: { x: 0, y: 0, size: "m" } } } },
        cluesForNextWake: ["Check Swift test pass", "Skip historical backlog"],
      });
      expect(pub1.status).toBe(200);
      const wake1 = await routes.wakeRole("pm-overview", new URL("http://local/v1/roles/pm-overview/wake"));
      expect(wake1.status).toBe(200);
      const wakeBody = wake1.body as { previousClues: string[]; previousPayload: { thesis: string } };
      expect(wakeBody.previousClues).toEqual(["Check Swift test pass", "Skip historical backlog"]);
      expect(wakeBody.previousPayload.thesis).toBe("Pass 1");

      const pub2 = await routes.publishRole("pm-overview", {
        payload: { thesis: "Pass 2", diagram: { id: "d2", nodes: { a: { x: 0, y: 0, size: "m" }, b: { x: 200, y: 0, size: "m" } } } },
        cluesForNextWake: ["Verify merge"],
      });
      expect(pub2.status).toBe(200);
      const pub2Stage = (pub2.body as { stage: { materialized: { data: { prevDiagram?: { id: string } } } } }).stage;
      expect(pub2Stage.materialized.data.prevDiagram?.id).toBe("d1");
    } finally {
      routes.close();
      ghMirror.close();
      memStore.close();
      matStore.close();
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  test("keeps materialized views purely in memory, overwrites in place, and respects interval-only triggers without thrashing", async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "scout-role-ephemeral-"));
    const dbPath = join(tmpBase, "roles", "role-state.sqlite");
    try {
      const store = openMaterializationStore({ path: dbPath, env: { OPENSCOUT_HOME: tmpBase } });
      try {
        expect(store.path).toBe(":memory:");
        expect(existsSync(dbPath)).toBe(false);

        let priorGen = 0;
        for (let step = 1; step <= 25; step += 1) {
          const res = store.publishFenced({
            expectedPriorGeneration: priorGen,
            record: {
              workspaceId: "default",
              ownerId: "operator",
              roleSlug: "eng-overview",
              scopeExpr: "*",
              stateHash: `hash-${step}`,
              definitionDigest: "digest-1",
              mode: "script",
              payload: { step },
              citedRefs: [],
              snapshotItemIds: [`session:${step}`],
              snapshotItems: { ignored: { kind: "session", fingerprint: "y".repeat(4096) } },
              sourceCollected: {},
              artifactPath: null,
              durationMs: 5,
              materializedAt: 1_700_000_000_000 + step * 1_000,
            },
          });
          expect(res.ok).toBe(true);
          if (res.ok) priorGen = res.record.generation;
        }

        // Single mutable latest slot in memory, monotonic generation preserved, nothing written to disk
        expect(priorGen).toBe(25);
        expect((await store.getLatest("eng-overview"))?.generation).toBe(25);
        expect((await store.getLatest("eng-overview"))?.snapshotItems).toEqual({});
        expect((await store.getByStateHash("eng-overview", "hash-25"))?.generation).toBe(25);
        expect(await store.getByStateHash("eng-overview", "hash-1")).toBeNull();
        expect(existsSync(dbPath)).toBe(false);

        // Stale writer is still rejected by monotonic generation fence
        const stale = store.publishFenced({
          expectedPriorGeneration: 24,
          record: {
            workspaceId: "default",
            ownerId: "operator",
            roleSlug: "eng-overview",
            scopeExpr: "*",
            stateHash: "hash-stale",
            definitionDigest: "digest-1",
            mode: "script",
            payload: { stale: true },
            citedRefs: [],
            snapshotItemIds: [],
            sourceCollected: {},
            artifactPath: null,
            durationMs: 1,
            materializedAt: 1_700_000_999_000,
          },
        });
        expect(stale.ok).toBe(false);
        if (!stale.ok) expect(stale.code).toBe("stale_generation");

        // Role configured with `triggers: { every: "20m" }` (no onScopeChange) must NOT thrash when stateHash changes
        const latest = (await store.getLatest("eng-overview"))!;
        const intervalOnlyDecision = shouldMaterializeRole({
          role: {
            workspaceId: "default",
            ownerId: "operator",
            slug: "eng-overview",
            title: "Eng Overview",
            summary: null,
            scope: "*",
            scopeError: null,
            configError: null,
            binding: null,
            hasView: false,
            origin: "workspace",
            originPath: tmpBase,
            folderPath: tmpBase,
            viewDigest: null,
            definitionDigest: "digest-1",
            instructions: "",
            routineFilePath: null,
            routine: { mode: "hybrid", triggers: { every: "20m" } },
            limits: { autonomy: "propose", maxRunning: 1 },
          },
          currentStateHash: "hash-changed-every-minute",
          latest,
          runState: { lastAttemptAt: latest.materializedAt, lastError: null, throttleReason: null, recentStartTimes: [] },
          inFlightCount: 0,
          nowMs: latest.materializedAt + 120_000, // 2 minutes later
        });
        expect(intervalOnlyDecision).toEqual({ run: false, reason: "up_to_date" });

        // Once the 20m interval actually elapses, it runs
        const afterIntervalDecision = shouldMaterializeRole({
          role: {
            workspaceId: "default",
            ownerId: "operator",
            slug: "eng-overview",
            title: "Eng Overview",
            summary: null,
            scope: "*",
            scopeError: null,
            configError: null,
            binding: null,
            hasView: false,
            origin: "workspace",
            originPath: tmpBase,
            folderPath: tmpBase,
            viewDigest: null,
            definitionDigest: "digest-1",
            instructions: "",
            routineFilePath: null,
            routine: { mode: "hybrid", triggers: { every: "20m" } },
            limits: { autonomy: "propose", maxRunning: 1 },
          },
          currentStateHash: "hash-changed-every-minute",
          latest,
          runState: { lastAttemptAt: latest.materializedAt, lastError: null, throttleReason: null, recentStartTimes: [] },
          inFlightCount: 0,
          nowMs: latest.materializedAt + 21 * 60_000,
        });
        expect(afterIntervalDecision).toEqual({ run: true, reason: "interval_elapsed" });
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
