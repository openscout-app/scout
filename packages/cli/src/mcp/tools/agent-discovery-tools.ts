import {
  LOCAL_AGENT_HARNESS_VALUES,
  scoutAgentNameInputSchema,
  createToolUiMeta,
  type ScoutMcpAgentCandidate,
  searchResultSchema,
  resolveResultSchema,
  cardCreateResultSchema,
  agentStartResultSchema,
} from "../schemas.ts";
import {
  resolveMcpSenderId,
  createTextContent,
  createPlainTextContent,
  resolveToolCurrentDirectory,
} from "../helpers.ts";
import { parseStartTargetLabel, sessionRadarRef, AGENT_CANDIDATE_LIMIT } from "../target-text.ts";
import type { McpServerContext } from "../context.ts";
import {
  extractScoutSearchFilters,
  matchAndScoreSearchCandidate,
  normalizeScoutSearchScopes,
  normalizeScoutSearchTerms,
  normalizeScoutSessionHost,
  parseScoutSearchSinceMs,
  SCOUT_ASSISTANT_WAKE_MODES,
  SCOUT_SEARCH_STATES,
  SCOUT_SEARCH_TRANSPORTS,
  sortScoutSearchResults,
  type ScoutSearchResultItem,
  type ScoutSearchScope,
  type ScoutSearchScopeStatus,
  type ObservedSessionRadar,
} from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import type { ScoutMeshMachine, ScoutMeshOverview } from "../../lib/core/mesh/overview.ts";
import { basename, resolve } from "node:path";
import * as z from "zod/v4";
import { lazyCall } from "../lazy.ts";

const loadScoutMeshOverview = lazyCall(() => import("../../lib/core/mesh/overview.ts"), "loadScoutMeshOverview");
const readObservedSessionRadar = lazyCall(() => import("../../lib/core/runtime-read.ts"), "readObservedSessionRadar");

