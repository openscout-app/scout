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
  toFacetedIssue,
  toFacetedMemory,
  toFacetedPullRequest,
  toFacetedSession,
  toFacetedShow,
  type RawApprovalForFacets,
  type RawShowForFacets,
} from "./scope-facets.js";
import { loadScopeTaxonomy } from "./scope-taxonomy-loader.js";

export type RoleStageRouteResult = {
  status: number;
  body: unknown;
};

export type RoleStageRoutesDeps = {
  readRadar?: () => Promise<ObservedSessionRadar | null>;
  readApprovals?: () => Promise<readonly RawApprovalForFacets[]>;
  readShows?: () => Promise<readonly RawShowForFacets[]>;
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
      roleStoreSingleton = openLocalEveRoleStore({ env });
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

    // 2. Portable local GitHub mirror — complete pre-match enumeration (no silent LIMIT 500 clipping).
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
      const limitRaw = url.searchParams.get("limit");
      const limitPerKind = limitRaw ? Math.max(1, Math.min(200, Number.parseInt(limitRaw, 10) || 50)) : undefined;

      const loadedTax = loadScopeTaxonomy({ env });
      const roleStore = getRoleStore();
      const role =
        roleStore.getCachedRole(slug, workspaceId) ??
        (await roleStore.activateRole(slug, workspaceId, { taxonomy: loadedTax.taxonomy }));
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
      body: { force?: boolean; workspaceId?: string; viewerId?: string },
    ): Promise<RoleStageRouteResult> {
      const workspaceId = body.workspaceId?.trim() || "default";
      const loadedTax = loadScopeTaxonomy({ env });
      const roleStore = getRoleStore();
      const role = await roleStore.activateRole(slug, workspaceId, { taxonomy: loadedTax.taxonomy });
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
  };
}
