/**
 * Local broker HTTP handlers and broker-owned background refresh loop for:
 *   - GET  /v1/scopes/match
 *   - GET  /v1/roles/:id/stage       (zero child processes on warm read; side-effect-free)
 *   - POST /v1/roles/:id/materialize (broker-owned publication authority)
 *   - POST /v1/roles/:id/seen        (monotonic per-viewer cursor acknowledgement)
 *
 * Local execution today ($0 server burn), built on portable protocol contracts
 * so portable workloads can lift cleanly server-side later.
 */

import {
  parseScope,
  type ObservedSessionRadar,
  type RoleStageLiveSlice,
  type SourceCollectionStatus,
} from "@openscout/protocol";
import { openLocalEveRoleStore, type LocalEveRoleStore } from "./eve-role-store.js";
import { openGitHubMirrorStore, type GitHubMirrorStore } from "./github-mirror.js";
import { openMemoryStore, type MemoryStore } from "./memory/store.js";
import { RoleMaterializer, openMaterializationStore, type SqliteMaterializationStore } from "./role-materializer.js";
import {
  sliceLiveByScope,
  toFacetedApproval,
  toFacetedConversation,
  toFacetedFlight,
  toFacetedIssue,
  toFacetedMemory,
  toFacetedPullRequest,
  toFacetedSession,
  toFacetedShow,
  toFacetedWorkItem,
  type RawApprovalForFacets,
  type RawConversationForFacets,
  type RawFlightForFacets,
  type RawShowForFacets,
  type RawWorkItemForFacets,
} from "./scope-facets.js";
import { loadScopeTaxonomy } from "./scope-taxonomy-loader.js";

export type RoleStageRouteResult = {
  status: number;
  body: unknown;
};