export function registerAgentDiscoveryTools(ctx: McpServerContext): void {
  ctx.registerTool(
    "card_create",
    {
      title: "Create Scout Agent Card",
      description:
        "Create a Scout agent card with a reply-ready return address. Agent-created cards default to one-time use so short-lived review/probe identities do not crowd the system; pass oneTimeUse=false for a persistent card. One target stays private by default; group coordination still requires an explicit channel elsewhere.",
      inputSchema: z.object({
        projectPath: z.string().optional(),
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        agentName: scoutAgentNameInputSchema.optional(),
        displayName: z.string().optional(),
        harness: z.enum(LOCAL_AGENT_HARNESS_VALUES).optional(),
        model: z.string().optional(),
        provider: z.string().optional(),
        reasoningEffort: z.string().optional(),
        permissionProfile: z.string().optional(),
        oneTimeUse: z.boolean().optional(),
        ttlSeconds: z.number().positive().optional(),
      }),
      outputSchema: cardCreateResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({
      projectPath,
      currentDirectory,
      senderId,
      agentName,
      displayName,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
      oneTimeUse,
      ttlSeconds,
    }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        ctx.deps,
        senderId,
        resolvedCurrentDirectory,
        ctx.call().env,
      );
      const card = await ctx.deps.createAgentCard({
        projectPath: resolve(projectPath?.trim() || resolvedCurrentDirectory),
        agentName: agentName?.trim() || undefined,
        displayName: displayName?.trim() || undefined,
        harness,
        model: model?.trim() || undefined,
        provider: provider?.trim() || undefined,
        reasoningEffort: reasoningEffort?.trim() || undefined,
        permissionProfile: permissionProfile?.trim() || undefined,
        currentDirectory: resolvedCurrentDirectory,
        createdById: resolvedSenderId,
        oneTimeUse: oneTimeUse ?? true,
        ttlMs: ttlSeconds === undefined ? undefined : Math.round(ttlSeconds * 1000),
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        senderId: resolvedSenderId,
        card,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "agent_start",
    {
      title: "Start Scout Agent",
      description:
        "Start or create a concrete local Scout agent session before routing work to it. Use this when the user asks for a new session, or when a precise label such as @openscout#claude is unresolved. For agent-to-agent work, retry with ask after the session exists.",
      inputSchema: z.object({
        targetLabel: z
          .string()
          .describe(
            "Optional desired Scout label, such as @openscout#claude?sonnet. Explicit fields override values inferred from this label.",
          )
          .optional(),
        agentName: scoutAgentNameInputSchema.optional(),
        projectPath: z.string().optional(),
        currentDirectory: z.string().optional(),
        harness: z.enum(LOCAL_AGENT_HARNESS_VALUES).optional(),
        model: z.string().optional(),
        provider: z.string().optional(),
        reasoningEffort: z.string().optional(),
        permissionProfile: z.string().optional(),
      }),
      outputSchema: agentStartResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({
      targetLabel,
      agentName,
      projectPath,
      currentDirectory,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
    }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const parsedLabel = parseStartTargetLabel(targetLabel);
      const resolvedAgentName =
        agentName?.trim() || parsedLabel.agentName || undefined;
      const resolvedHarness = harness ?? parsedLabel.harness ?? undefined;
      const resolvedModel = model?.trim() || parsedLabel.model || undefined;
      const resolvedProjectPath = resolve(
        projectPath?.trim() || resolvedCurrentDirectory,
      );
      const agent = await ctx.deps.startAgent({
        projectPath: resolvedProjectPath,
        agentName: resolvedAgentName,
        harness: resolvedHarness,
        model: resolvedModel,
        provider: provider?.trim() || undefined,
        reasoningEffort: reasoningEffort?.trim() || undefined,
        permissionProfile: permissionProfile?.trim() || undefined,
        currentDirectory: resolvedCurrentDirectory,
      });
      const nextTargetLabel = resolvedModel
        ? `@${agent.definitionId}#${agent.harness}?${resolvedModel}`
        : `@${agent.definitionId}#${agent.harness}`;
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        requestedLabel: targetLabel?.trim() || null,
        agentName: resolvedAgentName ?? null,
        projectPath: resolvedProjectPath,
        harness: resolvedHarness ?? null,
        model: resolvedModel ?? null,
        provider: provider?.trim() || null,
        agent,
        exactTargetAgentId: agent.agentId,
        nextTargetLabel,
      };
      return {
        content: createPlainTextContent(
          `Started ${agent.agentId} (${agent.harness}) for ${agent.projectRoot}. Use exactTargetAgentId="${agent.agentId}" for the next route.`,
        ),
        structuredContent,
      };
    },
  );

  /** The mesh machine a search query names, read live; undefined when it names none. */
  async function machineForQuery(query: string): Promise<ScoutMeshMachine | undefined> {
    const host = query.replace(/^@/, "").trim();
    if (!host || /\s/.test(host)) return undefined;
    const load = ctx.deps.loadMeshOverview
      ?? ((machine?: string, opts?: { requireUnique?: boolean; skipStale?: boolean }) =>
        loadScoutMeshOverview(machine ? { machine, ...opts } : {}));
    try {
      const overview = await load(host, { requireUnique: true, skipStale: false });
      return overview.machines.length === 1 ? overview.machines[0] : undefined;
    } catch {
      // Not a machine name, or the broker could not list machines: the agent
      // search above still answers on its own.
      return undefined;
    }
  }

  const agentsSearchInputSchema = z.object({
    query: z
      .string()
      .describe("Partial handle, label, or display name to search for")
      .optional(),
    currentDirectory: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  });
  async function handleAgentsSearch({ query, currentDirectory, limit }: z.infer<typeof agentsSearchInputSchema>) {
    const resolvedCurrentDirectory = resolveToolCurrentDirectory(
      currentDirectory,
      ctx.call().defaultCurrentDirectory,
    );
    const trimmedQuery = query?.trim() ?? "";
    const [candidates, machine] = await Promise.all([
      ctx.deps.searchAgents({
        brokerUrl: ctx.deps.resolveBrokerUrl(),
        query,
        currentDirectory: resolvedCurrentDirectory,
        limit,
      }),
      machineForQuery(trimmedQuery),
    ]);
    const structuredContent = {
      currentDirectory: resolvedCurrentDirectory,
      query: trimmedQuery,
      candidates,
      ...(machine ? { machine: machine as unknown as Record<string, unknown> } : {}),
    };
    return {
      content: createTextContent(structuredContent),
      structuredContent,
    };
  }

  const stringOrStringArraySchema = z.union([z.string(), z.array(z.string())]);
  const searchFilterFields = {
    product: stringOrStringArraySchema
      .describe("Filter by self-declared assistant product/family or client name (e.g. 'muse', 'dot', 'grokbot').")
      .optional(),
    tags: stringOrStringArraySchema
      .describe("Filter by self-declared discovery tags (all specified tags must match).")
      .optional(),
    capabilities: stringOrStringArraySchema
      .describe("Filter by self-declared capability keywords (all specified capabilities must match).")
      .optional(),
    wake: z.enum(SCOUT_ASSISTANT_WAKE_MODES)
      .describe("Filter by self-declared wake posture: webhook, poll, or interactive_only.")
      .optional(),
    transport: z.enum(SCOUT_SEARCH_TRANSPORTS)
      .describe("Filter by reachability transport: hosted, direct, or local.")
      .optional(),
    harness: z.string()
      .describe("Filter by harness name substring (e.g. 'claude', 'codex', 'antigravity').")
      .optional(),
    node: z.string()
      .describe("Filter by host/node name or id substring.")
      .optional(),
    project: z.string()
      .describe("Filter by project name or path substring.")
      .optional(),
    state: z.enum(SCOUT_SEARCH_STATES)
      .describe("Filter by state: active, working, idle, offline, or any.")
      .optional(),
    since: z.string()
      .describe("Recency cutoff: relative duration ('30m', '2h', '7d') or ISO-8601 timestamp.")
      .optional(),
  };
  const unifiedSearchInputSchema = z.object({
    scope: stringOrStringArraySchema
      .describe("Scopes to search: agents, sessions, hosts, rooms, all, or an array (singular/plural accepted). Omit for default scopes.")
      .optional(),
    query: stringOrStringArraySchema
      .describe("Search query string or array of terms matched across handles, names, self-declared product/summary/tags, harnesses, hosts, sessions, and projects.")
      .optional(),
    filters: z.object(searchFilterFields).strict()
      .describe("Optional structured filters object (all filter fields are also accepted flat at the top level).")
      .optional(),
    ...searchFilterFields,
    currentDirectory: z.string().optional(),
    limit: z.number().int().min(1).max(50)
      .describe("Maximum results returned across requested scopes (1-50, default 10).")
      .optional(),
  });

  ctx.registerTool(
    "search",
    {
      title: "Search Scout",
      description:
        "Live discovery of agents, hosts, observed sessions, and rooms. For \"where did we discuss X?\" / past conversation content, run CLI `scout search query \"<topic>\"` (native sessions indexed in place). Call with {} for a default overview, or pass a query string/array and optional filters (product, tags, capabilities, wake, transport, harness, node, project, state, since). Omit scope to search the default scopes for this connection. Each hit returns its exact routable address (ready for ask or follow-up tools), matchedOn fields, and self-declared profile when available.",
      inputSchema: unifiedSearchInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: createToolUiMeta(),
    },
    async (input) => {
      const now = Date.now();
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        input.currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const scopes = normalizeScoutSearchScopes(input.scope, ["agents", "hosts", "sessions"]);
      const scopeSet = new Set<ScoutSearchScope>(scopes);
      const terms = normalizeScoutSearchTerms(input.query);
      const filters = extractScoutSearchFilters(input as Record<string, unknown>);
      const limit = Math.max(1, Math.min(50, input.limit ?? 10));
      const scopeStatus: Record<ScoutSearchScope, ScoutSearchScopeStatus> = {
        agents: scopeSet.has("agents") ? "checked" : "not_requested",
        sessions: scopeSet.has("sessions") ? "unavailable" : "not_requested",
        hosts: scopeSet.has("hosts") ? "checked" : "not_requested",
        rooms: scopeSet.has("rooms") ? "unavailable" : "not_requested",
      };
      let radarTruncated = false;
      const results: ScoutSearchResultItem[] = [];
      const totalByScope: Partial<Record<ScoutSearchScope, number>> = {};

      const isRemote = ctx.remotePrincipal === true;
      const needAgents = scopeSet.has("agents") || (isRemote && scopeSet.has("sessions"));
      const needMeshOverview = scopeSet.has("hosts") || (!isRemote && scopeSet.has("sessions") && !filters.node);
      let agentCandidateTotal: number | undefined;
      const loadAgentsPromise = needAgents
        ? ctx.deps.searchAgents({
            brokerUrl: ctx.deps.resolveBrokerUrl(),
            query: undefined,
            currentDirectory: resolvedCurrentDirectory,
            limit: AGENT_CANDIDATE_LIMIT,
            onTotalMatched: total => { agentCandidateTotal = total; },
          }).catch(() => {
            if (scopeSet.has("agents")) scopeStatus.agents = "error";
            return [] as ScoutMcpAgentCandidate[];
          })
        : Promise.resolve([] as ScoutMcpAgentCandidate[]);

      const loadHostsPromise = needMeshOverview
        ? (ctx.deps.loadMeshOverview
            ? ctx.deps.loadMeshOverview(filters.node || undefined, { skipStale: !filters.node })
            : loadScoutMeshOverview(filters.node ? { machine: filters.node, skipStale: false } : { skipStale: true }))
            .catch(() => {
              if (scopeSet.has("hosts")) scopeStatus.hosts = "error";
              return null as ScoutMeshOverview | null;
            })
        : Promise.resolve(null as ScoutMeshOverview | null);

      const loadRoomsPromise = scopeSet.has("rooms")
        ? requestScoutBrokerJson<{ conversations?: Record<string, Record<string, unknown>> }>(
            ctx.deps.resolveBrokerUrl(),
            "/v1/conversations",
            { method: "GET" },
          )
            .then((payload) => {
              scopeStatus.rooms = "checked";
              return payload?.conversations && typeof payload.conversations === "object"
                ? Object.values(payload.conversations)
                : [];
            })
            .catch(() => {
              scopeStatus.rooms = "unavailable";
              return [] as Array<Record<string, unknown>>;
            })
        : Promise.resolve([] as Array<Record<string, unknown>>);

      const [candidates, overview, conversations] = await Promise.all([
        loadAgentsPromise,
        loadHostsPromise,
        loadRoomsPromise,
      ]);

      // Support natural trailing "on <known-machine>" syntax (e.g. "website on build-host")
      // without erasing ordinary words when <known-machine> is not in the mesh inventory.
      let effectiveTerms = terms;
      let effectiveFilters = filters;
      if (!filters.node && typeof input.query === "string" && overview?.machines?.length) {
        const suffix = /(?:^|\s)on\s+(@?\S+)$/i.exec(input.query.trim());
        if (suffix) {
          const wantedHost = normalizeScoutSessionHost(suffix[1]!.replace(/^@+/, ""));
          const matchedMachine = wantedHost
            ? overview.machines.find((machine) =>
                [machine.host, machine.nodeId, machine.nodeName]
                  .some((alias) => normalizeScoutSessionHost(alias) === wantedHost))
            : undefined;
          if (matchedMachine) {
            const strippedTopic = input.query.trim().slice(0, suffix.index).trim();
            effectiveTerms = normalizeScoutSearchTerms(strippedTopic);
            effectiveFilters = { ...filters, node: matchedMachine.host.toLowerCase() };
          }
        }
      }

      const sessions = scopeSet.has("sessions")
        ? await (async () => {
            try {
              const cutoffMs = parseScoutSearchSinceMs(effectiveFilters.since, now);
              const maxAgeSeconds = cutoffMs !== undefined
                ? Math.max(1, Math.min(365 * 86_400, Math.ceil((now - cutoffMs) / 1_000)))
                : undefined;
              const readRadar = ctx.deps.readSessionRadar
                ?? ((radarInput) => readObservedSessionRadar({ env: ctx.call().env }, radarInput));
              const baseRadarQuery = {
                ...(effectiveFilters.project ? { project: effectiveFilters.project } : {}),
                ...(effectiveFilters.state === "active" || effectiveFilters.state === "working" ? { activeOnly: true } : {}),
                ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
                limit: 50,
              };
              const targetMachines = effectiveFilters.node
                ? [effectiveFilters.node]
                : [
                    undefined,
                    ...(!isRemote && overview?.machines?.length
                      ? overview.machines
                          .filter((machine) => !machine.local && machine.reach === "answering")
                          .map((machine) => machine.host)
                      : []),
                  ];
              const outcomes = await Promise.all(
                targetMachines.map((targetHost) =>
                  readRadar({
                    ...baseRadarQuery,
                    ...(targetHost ? { on: targetHost } : {}),
                  }).then((radar) => ({ ok: true as const, radar }), () => ({ ok: false as const })),
                ),
              );
              const merged: ObservedSessionRadar["sessions"] = [];
              const seenRefs = new Set<string>();
              let anyChecked = false;
              for (const outcome of outcomes) {
                if (!outcome.ok) {
                  if (targetMachines.length > 1) radarTruncated = true;
                  continue;
                }
                const radar = outcome.radar;
                const availability = radar && typeof radar === "object" ? String(radar.availability ?? "") : "";
                if (availability !== "available" && availability !== "partial") {
                  if (targetMachines.length > 1) radarTruncated = true;
                  continue;
                }
                anyChecked = true;
                if (radar.truncated || availability === "partial") {
                  radarTruncated = true;
                }
                for (const row of radar.sessions) {
                  const ref = sessionRadarRef(row);
                  if (seenRefs.has(ref)) continue;
                  seenRefs.add(ref);
                  merged.push(row);
                }
              }
              if (!anyChecked) {
                scopeStatus.sessions = "unavailable";
                return [] as ObservedSessionRadar["sessions"];
              }
              scopeStatus.sessions = "checked";
              return merged;
            } catch {
              scopeStatus.sessions = "unavailable";
              return [] as ObservedSessionRadar["sessions"];
            }
          })()
        : ([] as ObservedSessionRadar["sessions"]);

      const hostAliasByNodeId = new Map<string, string>();
      for (const machine of overview?.machines ?? []) {
        if (machine.nodeId && machine.host) {
          hostAliasByNodeId.set(machine.nodeId, machine.host);
        }
      }

      const verifiedRemoteAgentsById = new Map<string, { agentId: string; routable: boolean }>();
      for (const candidate of candidates) {
        if (candidate.agentId) {
          verifiedRemoteAgentsById.set(candidate.agentId, {
            agentId: candidate.agentId,
            routable: candidate.routable === true && String(candidate.state ?? "").toLowerCase() !== "offline",
          });
        }
      }

      if (scopeSet.has("agents") && scopeStatus.agents === "checked") {
        let agentTotal = 0;
        for (const candidate of candidates) {
          const rawState = String(candidate.state ?? "unknown").toLowerCase();
          const state: ScoutSearchResultItem["state"] =
            rawState === "working" ? "working"
              : rawState === "active" || rawState === "available" ? "active"
                : rawState === "idle" ? "idle"
                  : rawState === "offline" ? "offline"
                    : "unknown";
          const safeProject = isRemote
            ? (candidate.projectRoot ? basename(candidate.projectRoot) : null)
            : candidate.projectRoot;
          const match = matchAndScoreSearchCandidate({
            id: candidate.agentId,
            handle: candidate.handle,
            displayName: candidate.displayName,
            selector: candidate.selector,
            node: candidate.node,
            harness: candidate.harness,
            model: candidate.model,
            project: safeProject,
            transport: candidate.transport ?? "local",
            state,
          }, effectiveTerms, effectiveFilters, now);
          if (!match.matched) continue;
          agentTotal += 1;
          results.push({
            kind: "agent",
            id: candidate.agentId,
            source: "host",
            address: isRemote
              ? `id:${candidate.agentId}`
              : (candidate.selector || candidate.label || `@${candidate.handle}`),
            displayName: candidate.displayName,
            handle: candidate.handle,
            selector: candidate.selector,
            state,
            routable: candidate.routable,
            node: candidate.node,
            harness: candidate.harness,
            model: candidate.model,
            project: safeProject,
            transport: candidate.transport ?? "local",
            matchedOn: match.matchedOn,
            score: match.score,
          });
        }
        totalByScope.agents = agentTotal;
      }

      if (scopeSet.has("hosts") && overview && scopeStatus.hosts === "checked") {
        let hostTotal = 0;
        const overviewAt = new Date(now).toISOString();
        for (const machine of overview.machines) {
          const answering = machine.reach === "answering";
          const projectPaths = answering
            ? (machine.projects?.items ?? []).map((item) => isRemote ? basename(item.root || item.name) : (item.root || item.name)).filter(Boolean)
            : [];
          const state: ScoutSearchResultItem["state"] = answering
            ? (machine.activity.working > 0 ? "working" : "active")
            : "offline";
          const lastSeenAt = answering ? overviewAt : null;
          const hostDetail = answering
            ? (isRemote
                ? `Host online. Start work with ask({ projectPath: "<abs-path-on-host>", harness: "<claude|codex|antigravity>", body: "..." })`
                : machine.startWork)
            : undefined;
          const match = matchAndScoreSearchCandidate({
            id: machine.nodeId,
            handle: machine.host,
            displayName: machine.nodeName || machine.host,
            node: machine.host,
            transport: "local",
            state,
            lastSeenAt,
            projects: projectPaths,
            detail: hostDetail,
          }, effectiveTerms, effectiveFilters, now);
          if (!match.matched) continue;
          hostTotal += 1;
          results.push({
            kind: "host",
            id: machine.nodeId,
            source: "mesh",
            address: machine.host,
            displayName: machine.nodeName || machine.host,
            state,
            routable: answering,
            node: machine.nodeId,
            ...(lastSeenAt ? { lastSeenAt } : {}),
            matchedOn: match.matchedOn,
            score: match.score,
            ...(projectPaths.length > 0 ? { projects: projectPaths.slice(0, 12) } : {}),
            ...(hostDetail ? { detail: hostDetail } : {}),
          });
        }
        totalByScope.hosts = hostTotal;
      }

      if (scopeSet.has("sessions") && scopeStatus.sessions === "checked") {
        let sessionTotal = 0;
        for (const row of sessions) {
          const ref = sessionRadarRef(row);
          const rawState = String(row.activity.state ?? "unknown").toLowerCase();
          const state: ScoutSearchResultItem["state"] =
            rawState === "working" || rawState === "waiting_for_approval" ? "working"
              : rawState === "idle" ? "idle"
                : rawState === "errored" ? "offline"
                  : "unknown";
          const agentLinks = row.links.filter((link) => link.kind === "agent" && link.id.trim()).map((link) => link.id.trim());
          const lastSeenAt = typeof row.activity.lastActivityAt === "number"
            ? new Date(row.activity.lastActivityAt).toISOString()
            : null;

          if (isRemote) {
            // Remote bridge callers receive narrow safe routing metadata only
            // (no raw headlines, titles, goals, blockers, file lists, or local cwd paths).
            const reachableLinks = agentLinks
              .map((id) => verifiedRemoteAgentsById.get(id))
              .filter((entry): entry is { agentId: string; routable: boolean } => Boolean(entry && entry.routable));
            const verifiedLink = reachableLinks.length === 1 ? reachableLinks[0] : undefined;
            const project = row.repoName?.trim() || (row.cwd?.trim() ? basename(row.cwd.trim()) : null);
            const handle = verifiedLink?.agentId ?? agentLinks[0] ?? row.agentNickname ?? row.identity.nativeSessionId;
            const displayName = project
              ? `${row.identity.harness} · ${project}`
              : `${row.identity.harness} · ${row.identity.nativeSessionId.slice(0, 12)}`;
            const routable = Boolean(verifiedLink) && state !== "offline";
            const address = routable && verifiedLink ? `id:${verifiedLink.agentId}` : null;
            const detail = routable && address
              ? `Live ${row.identity.harness} session linked to host agent ${address}. Ask directly with ask({ to: "${address}", body: "..." }).`
              : `Live observed ${row.identity.harness} session (not directly askable). Start work on this host with ask({ projectPath: "<abs-path-on-host>", harness: "${row.identity.harness}", body: "..." }).`;
            const match = matchAndScoreSearchCandidate({
              id: ref,
              handle,
              displayName,
              selector: address ?? ref,
              node: row.identity.nodeId,
              harness: row.identity.harness,
              model: row.model ?? null,
              project,
              transport: "local",
              state,
              lastSeenAt,
            }, effectiveTerms, effectiveFilters, now);
            if (!match.matched) continue;
            sessionTotal += 1;
            results.push({
              kind: "session",
              id: ref,
              source: "host",
              address,
              displayName,
              handle,
              state,
              routable,
              node: row.identity.nodeId,
              harness: row.identity.harness,
              model: row.model ?? null,
              project,
              transport: "local",
              ...(lastSeenAt ? { lastSeenAt } : {}),
              matchedOn: match.matchedOn,
              score: match.score,
              detail,
            });
            continue;
          }

          const linkedAgent = row.links.find((link) => link.kind === "agent");
          const handle = linkedAgent?.id ?? row.agentNickname ?? row.identity.nativeSessionId;
          const title = row.title || row.headline || row.goal || row.identity.nativeSessionId;
          const project = row.cwd ?? row.repoName ?? null;
          const needsForkHint =
            !linkedAgent
            && row.identity.harness === "claude"
            && (state === "working" || (row.activity.ageSeconds !== null && row.activity.ageSeconds < 600))
            && !row.delivery?.via;
          const detailParts = [
            row.repoName && row.branch ? `${row.repoName}@${row.branch}` : row.branch,
            row.headline && row.headline !== title ? row.headline : null,
            row.goal && row.goal !== title && row.goal !== row.headline ? row.goal : null,
            row.blockers?.length ? `waiting: ${row.blockers[0]}` : null,
            row.files?.length ? `files: ${row.files.slice(0, 6).join(", ")}` : null,
            needsForkHint ? `live terminal: pass session="fork" to branch without interrupting` : null,
          ].filter((part): part is string => Boolean(part));
          const detail = detailParts.length > 0 ? detailParts.join(" · ") : null;
          const hostAlias = hostAliasByNodeId.get(row.identity.nodeId);
          const searchableNode = hostAlias && hostAlias !== row.identity.nodeId
            ? `${row.identity.nodeId} ${hostAlias}`
            : row.identity.nodeId;
          const match = matchAndScoreSearchCandidate({
            id: ref,
            handle,
            displayName: title,
            selector: ref,
            node: searchableNode,
            harness: row.identity.harness,
            model: row.model ?? null,
            project,
            transport: "local",
            state,
            lastSeenAt,
            detail,
          }, effectiveTerms, effectiveFilters, now);
          if (!match.matched) continue;
          sessionTotal += 1;
          results.push({
            kind: "session",
            id: ref,
            source: "host",
            address: ref,
            displayName: title,
            handle,
            state,
            routable: state !== "offline",
            node: row.identity.nodeId,
            harness: row.identity.harness,
            model: row.model ?? null,
            project,
            transport: "local",
            lastSeenAt,
            matchedOn: match.matchedOn,
            score: match.score,
            ...(detail ? { detail } : {}),
          });
        }
        totalByScope.sessions = sessionTotal;
      }

      if (scopeSet.has("rooms") && scopeStatus.rooms === "checked") {
        let roomTotal = 0;
        for (const conv of conversations) {
          const kind = String(conv.kind ?? "").toLowerCase();
          if (kind !== "channel" && kind !== "group" && kind !== "shared") continue;
          const convId = String(conv.id ?? "").trim();
          if (!convId) continue;
          const rawTitle = typeof conv.title === "string" && conv.title.trim() ? conv.title.trim() : convId;
          const slug = rawTitle.replace(/^#+/, "").trim();
          const lastSeenAt = typeof conv.updatedAt === "number"
            ? new Date(conv.updatedAt).toISOString()
            : (typeof conv.createdAt === "number" ? new Date(conv.createdAt).toISOString() : null);
          const topic = typeof conv.topic === "string" && conv.topic.trim() ? conv.topic.trim() : null;
          const match = matchAndScoreSearchCandidate({
            id: convId,
            handle: slug,
            displayName: `#${slug}`,
            node: typeof conv.authorityNodeId === "string" ? conv.authorityNodeId : null,
            transport: "local",
            state: "active",
            lastSeenAt,
            detail: topic,
          }, effectiveTerms, effectiveFilters, now);
          if (!match.matched) continue;
          roomTotal += 1;
          results.push({
            kind: "room",
            id: convId,
            source: "host",
            address: `#${slug}`,
            displayName: `#${slug}`,
            state: "active",
            routable: true,
            node: typeof conv.authorityNodeId === "string" ? conv.authorityNodeId : null,
            transport: "local",
            lastSeenAt,
            matchedOn: match.matchedOn,
            score: match.score,
            ...(topic ? { detail: topic } : {}),
          });
        }
        totalByScope.rooms = roomTotal;
      }

      // Older brokers may omit the total. A full page then cannot prove completeness.
      const agentsTruncated = agentCandidateTotal === undefined
        ? candidates.length >= AGENT_CANDIDATE_LIMIT
        : candidates.length < agentCandidateTotal;
      const sorted = sortScoutSearchResults(results);
      const sliced = sorted.slice(0, limit);
      const requestedDegraded = scopes.some((s) => scopeStatus[s] === "error" || scopeStatus[s] === "unavailable");
      const structuredContent = {
        ...(isRemote ? {} : { currentDirectory: resolvedCurrentDirectory }),
        query: effectiveTerms,
        scopes,
        results: sliced,
        coverage: {
          scopes: scopeStatus,
          host: requestedDegraded ? "unverified" : "checked",
          truncated: sorted.length > sliced.length || radarTruncated || agentsTruncated,
          totalByScope,
        },
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "agent_search",
    {
      title: "Search Scout Agents",
      description:
        "Search registered Scout broker agent cards (and probe a named machine). Prefer `search` for unified discovery across live observed sessions, mesh hosts, rooms, and agents (e.g. \"who is working on X on <host>?\"). When the query names a machine (e.g. build-host), the result also says whether that machine answers, its projects, and the `ask` with `on` that starts fresh work there; offline agent cards do not mean the machine is down.",
      inputSchema: agentsSearchInputSchema,
      outputSchema: searchResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: createToolUiMeta(),
    },
    handleAgentsSearch,
  );

  ctx.registerTool(
    "agent_resolve",
    {
      title: "Resolve Scout Agent",
      description:
        "Resolve one exact Scout agent handle or return ambiguity details. Use this when a short handle may be ambiguous; explicit target sends can let the broker resolve in one call.",
      inputSchema: z.object({
        label: z
          .string()
          .min(1)
          .describe("Scout agent handle or selector, such as @talkie. Use harness/model/profile qualifiers only when you need a specific instance."),
        currentDirectory: z.string().optional(),
      }),
      outputSchema: resolveResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: createToolUiMeta(),
    },
    async ({ label, currentDirectory }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const resolution = await ctx.deps.resolveAgent({
        brokerUrl: ctx.deps.resolveBrokerUrl(),
        label,
        currentDirectory: resolvedCurrentDirectory,
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        label,
        kind: resolution.kind,
        candidate: resolution.candidate,
        candidates: resolution.candidates,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );
}