export type RoleStageRoutesDeps = {
  readRadar?: () => Promise<ObservedSessionRadar | null>;
  readWorkItems?: () => Promise<readonly RawWorkItemForFacets[]>;
  readFlights?: () => Promise<readonly RawFlightForFacets[]>;
  readConversations?: () => Promise<readonly RawConversationForFacets[]>;
  readApprovals?: () => Promise<readonly RawApprovalForFacets[]>;
  readShows?: () => Promise<readonly RawShowForFacets[]>;
  resolveContextDirs?: () => readonly string[];
  roleStore?: LocalEveRoleStore;
  materializationStore?: SqliteMaterializationStore;
  githubMirrorStore?: GitHubMirrorStore;
  memoryStore?: MemoryStore;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

export function createBrokerRoleStageRoutes(deps: RoleStageRoutesDeps = {}) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  let ownedMatStore: SqliteMaterializationStore | null = null;
  let ownedGhStore: GitHubMirrorStore | null = null;
  let ownedMemStore: MemoryStore | null = null;
  let roleStoreSingleton: LocalEveRoleStore | null = deps.roleStore ?? null;
  let materializerSingleton: RoleMaterializer | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let backgroundTickRunning = false;

  function getRoleStore(): LocalEveRoleStore {
    if (!roleStoreSingleton) {
      roleStoreSingleton = openLocalEveRoleStore({ env, resolveContextDirs: deps.resolveContextDirs });
    }
    return roleStoreSingleton;
  }

  function getMaterializer(): RoleMaterializer {
    if (!materializerSingleton) {
      const store = deps.materializationStore ?? (ownedMatStore = openMaterializationStore({ env }));
      materializerSingleton = new RoleMaterializer({
        store,
        now,
      });
    }
    return materializerSingleton;
  }

  function getGhStore(): GitHubMirrorStore {
    if (deps.githubMirrorStore) return deps.githubMirrorStore;
    if (!ownedGhStore) ownedGhStore = openGitHubMirrorStore({ env, now });
    return ownedGhStore;
  }

  function getMemStore(): MemoryStore {
    if (deps.memoryStore) return deps.memoryStore;
    if (!ownedMemStore) ownedMemStore = openMemoryStore({ env, now });
    return ownedMemStore;
  }

  async function gatherAllLive(
    workspaceId: string,
    taxonomy: ReturnType<typeof loadScopeTaxonomy>["taxonomy"],
  ): Promise<{ allLive: RoleStageLiveSlice; collected: Record<string, SourceCollectionStatus> }> {
    const collected: Record<string, SourceCollectionStatus> = {};

    // 1. Edge-only observed sessions (radar)
    let sessions: ReturnType<typeof toFacetedSession>[] = [];
    if (deps.readRadar) {
      try {
        const radar = await deps.readRadar();
        if (radar) {
          sessions = radar.sessions.map((row) => toFacetedSession(row, taxonomy));
          const coverage =
            radar.availability === "unavailable"
              ? "unavailable"
              : radar.availability === "partial" || radar.truncated
                ? "partial"
                : "complete";
          collected.radar = {
            at: radar.scannedAt ?? now(),
            ok: radar.availability !== "unavailable",
            coverage,
            note: radar.truncated
              ? "radar truncated"
              : radar.availability === "partial"
                ? "partial harness coverage"
                : undefined,
            placement: "edge-only",
            itemCount: sessions.length,
          };
        } else {
          collected.radar = {
            at: null,
            ok: false,
            coverage: "unavailable",
            note: "radar unavailable",
            placement: "edge-only",
            itemCount: 0,
          };
        }
      } catch (error) {
        collected.radar = {
          at: null,
          ok: false,
          coverage: "unavailable",
          note: error instanceof Error ? error.message : String(error),
          placement: "edge-only",
        };
      }
    } else {
      collected.radar = {
        at: null,
        ok: false,
        coverage: "unavailable",
        note: "source not wired",
        placement: "edge-only",
        itemCount: 0,
      };
    }

    // 1b. Scout-native work items, flights, and agent conversations (the agent spine)
    let workItems: ReturnType<typeof toFacetedWorkItem>[] = [];
    if (deps.readWorkItems) {
      try {
        const raw = await deps.readWorkItems();
        workItems = raw.map((item) => toFacetedWorkItem(item, taxonomy));
        collected.workItems = {
          at: now(),
          ok: true,
          coverage: "complete",
          placement: "portable",
          itemCount: workItems.length,
        };
      } catch (error) {
        collected.workItems = {
          at: null,
          ok: false,
          coverage: "unavailable",
          note: error instanceof Error ? error.message : String(error),
          placement: "portable",
        };
      }
    } else {
      collected.workItems = {
        at: null,
        ok: false,
        coverage: "unavailable",
        note: "source not wired",
        placement: "portable",
        itemCount: 0,
      };
    }

    let flights: ReturnType<typeof toFacetedFlight>[] = [];
    if (deps.readFlights) {
      try {
        const raw = await deps.readFlights();
        flights = raw.map((item) => toFacetedFlight(item, taxonomy));
        collected.flights = {
          at: now(),
          ok: true,
          coverage: "complete",
          placement: "portable",
          itemCount: flights.length,
        };
      } catch (error) {
        collected.flights = {
          at: null,
          ok: false,
          coverage: "unavailable",
          note: error instanceof Error ? error.message : String(error),
          placement: "portable",
        };
      }
    } else {
      collected.flights = {
        at: null,
        ok: false,
        coverage: "unavailable",
        note: "source not wired",
        placement: "portable",
        itemCount: 0,
      };
    }

    let conversations: ReturnType<typeof toFacetedConversation>[] = [];
    if (deps.readConversations) {
      try {
        const raw = await deps.readConversations();
        conversations = raw.map((item) => toFacetedConversation(item, taxonomy));
        collected.conversations = {
          at: now(),
          ok: true,
          coverage: "complete",
          placement: "portable",
          itemCount: conversations.length,
        };
      } catch (error) {
        collected.conversations = {
          at: null,
          ok: false,
          coverage: "unavailable",
          note: error instanceof Error ? error.message : String(error),
          placement: "portable",
        };
      }
    } else {
      collected.conversations = {
        at: null,
        ok: false,
        coverage: "unavailable",
        note: "source not wired",
        placement: "portable",
        itemCount: 0,
      };
    }

    // 2. Portable local GitHub mirror — optional role-specific enrichment.
    let prs: ReturnType<typeof toFacetedPullRequest>[] = [];
    let issues: ReturnType<typeof toFacetedIssue>[] = [];
    try {
      const ghMirror = getGhStore();
      prs = ghMirror.listPullRequests({ workspaceId, state: "OPEN" }).map((pr) => toFacetedPullRequest(pr, taxonomy));
      issues = ghMirror.listIssues({ workspaceId, state: "OPEN" }).map((issue) => toFacetedIssue(issue, taxonomy));
      collected.github = ghMirror.collectionStatus({ workspaceId });
    } catch (error) {
      collected.github = {
        at: null,
        ok: false,
        coverage: "unavailable",
        note: error instanceof Error ? error.message : String(error),
        placement: "portable",
      };
    }

    // 3. Portable scoped MemoryStore — complete pre-match enumeration.
    let memories: ReturnType<typeof toFacetedMemory>[] = [];
    try {
      const store = getMemStore();
      memories = store.listAllActive({ workspaceId }).map((entry) => toFacetedMemory(entry, taxonomy));
      collected.memory = {
        at: now(),
        ok: true,
        coverage: "complete",
        placement: "portable",
        itemCount: memories.length,
      };
    } catch (error) {
      collected.memory = {
        at: null,
        ok: false,
        coverage: "unavailable",
        note: error instanceof Error ? error.message : String(error),
        placement: "portable",
      };
    }

    // 4. Approvals & Shows — honestly report coverage: "unavailable" when not wired.
    let approvals: ReturnType<typeof toFacetedApproval>[] = [];
    if (deps.readApprovals) {
      try {
        const raw = await deps.readApprovals();
        approvals = raw.map((item) => toFacetedApproval(item, taxonomy));
        collected.approvals = {
          at: now(),
          ok: true,
          coverage: "complete",
          placement: "edge-only",
          itemCount: approvals.length,
        };
      } catch (error) {
        collected.approvals = {
          at: null,
          ok: false,
          coverage: "unavailable",
          note: error instanceof Error ? error.message : String(error),
          placement: "edge-only",
        };
      }
    } else {
      collected.approvals = {
        at: null,
        ok: false,
        coverage: "unavailable",
        note: "source not wired",
        placement: "edge-only",
        itemCount: 0,
      };
    }

    let shows: ReturnType<typeof toFacetedShow>[] = [];
    if (deps.readShows) {
      try {
        const raw = await deps.readShows();
        shows = raw.map((item) => toFacetedShow(item, taxonomy));
        collected.shows = {
          at: now(),
          ok: true,
          coverage: "complete",
          placement: "portable",
          itemCount: shows.length,
        };
      } catch (error) {
        collected.shows = {
          at: null,
          ok: false,
          coverage: "unavailable",
          note: error instanceof Error ? error.message : String(error),
          placement: "portable",
        };
      }
    } else {
      collected.shows = {
        at: null,
        ok: false,
        coverage: "unavailable",
        note: "source not wired",
        placement: "portable",
        itemCount: 0,
      };
    }

    return {
      allLive: {
        sessions,
        workItems,
        flights,
        conversations,
        prs,
        issues,
        approvals,
        shows,
        memories,
      },
      collected,
    };
  }

  return {
    getRoleStore,
    getMaterializer,

    close(): void {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
      ownedMatStore?.close();
      ownedGhStore?.close();
      ownedMemStore?.close();
      ownedMatStore = null;
      ownedGhStore = null;
      ownedMemStore = null;
      materializerSingleton = null;
    },

    /**
     * Broker-owned background refresh tick: validates/activates role folders and
     * runs any due materialization unattended (onScopeChange or every interval)
     * so views are already fresh before anyone opens them.
     */
    async tickBackgroundRefresh(workspaceId = "default"): Promise<
      Array<{ slug: string; ran: boolean; reason: string; generation: number; configError: string | null }>
    > {
      if (backgroundTickRunning) return [];
      backgroundTickRunning = true;
      try {
        const loadedTax = loadScopeTaxonomy({ env });
        const roleStore = getRoleStore();
        const roles = await roleStore.listRoles(workspaceId);
        if (roles.length === 0) return [];

        const { allLive, collected } = await gatherAllLive(workspaceId, loadedTax.taxonomy);
        const materializer = getMaterializer();
        const results: Array<{
          slug: string;
          ran: boolean;
          reason: string;
          generation: number;
          configError: string | null;
        }> = [];

        for (const role of roles) {
          // If the latest on-disk edit is broken, retain lastGood published state without running broken code.
          if (role.scopeError || role.configError) {
            const latest = await materializer.buildStageRead({
              role,
              allLive,
              collected,
              taxonomy: loadedTax.taxonomy,
            });
            results.push({
              slug: role.slug,
              ran: false,
              reason: "config_error",
              generation: latest.provenance.publishedGeneration,
              configError: role.configError ?? role.scopeError,
            });
            continue;
          }
          const res = await materializer.materialize({
            role,
            allLive,
            collected,
            taxonomy: loadedTax.taxonomy,
          });
          results.push({
            slug: role.slug,
            ran: res.ran,
            reason: res.reason,
            generation: res.stage.provenance.publishedGeneration,
            configError: null,
          });
        }
        return results;
      } finally {
        backgroundTickRunning = false;
      }
    },

    startBackgroundLoop(intervalMs = 30_000, workspaceId = "default"): void {
      if (refreshTimer) return;
      refreshTimer = setInterval(() => {
        void this.tickBackgroundRefresh(workspaceId).catch(() => {
          // Background loop errors are surfaced per-role in provenance.lastError
        });
      }, Math.max(1_000, intervalMs));
      if (typeof refreshTimer.unref === "function") {
        refreshTimer.unref();
      }
    },

    stopBackgroundLoop(): void {
      if (refreshTimer) {
        clearInterval(refreshTimer);
        refreshTimer = null;
      }
    },

    async matchScopeQuery(url: URL): Promise<RoleStageRouteResult> {
      const expr = url.searchParams.get("expr")?.trim() ?? "";
      if (!expr) {
        return { status: 400, body: { error: "missing_expr", message: 'Query parameter "expr" is required.' } };
      }
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || "default";
      const limitRaw = url.searchParams.get("limit");
      const limitPerKind = limitRaw ? Math.max(1, Math.min(200, Number.parseInt(limitRaw, 10) || 50)) : undefined;

      const loadedTax = loadScopeTaxonomy({ env });
      const parsed = parseScope(expr, loadedTax.taxonomy);
      if (!parsed.ok) {
        return {
          status: 400,
          body: {
            error: "invalid_scope",
            expr,
            errors: parsed.errors,
          },
        };
      }

      const { allLive, collected } = await gatherAllLive(workspaceId, loadedTax.taxonomy);
      const sliced = sliceLiveByScope(expr, allLive, { taxonomy: loadedTax.taxonomy, limitPerKind });
      return {
        status: 200,
        body: {
          schema: "scout.scope-match/v1",
          expr,
          normalized: sliced.normalizedScope,
          referencedAxes: parsed.referencedAxes,
          stateHash: sliced.stateHash,
          collected,
          live: sliced.live,
        },
      };
    },

    /**
     * Side-effect-free stage read. Reads the already-activated cached role
     * revision with ZERO child processes on warm reads (lazily activates once
     * only if never activated yet).
     */
    async getRoleStage(slug: string, url: URL): Promise<RoleStageRouteResult> {
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || "default";
      const viewerId = url.searchParams.get("viewerId")?.trim() || undefined;
      const contextDir = url.searchParams.get("cwd")?.trim() || undefined;
      const limitRaw = url.searchParams.get("limit");
      const limitPerKind = limitRaw ? Math.max(1, Math.min(200, Number.parseInt(limitRaw, 10) || 50)) : undefined;

      const loadedTax = loadScopeTaxonomy({ env });
      const roleStore = getRoleStore();
      const role =
        roleStore.getCachedRole(slug, workspaceId, contextDir) ??
        (await roleStore.activateRole(slug, workspaceId, { taxonomy: loadedTax.taxonomy, contextDir }));
      if (!role) {
        return { status: 404, body: { error: "role_not_found", slug } };
      }
      if (role.scopeError) {
        return { status: 400, body: { error: "invalid_role_scope", slug, detail: role.scopeError } };
      }

      const { allLive, collected } = await gatherAllLive(role.workspaceId, loadedTax.taxonomy);
      const materializer = getMaterializer();
      const stage = await materializer.buildStageRead({
        role,
        allLive,
        collected,
        taxonomy: loadedTax.taxonomy,
        viewerId,
        limitPerKind,
      });
      return { status: 200, body: stage };
    },

    async materializeRole(
      slug: string,
      body: { force?: boolean; workspaceId?: string; viewerId?: string; cwd?: string },
    ): Promise<RoleStageRouteResult> {
      const workspaceId = body.workspaceId?.trim() || "default";
      const contextDir = body.cwd?.trim() || undefined;
      const loadedTax = loadScopeTaxonomy({ env });
      const roleStore = getRoleStore();
      const role = await roleStore.activateRole(slug, workspaceId, { taxonomy: loadedTax.taxonomy, contextDir });
      if (!role) {
        return { status: 404, body: { error: "role_not_found", slug } };
      }
      if (role.scopeError) {
        return { status: 400, body: { error: "invalid_role_scope", slug, detail: role.scopeError } };
      }

      const { allLive, collected } = await gatherAllLive(role.workspaceId, loadedTax.taxonomy);
      const materializer = getMaterializer();
      if (role.configError) {
        // Broken edit on disk: preserve last good published view with honest diagnostic.
        const stage = await materializer.buildStageRead({
          role,
          allLive,
          collected,
          taxonomy: loadedTax.taxonomy,
          viewerId: body.viewerId,
        });
        return {
          status: 200,
          body: {
            ran: false,
            reason: "config_error",
            configError: role.configError,
            stage,
          },
        };
      }

      const result = await materializer.materialize({
        role,
        allLive,
        collected,
        taxonomy: loadedTax.taxonomy,
        viewerId: body.viewerId,
        force: body.force === true,
      });
      return {
        status: 200,
        body: {
          ran: result.ran,
          reason: result.reason,
          stage: result.stage,
        },
      };
    },

    /**
     * Agent wake packet: returns the role's mission, scope compass, prior clues
     * left in `workingState`, pinned SQL directives, and previous published
     * payload so a non-deterministic agent can pick its own strategy without
     * starting from scratch.
     */
    async wakeRole(slug: string, url: URL): Promise<RoleStageRouteResult> {
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || "default";
      const contextDir = url.searchParams.get("cwd")?.trim() || undefined;
      const loadedTax = loadScopeTaxonomy({ env });
      const roleStore = getRoleStore();
      const role = await roleStore.activateRole(slug, workspaceId, { taxonomy: loadedTax.taxonomy, contextDir });
      if (!role) {
        return { status: 404, body: { error: "role_not_found", slug } };
      }
      const materializer = getMaterializer();
      const latest = await materializer.store.getLatest(role.slug, role.workspaceId);
      const working = materializer.store.getWorkingState(role.slug, role.workspaceId);
      const memStore = getMemStore();
      const roleScope = `role:${role.slug}`;
      const pinnedMemories = memStore
        .listAllActive({ workspaceId: role.workspaceId })
        .filter((m) => m.scope === roleScope || m.pinned)
        .slice(0, 30)
        .map((m) => ({
          id: m.id,
          scope: m.scope,
          title: m.title,
          body: m.body,
          facets: m.facets,
          pinned: m.pinned,
          updatedAt: m.updatedAt,
        }));

      const cluesForNextWake = Array.isArray((working.state as Record<string, unknown>)?.cluesForNextWake)
        ? ((working.state as Record<string, unknown>).cluesForNextWake as string[])
        : [];
      const lastCheckedAt =
        typeof (working.state as Record<string, unknown>)?.lastCheckedAt === "number"
          ? ((working.state as Record<string, unknown>).lastCheckedAt as number)
          : latest?.materializedAt ?? null;

      return {
        status: 200,
        body: {
          schema: "scout.role-wake/v1",
          role: {
            slug: role.slug,
            title: role.title,
            summary: role.summary ?? null,
            scope: role.scope,
            origin: role.origin ?? "local",
            originPath: role.originPath ?? role.folderPath,
            hasView: role.hasView === true,
          },
          mission: role.instructions,
          lastCheckedAt,
          publishedGeneration: latest?.generation ?? 0,
          previousClues: cluesForNextWake,
          workingState: working.state,
          workingStateRevision: working.revision,
          previousPayload: latest?.payload ?? null,
          pinnedDirectives: pinnedMemories,
        },
      };
    },

    /**
     * Direct agent publication endpoint for Dynamic Studio Pages / non-deterministic
     * wakes: publishes any agent-composed payload + persists clues/workingState with
     * monotonic generation fencing and automatic `prevDiagram` preservation for Arc diffs.
     */
    async publishRole(
      slug: string,
      body: {
        workspaceId?: string;
        cwd?: string;
        payload?: Record<string, unknown>;
        workingState?: Record<string, unknown>;
        cluesForNextWake?: string[];
        citedRefs?: Array<{ kind: string; id: string; fingerprint: string }>;
        mode?: "agent" | "hybrid" | "script";
      },
    ): Promise<RoleStageRouteResult> {
      const workspaceId = body.workspaceId?.trim() || "default";
      const contextDir = body.cwd?.trim() || undefined;
      if (!body.payload || typeof body.payload !== "object" || Array.isArray(body.payload)) {
        return { status: 400, body: { error: "invalid_payload", message: "An object `payload` is required." } };
      }

      const loadedTax = loadScopeTaxonomy({ env });
      const roleStore = getRoleStore();
      const role = await roleStore.activateRole(slug, workspaceId, { taxonomy: loadedTax.taxonomy, contextDir });
      if (!role) {
        return { status: 404, body: { error: "role_not_found", slug } };
      }

      const materializer = getMaterializer();
      const prior = await materializer.store.getLatest(role.slug, role.workspaceId);
      const priorWorking = materializer.store.getWorkingState(role.slug, role.workspaceId);
      const { allLive, collected } = await gatherAllLive(role.workspaceId, loadedTax.taxonomy);
      const sliced = sliceLiveByScope(role.scope, allLive, { roleSlug: role.slug, taxonomy: loadedTax.taxonomy });

      // Automatically carry forward the previous Arc diagram into `prevDiagram` when the caller omits it
      const nextPayload: Record<string, unknown> = { ...body.payload };
      if (nextPayload.diagram && nextPayload.prevDiagram === undefined && prior?.payload && typeof prior.payload === "object") {
        const priorDiagram = (prior.payload as Record<string, unknown>).diagram;
        if (priorDiagram) nextPayload.prevDiagram = priorDiagram;
      }

      const ts = now();
      const snapshotItems: Record<string, { kind: string; fingerprint: string }> = {};
      for (const [id, fp] of sliced.itemFingerprints.entries()) {
        snapshotItems[id] = { kind: id.split(":")[0] || "item", fingerprint: fp };
      }

      const nextWorking: Record<string, unknown> = {
        ...priorWorking.state,
        ...(body.workingState && typeof body.workingState === "object" ? body.workingState : {}),
        lastCheckedAt: ts,
        ...(Array.isArray(body.cluesForNextWake) ? { cluesForNextWake: body.cluesForNextWake } : {}),
      };

      const published = materializer.store.publishFenced({
        expectedPriorGeneration: prior?.generation ?? 0,
        record: {
          workspaceId: role.workspaceId,
          ownerId: role.ownerId,
          roleSlug: role.slug,
          scopeExpr: role.scope,
          stateHash: sliced.stateHash,
          definitionDigest: role.definitionDigest ?? null,
          mode: body.mode ?? "agent",
          payload: nextPayload,
          citedRefs: Array.isArray(body.citedRefs) ? body.citedRefs : [],
          snapshotItemIds: Array.from(sliced.itemFingerprints.keys()),
          snapshotItems,
          sourceCollected: collected,
          artifactPath: null,
          durationMs: 0,
          materializedAt: ts,
        },
        workingStateUpdate: {
          expectedRevision: priorWorking.revision,
          nextState: nextWorking,
          updatedAt: ts,
        },
      });
      if (!published.ok) {
        return { status: 409, body: { error: published.code } };
      }

      const stage = await materializer.buildStageRead({
        role,
        allLive,
        collected,
        taxonomy: loadedTax.taxonomy,
      });
      return {
        status: 200,
        body: {
          ok: true,
          generation: published.record.generation,
          publishedAt: ts,
          stage,
        },
      };
    },

    async markRoleSeen(
      slug: string,
      body: {
        workspaceId?: string;
        viewerId?: string;
        generation?: number;
        seenItems?: Record<string, { kind: string; fingerprint: string }>;
      },
    ): Promise<RoleStageRouteResult> {
      const workspaceId = body.workspaceId?.trim() || "default";
      const viewerId = body.viewerId?.trim() || "operator";
      const generation = typeof body.generation === "number" && Number.isInteger(body.generation) && body.generation >= 0
        ? body.generation
        : null;
      if (generation === null) {
        return { status: 400, body: { error: "invalid_generation", message: "Non-negative integer generation is required." } };
      }
      const seenItems =
        body.seenItems && typeof body.seenItems === "object" && !Array.isArray(body.seenItems)
          ? body.seenItems
          : {};
      const materializer = getMaterializer();
      const res = materializer.markSeen({
        workspaceId,
        viewerId,
        roleSlug: slug.trim().toLowerCase(),
        generation,
        seenItems,
      });
      return { status: 200, body: res };
    },

    async listRoleDefinitions(url: URL): Promise<RoleStageRouteResult> {
      const workspaceId = url.searchParams.get("workspaceId")?.trim() || "default";
      const contextDir = url.searchParams.get("cwd")?.trim() || undefined;
      const roleStore = getRoleStore();
      const roles = await roleStore.listRoles(workspaceId, contextDir);
      return {
        status: 200,
        body: {
          schema: "scout.role-definitions/v1",
          workspaceId,
          roles: roles.map((r) => ({
            slug: r.slug,
            title: r.title,
            summary: r.summary ?? null,
            scope: r.scope,
            origin: r.origin ?? "local",
            originPath: r.originPath ?? r.folderPath,
            hasView: r.hasView === true,
            binding: r.binding ?? null,
            configError: r.configError ?? null,
          })),
        },
      };
    },

    async mutateRoleMemory(
      slug: string,
      body: {
        action?: "put" | "pin" | "unpin" | "supersede" | "forget";
        workspaceId?: string;
        id?: string;
        title?: string;
        body?: string;
        scope?: string;
        facets?: string[];
        tags?: string[];
        pinned?: boolean;
        trust?: "explicit" | "receipt" | "inferred";
      },
    ): Promise<RoleStageRouteResult> {
      const cleanSlug = slug.trim().toLowerCase();
      const workspaceId = body.workspaceId?.trim() || "default";
      const action = body.action ?? "put";
      const loadedTax = loadScopeTaxonomy({ env });
      const store = getMemStore();

      try {
        if (action === "put") {
          const title = typeof body.title === "string" ? body.title.trim() : "";
          const text = typeof body.body === "string" ? body.body.trim() : "";
          if (!title) {
            return { status: 400, body: { error: "missing_title", message: "Memory title is required." } };
          }
          const entry = store.put({
            workspaceId,
            scope: body.scope?.trim() || `role:${cleanSlug}`,
            title,
            body: text || title,
            facets: Array.isArray(body.facets) ? body.facets : [],
            tags: Array.isArray(body.tags) ? body.tags : [],
            taxonomy: loadedTax.taxonomy,
            pinned: body.pinned === true,
            trust: body.trust ?? "explicit",
          });
          return { status: 200, body: { ok: true, action, entry } };
        }

        const rawId = typeof body.id === "string" ? body.id.trim() : "";
        const entryId = rawId.startsWith("memory:") ? rawId.slice("memory:".length) : rawId;
        if (!entryId) {
          return { status: 400, body: { error: "missing_id", message: "Memory id is required." } };
        }

        if (action === "forget") {
          const forgotten = store.forget(entryId);
          return { status: 200, body: { ok: true, action, entry: forgotten } };
        }

        const existing = store.get(entryId);
        if (!existing) {
          return { status: 404, body: { error: "memory_not_found", id: entryId } };
        }

        if (action === "pin" || action === "unpin") {
          const updated = store.supersede(entryId, {
            title: existing.title,
            body: existing.body,
            tags: existing.tags,
            facets: existing.facets,
            taxonomy: loadedTax.taxonomy,
            pinned: action === "pin",
            trust: existing.trust,
            sourceRef: existing.sourceRef,
          });
          return { status: 200, body: { ok: true, action, entry: updated.entry, superseded: updated.superseded } };
        }

        if (action === "supersede") {
          const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : existing.title;
          const text = typeof body.body === "string" && body.body.trim() ? body.body.trim() : existing.body;
          const updated = store.supersede(entryId, {
            title,
            body: text,
            tags: Array.isArray(body.tags) ? body.tags : existing.tags,
            facets: Array.isArray(body.facets) ? body.facets : existing.facets,
            taxonomy: loadedTax.taxonomy,
            pinned: typeof body.pinned === "boolean" ? body.pinned : existing.pinned,
            trust: body.trust ?? existing.trust,
            sourceRef: existing.sourceRef,
          });
          return { status: 200, body: { ok: true, action, entry: updated.entry, superseded: updated.superseded } };
        }

        return { status: 400, body: { error: "invalid_action", action } };
      } catch (error) {
        return {
          status: 400,
          body: {
            error: "memory_mutation_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
}
