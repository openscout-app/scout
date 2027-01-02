import { formatWorkCoverage } from "../../lib/work-coverage.ts";
import { cachedWithTtl, type TtlCacheEntry } from "../ttl-cache.ts";
import { readWorkPage } from "../work-read.ts";
import { channelReadFailure } from "../schemas.ts";
import {
  mcpSessionAgentId,
  resolveMcpSenderId,
  resolveScoutWebOrigin,
  buildScoutPath,
  buildScoutFollowArtifacts,
  resolveToolCurrentDirectory,
} from "../helpers.ts";
import { metadataStringValue } from "../target-text.ts";
import type { McpServerContext } from "../context.ts";
import {
  flightPermissionRequest,
  CHECKPOINT_SHOW_MEDIA_TYPE,
  scoutBrokerPaths,
  type WorkVerification,
  type WorkRunSummary,
  deriveWorkTopology,
  normalizeWorkTopologyPhase,
  supersedingFlightId,
  type WorkTopologyMember,
} from "@openscout/protocol";
import { isLoopbackProofOrigin, requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";
import { readBoardForTool } from "../tools/board-tools.ts";
import { deferred, lazyCall } from "../lazy.ts";
import { extractFlightRuntimeMetadata, isPlainObject } from "./flight-metadata.ts";
import { createBrokerEventHub } from "./events-wait.ts";
import { LedgerCards } from "./ledger-cards.ts";
import { cleanTitle } from "./ledger.ts";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import {
  deriveFlightLifecycle,
  detectBeforeAfterPairs,
  extractSafeFilePaths,
  isSafePreviewPath,
  mergeFlightTailEvents,
  registerScoutMcpApps,
  synthesizeFlightLifecycleEvents,
  truncatePrompt,
  type ScoutMcpAppFlightSummary,
  type ScoutMcpAppWorkArtifact,
  type ScoutMcpAppWorkSnapshot,
} from "../mcp-apps.ts";
import { chatListeningRequest } from "../../lib/core/chat-listening.ts";
import { basename, resolve } from "node:path";
import type { ScoutComputerClient } from "@openscout/runtime";
import type { WindowToolManager } from "../tools/window-tools.ts";

const runtimeRead = deferred(() => import("../../lib/core/runtime-read.ts"));
const readBrokerDecisions = lazyCall(() => import("../../lib/core/decisions.ts"), "readBrokerDecisions");
const readWorkLedger = lazyCall(() => import("./ledger-read.ts"), "readWorkLedger");
const cancelScoutFlight = lazyCall(() => import("../../lib/core/broker/flights.ts"), "cancelScoutFlight");
const describeScoutChannelRead = lazyCall(() => import("../../lib/core/broker/messages.ts"), "describeScoutChannelRead");
const readScoutWorkSwarm = lazyCall(() => import("../../lib/core/broker/board.ts"), "readScoutWorkSwarm");
const loadScoutBrokerContext = lazyCall(() => import("../../lib/core/broker/transport.ts"), "loadScoutBrokerContext");
const loadScoutMeshOverview = lazyCall(() => import("../../lib/core/mesh/overview.ts"), "loadScoutMeshOverview");
const readObservedSessionBrief = lazyCall(runtimeRead, "readObservedSessionBrief");
const readObservedSessionFleetRadar = lazyCall(runtimeRead, "readObservedSessionFleetRadar");
const readObservedSessionRadar = lazyCall(runtimeRead, "readObservedSessionRadar");

/** Fallback registry when a standalone test context omits `ctx.ledgerCards`. */
const fallbackLedgerCards = new LedgerCards();

/** Prompts and target nodes are fixed per invocation, not per connection. */
export function createInvocationContextReader(load: McpServerContext["deps"]["getInvocationContext"]) {
  const cache = new Map<string, TtlCacheEntry<{ prompt: string | null; targetNodeId: string | null }>>();
  const empty = { prompt: null, targetNodeId: null };
  return (brokerUrl: string, invocationId: string) =>
    cachedWithTtl(cache, invocationId, Infinity, async () => await load?.(brokerUrl, invocationId) ?? empty, false, 200)
      .catch(() => empty);
}

export function registerScoutMcpAppSurfaces(
  ctx: McpServerContext,
  surfaces: {
    computerClient: ScoutComputerClient;
    windowManager: WindowToolManager;
  },
): void {
  const { computerClient, windowManager } = surfaces;
  const configuredWebPort = ctx.configuredWebPort;
  const extraFrameDomains = [
    ctx.deps.resolveBrokerUrl(),
    ...(configuredWebPort && /^\d+$/.test(configuredWebPort)
      ? [`http://127.0.0.1:${configuredWebPort}`, `http://localhost:${configuredWebPort}`]
      : []),
  ];
  const readAppInvocationContext = createInvocationContextReader(ctx.deps.getInvocationContext);
  let appLocalNode: Promise<{ id: string | null; name: string | null; hostName: string | null }> | null = null;
  const readAppLocalNode = (brokerUrl: string) => {
    appLocalNode ??= (ctx.deps.getLocalNode?.(brokerUrl) ?? Promise.resolve(null))
      .then((node) => node ?? { id: null, name: null, hostName: null })
      .catch(() => {
        appLocalNode = null;
        return { id: null, name: null, hostName: null };
      });
    return appLocalNode;
  };

  const toAppFlightSummary = async (
    brokerUrl: string,
    flight: ScoutFlightRecord,
  ): Promise<ScoutMcpAppFlightSummary> => {
    const runtimeMeta = extractFlightRuntimeMetadata(flight);
    const [invocationContext, localNode, workTitle] = await Promise.all([
      flight.invocationId
        ? readAppInvocationContext(brokerUrl, flight.invocationId)
        : Promise.resolve({ prompt: null, targetNodeId: null }),
      readAppLocalNode(brokerUrl),
      runtimeMeta.workId
        ? ctx.deps.ledgerReads?.(brokerUrl).workTitle(runtimeMeta.workId, runtimeMeta.conversationId).catch(() => null)
        : null,
    ]);
    const targetNodeId = invocationContext.targetNodeId
      ?? metadataStringValue(flight.metadata, "targetNodeId");
    const agentHost = flight.targetAgentId?.includes(".")
      ? flight.targetAgentId.slice(flight.targetAgentId.indexOf(".") + 1)
      : null;
    const hostIsLocal = targetNodeId
      ? Boolean(localNode.id && targetNodeId === localNode.id)
      : localNode.id !== null
        && (!agentHost || [localNode.name, localNode.hostName].some((name) => name && name.toLowerCase().startsWith(agentHost.toLowerCase())));
    const follow = buildScoutFollowArtifacts({
      flight,
      flightId: flight.id,
      invocationId: flight.invocationId,
      targetAgentId: flight.targetAgentId,
      conversationId: runtimeMeta.conversationId,
      workId: runtimeMeta.workId,
      workItem: null,
    }, ctx.call().env);
    return {
      id: flight.id,
      invocationId: flight.invocationId,
      workId: runtimeMeta.workId,
      title: cleanTitle(workTitle) ?? metadataStringValue(flight.metadata, "title"),
      targetDisplayName: metadataStringValue(flight.metadata, "targetDisplayName"),
      requesterId: flight.requesterId ?? null,
      targetAgentId: flight.targetAgentId,
      sessionId: runtimeMeta.sessionId,
      harness: runtimeMeta.harness,
      state: flight.state,
      summary: flight.summary ?? null,
      output: flight.output ?? null,
      error: flight.error ?? null,
      startedAt: flight.startedAt ?? null,
      completedAt: flight.completedAt ?? null,
      lastActivityAt: runtimeMeta.lastActivityAt,
      acknowledgedAt: runtimeMeta.acknowledgedAt,
      waitingOnLabel: runtimeMeta.waitingOnLabel,
      dispatchReason: runtimeMeta.dispatchReason,
      followUrl: follow.followUrl ?? follow.links.follow ?? null,
      workUrl: follow.links.work ?? null,
      prompt: invocationContext.prompt,
      hostIsLocal,
      targetNodeId: targetNodeId ?? null,
      hostName: hostIsLocal ? (localNode.name ?? localNode.hostName ?? agentHost) : agentHost,
    };
  };

  const resolveAllowedPreviewRoots = (): string[] => {
    const rawHome = ctx.call().env.HOME?.trim();
    const homeDir = rawHome ? resolve(rawHome) : null;
    const candidatePreviewRoots = [
      ctx.call().defaultCurrentDirectory,
      homeDir ? resolve(homeDir, ".openscout", "shows") : undefined,
      homeDir ? resolve(homeDir, ".openscout", "artifacts") : undefined,
      homeDir ? resolve(homeDir, ".scout-desk", "grabs") : undefined,
      ctx.call().env.OPENSCOUT_SHOWS_DIR,
      ctx.call().env.TMPDIR,
    ];
    return candidatePreviewRoots.filter((entry): entry is string => {
      if (typeof entry !== "string" || !entry.trim()) return false;
      const normalized = resolve(entry.trim());
      if (normalized === "/" || (homeDir && normalized === homeDir)) return false;
      return true;
    });
  };

  const eventHub = !ctx.remotePrincipal
    ? createBrokerEventHub({ resolveBrokerUrl: () => ctx.deps.resolveBrokerUrl() })
    : null;

  registerScoutMcpApps(ctx.server, {
    codex: ctx.codex,
    handoffs: !ctx.remotePrincipal && ctx.toolFilter("task_handoff"),
    toolFilter: ctx.toolFilter,
    waitForEvents: eventHub ? (input, signal) => eventHub.wait(input, signal) : undefined,
    readCoordinationWork: ctx.remotePrincipal ? undefined : async input => {
      if (ctx.call().scope || !isLoopbackProofOrigin(new URL(ctx.deps.resolveBrokerUrl()))) {
        throw new Error("Work requires a local runtime.");
      }
      return readWorkPage(ctx.brokerRequest, input);
    },
    frameDomains: extraFrameDomains,
    reviewPermission: async ({ sessionId, flightId, requestId }) => {
      // A local stdio bridge has a session scope. Like openCardPage it can
      // request presentation, while decisions stay outside the MCP server.
      if (ctx.remotePrincipal || !isLoopbackProofOrigin(new URL(ctx.deps.resolveBrokerUrl()))) return false;
      const web = new URL(resolveScoutWebOrigin(ctx.call().env));
      if (!isLoopbackProofOrigin(web) || web.href !== web.origin + "/") return false;
      type Pending = { id: string; version: string; flightId: string | null; auth: boolean };
      const flight = flightId ? await ctx.deps.getFlight(ctx.deps.resolveBrokerUrl(), flightId) : null;
      const pinned = flightPermissionRequest(flight);
      if (flightId && (!pinned?.version || pinned.auth)) return false;
      const query = pinned
        ? "?id=" + encodeURIComponent(pinned.requestId)
        : requestId
          ? "?id=" + encodeURIComponent(requestId)
          : "?sessionId=" + encodeURIComponent(sessionId!);
      const { permissions } = await ctx.brokerRequest<{ permissions: Pending[] }>("/v1/permissions/pending" + query);
      const current = permissions[0];
      if (permissions.length !== 1 || !current?.id || !current.version || current.auth) return false;
      if (requestId && current.id !== requestId) return false;
      if (pinned && (current.id !== pinned.requestId || current.version !== pinned.version || current.flightId !== flightId)) return false;
      const response = await fetch(new URL("/api/operator-attention/permissions/review", web), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(12_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: current.id, version: current.version }),
      });
      return response.ok && (await response.json() as { opened?: boolean }).opened === true;
    },
    openCardPage: async (path, origin) => {
      if (ctx.remotePrincipal || !isLoopbackProofOrigin(new URL(ctx.deps.resolveBrokerUrl()))) return false;
      // Never pass an iframe-supplied URL to the OS or silently switch instances.
      const web = new URL(resolveScoutWebOrigin(ctx.call().env));
      if (!isLoopbackProofOrigin(web) || web.origin !== origin || web.href !== web.origin + "/") return false;
      const url = buildScoutPath(web.origin, path);
      return ctx.deps.openWorkPage(url).catch(() => false);
    },
    allowedPreviewRoots: resolveAllowedPreviewRoots,
    getFlight: async (flightId) => {
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      let flight = await ctx.deps.getFlight(brokerUrl, flightId);
      if (!flight) return null;
      const seen = new Set<string>([flight.id]);
      for (let hop = 0; hop < 5; hop += 1) {
        const nextId = supersedingFlightId(flight);
        if (!nextId || seen.has(nextId)) break;
        seen.add(nextId);
        const next = await ctx.deps.getFlight(brokerUrl, nextId).catch(() => null);
        if (!next) break;
        flight = next;
      }
      return toAppFlightSummary(brokerUrl, flight);
    },
    readPlan: ctx.remotePrincipal ? undefined : (rootWorkId) =>
      (ctx.deps.readWorkSwarm ?? readScoutWorkSwarm)(ctx.deps.resolveBrokerUrl(), rootWorkId),
    // The stack names other tasks of the chat and the operator's open questions, so a guest never reads it.
    readLedger: ctx.remotePrincipal ? undefined : async (request) => {
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const cards = ctx.ledgerCards ?? fallbackLedgerCards;
      const reads = ctx.deps.ledgerReads?.(brokerUrl);
      if (!reads && !request.flightId.startsWith("note:")) return null;
      return readWorkLedger({
        invocation: async (id) => await reads?.invocation(id) ?? null,
        asksFrom: async (requesterId, limit) => await reads?.asksFrom(requesterId, limit) ?? [],
        latestFlight: async (invocationId) => await reads?.latestFlight(invocationId) ?? null,
        workTitle: async (workId, conversationId) => await reads?.workTitle(workId, conversationId) ?? null,
        openQuestions: async () => await reads?.openQuestions() ?? [],
        run: async (rootWorkId) => await reads?.run(rootWorkId) ?? null,
        nativeSession: async (endpointId) => await reads?.nativeSession(endpointId) ?? null,
        steps: async (input) => await reads?.steps(input) ?? [],
        flight: (flightId) => ctx.deps.getFlight(brokerUrl, flightId),
        links: ({ flight, workId, conversationId }) => {
          const { links, followUrl } = buildScoutFollowArtifacts({
            flight, workId, conversationId, workItem: null, targetAgentId: flight.targetAgentId,
          }, ctx.call().env);
          return { workUrl: links.work ?? null, followUrl: followUrl ?? links.follow ?? null };
        },
      }, cards, request);
    },
    cancelFlight: (flightId) => cancelScoutFlight(ctx.deps.resolveBrokerUrl(), flightId),
    readFlightTail: async ({ sessionId, flightId, nodeId, limit }) => {
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      try {
        const result = await ctx.deps.readTailEvents({
          baseUrl: brokerUrl,
          limit,
          sessionId: sessionId || undefined,
          query: sessionId ? undefined : flightId,
          ...(nodeId ? { nodeId } : {}),
          transcripts: true,
        });
        return result.events.map((ev) => ({
          ts: typeof ev.ts === "number" ? ev.ts : undefined,
          kind: typeof ev.kind === "string" ? ev.kind : undefined,
          source: typeof ev.source === "string" ? ev.source : undefined,
          summary: typeof ev.summary === "string" ? ev.summary : undefined,
        }));
      } catch {
        return [];
      }
    },
    readWorkSnapshot: async ({ workId: requestedWorkId, flightId: requestedFlightId, selectedFlightId, limit }) => {
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const primaryFlightRecord = requestedFlightId
        ? await ctx.deps.getFlight(brokerUrl, requestedFlightId).catch(() => null)
        : null;
      const primarySummary = primaryFlightRecord
        ? await toAppFlightSummary(brokerUrl, primaryFlightRecord)
        : null;

      const broker = await loadScoutBrokerContext(brokerUrl).catch(() => null);
      const flightsMap = broker?.snapshot?.flights ?? {};
      const allFlights = Object.values(flightsMap) as ScoutFlightRecord[];
      const snapAny = (broker?.snapshot ?? {}) as Record<string, unknown>;
      const collabRaw = snapAny.collaborationRecords ?? snapAny.workItems ?? {};
      const collabRecords = Object.values(collabRaw as Record<string, Record<string, unknown>>);
      const workItemsById = new Map<string, Record<string, unknown>>();
      for (const rec of collabRecords) {
        if (typeof rec?.id === "string") workItemsById.set(rec.id, rec);
      }

      const initialWorkId = requestedWorkId ?? primarySummary?.workId ?? null;
      // Follow parent pointers up one hop so clicking a child flight still discovers its swarm root.
      let rootWorkId = initialWorkId;
      if (rootWorkId) {
        const currentRec = workItemsById.get(rootWorkId);
        const currentMeta = isPlainObject(currentRec?.metadata) ? currentRec.metadata : {};
        const parentRef =
          metadataStringValue(currentMeta, "rootWorkId")
          ?? metadataStringValue(currentMeta, "parentWorkId")
          ?? metadataStringValue(currentMeta, "planningTaskId");
        if (parentRef) rootWorkId = parentRef;
      }

      // Collect related work IDs (root + spawned/child items + same sweep/plan).
      const relatedWorkIds = new Set<string>();
      if (initialWorkId) relatedWorkIds.add(initialWorkId);
      if (rootWorkId) relatedWorkIds.add(rootWorkId);
      const rootRecord = rootWorkId ? workItemsById.get(rootWorkId) : undefined;
      const rootRelations = Array.isArray(rootRecord?.relations) ? rootRecord.relations : [];
      for (const rel of rootRelations) {
        if (isPlainObject(rel) && (rel.kind === "spawns" || rel.kind === "blocks") && typeof rel.targetId === "string") {
          relatedWorkIds.add(rel.targetId);
        }
      }
      if (rootWorkId) {
        for (const rec of workItemsById.values()) {
          const recId = typeof rec.id === "string" ? rec.id : null;
          if (!recId) continue;
          const recMeta = isPlainObject(rec.metadata) ? rec.metadata : {};
          const parent =
            metadataStringValue(recMeta, "rootWorkId")
            ?? metadataStringValue(recMeta, "parentWorkId")
            ?? metadataStringValue(recMeta, "planningTaskId");
          if (parent === rootWorkId) relatedWorkIds.add(recId);
        }
      }

      // Optional: discover a matching design sweep run + work_evidence artifacts (fail-open).
      type SweepListPayload = {
        sweeps?: Array<{
          run: { id: string; rootWorkId: string; state: string; connectionId?: string | null };
          params: {
            channel?: string;
            representativePage?: string;
            pages?: Array<{ pageKey: string; workId: string; route?: string; title?: string; round?: number; state?: string }>;
          };
        }>;
      };
      type SweepDetailPayload = {
        run: { id: string; rootWorkId: string; state: string };
        params: {
          channel?: string;
          brief?: string;
          representativePage?: string;
          pages?: Array<{ pageKey: string; workId: string; route?: string; title?: string; round?: number; state?: string }>;
        };
        evidence?: Array<{
          id: string;
          workId?: string | null;
          round?: number;
          kind: string;
          ref: string;
          sha256?: string;
          supersededBy?: string | null;
          createdAt?: number;
        }>;
      };

      let matchedSweep: SweepDetailPayload | null = null;
      if (relatedWorkIds.size > 0 && broker) {
        const sweepsList = await ctx.brokerRequest<SweepListPayload>("/v1/work/sweeps").catch((): SweepListPayload => ({}));
        const hit = (sweepsList.sweeps ?? []).find((item) =>
          relatedWorkIds.has(item.run.rootWorkId)
          || (item.params.pages ?? []).some((p) => relatedWorkIds.has(p.workId)),
        );
        if (hit) {
          rootWorkId = hit.run.rootWorkId;
          relatedWorkIds.add(hit.run.rootWorkId);
          for (const p of hit.params.pages ?? []) relatedWorkIds.add(p.workId);
          matchedSweep = await ctx.brokerRequest<SweepDetailPayload>(
            `/v1/work/sweeps/${encodeURIComponent(hit.run.id)}`,
          ).catch(() => null);
        }
      }

      // Collect all broker flights tied to any related work item (plus the requested primary flight).
      const matchedFlightsMap = new Map<string, ScoutFlightRecord>();
      if (primaryFlightRecord) matchedFlightsMap.set(primaryFlightRecord.id, primaryFlightRecord);
      if (relatedWorkIds.size > 0) {
        for (const f of allFlights) {
          const fm = extractFlightRuntimeMetadata(f);
          if (fm.workId && relatedWorkIds.has(fm.workId)) {
            matchedFlightsMap.set(f.id, f);
          }
        }
      }

      const members: WorkTopologyMember[] = [];
      const seenMemberWorkIds = new Set<string>();
      const allTextForFiles: string[] = [];

      for (const f of [...matchedFlightsMap.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))) {
        const fm = extractFlightRuntimeMetadata(f);
        const rec = fm.workId ? workItemsById.get(fm.workId) : undefined;
        const label =
          (typeof rec?.title === "string" && rec.title.trim())
          || f.targetAgentId?.trim()
          || f.id;
        const phase = normalizeWorkTopologyPhase(f.state);
        if (fm.workId) seenMemberWorkIds.add(fm.workId);
        if (f.summary) allTextForFiles.push(f.summary);
        if (f.output) allTextForFiles.push(f.output);
        members.push({
          flightId: f.id,
          workId: fm.workId,
          label,
          agentId: f.targetAgentId ?? null,
          harness: fm.harness,
          state: f.state,
          phase,
          terminal: phase === "completed" || phase === "failed" || phase === "cancelled",
          summary: f.summary ?? null,
          error: f.error ?? null,
          startedAt: f.startedAt ?? null,
          completedAt: f.completedAt ?? null,
          durationMs: f.startedAt ? Math.max(0, (f.completedAt ?? Date.now()) - f.startedAt) : null,
        });
      }

      // Include orchestrated panel/relay workers (including planned stages & pending synthesizer).
      let matchedWorkRun: WorkRunSummary | null = null;
      if (rootWorkId && broker) {
        matchedWorkRun = await ctx.brokerRequest<WorkRunSummary>(
          `/v1/work/runs/${encodeURIComponent(rootWorkId)}`,
        ).catch(() => null);
      }
      if (matchedWorkRun) {
        const seenFlightIds = new Set(members.map((m) => m.flightId).filter(Boolean));
        const plannedMembers = matchedWorkRun.synthesizer
          ? [...matchedWorkRun.workers, matchedWorkRun.synthesizer]
          : matchedWorkRun.workers;
        for (const worker of plannedMembers) {
          if (worker.flightId && seenFlightIds.has(worker.flightId)) continue;
          if (worker.workId && seenMemberWorkIds.has(worker.workId)) continue;
          if (worker.workId) seenMemberWorkIds.add(worker.workId);
          const phase = normalizeWorkTopologyPhase(worker.state === "planned" ? "queued" : worker.state);
          members.push({
            flightId: worker.flightId ?? null,
            workId: worker.workId ?? null,
            label: worker.label,
            agentId: worker.agentTarget ?? null,
            harness: worker.harness ?? worker.profile ?? null,
            role: worker.stageRole === "synthesizer" ? "synthesizer" : (worker.role ?? worker.stageRole),
            state: worker.state,
            phase,
            terminal: phase === "completed" || phase === "failed" || phase === "cancelled",
            summary: worker.summary ?? null,
            error: worker.error ?? null,
            startedAt: worker.startedAt ?? null,
            completedAt: worker.completedAt ?? null,
            durationMs: null,
          });
        }
      }

      // Include sweep pages that don't yet have a broker flight (e.g. gated siblings waiting on calibration).
      for (const page of matchedSweep?.params.pages ?? []) {
        if (seenMemberWorkIds.has(page.workId)) continue;
        seenMemberWorkIds.add(page.workId);
        const pagePhase = normalizeWorkTopologyPhase(page.state ?? "queued");
        members.push({
          flightId: null,
          workId: page.workId,
          label: page.title?.trim() || page.route?.trim() || page.pageKey,
          role: page.pageKey === matchedSweep?.params.representativePage ? "representative" : "sibling",
          state: page.state ?? "queued",
          phase: pagePhase,
          terminal: pagePhase === "completed" || pagePhase === "failed" || pagePhase === "cancelled",
          round: page.round ?? 1,
        });
      }

      const topology = deriveWorkTopology({
        rootWorkId,
        sweepRunId: matchedSweep?.run.id ?? null,
        boardChannel: matchedSweep?.params.channel ?? null,
        hasChildWorkItems: relatedWorkIds.size >= 2,
        members,
      });

      // Collect artifacts from work_evidence + safe file paths across all member outputs.
      const artifacts: ScoutMcpAppWorkArtifact[] = [];
      const seenPaths = new Set<string>();
      const filePaths: string[] = [];

      for (const ev of matchedSweep?.evidence ?? []) {
        if (ev.supersededBy) continue;
        const safePath = ev.ref.startsWith("/") && isSafePreviewPath(ev.ref) ? ev.ref : null;
        if (safePath && !seenPaths.has(safePath)) {
          seenPaths.add(safePath);
          filePaths.push(safePath);
        }
        artifacts.push({
          id: ev.id,
          kind: ev.kind,
          label: safePath ? basename(safePath) : ev.kind,
          path: safePath,
          ref: ev.ref,
          round: ev.round ?? null,
          sha256: ev.sha256 ?? null,
          workId: ev.workId ?? null,
          createdAt: ev.createdAt ?? null,
        });
      }

      for (const filePath of extractSafeFilePaths(allTextForFiles.join("\n"))) {
        if (seenPaths.has(filePath)) continue;
        seenPaths.add(filePath);
        filePaths.push(filePath);
        artifacts.push({
          id: `file-${filePaths.length}-${basename(filePath)}`,
          kind: /\.(png|jpe?g|webp|gif|svg)$/i.test(filePath) ? "image" : "file",
          label: basename(filePath),
          path: filePath,
          workId: rootWorkId,
        });
      }

      // Resolve live tail for the selected member flight (or primary flight).
      const tailFlightId =
        selectedFlightId
        ?? primarySummary?.id
        ?? members.find((m) => m.flightId && !m.terminal)?.flightId
        ?? members.find((m) => m.flightId)?.flightId
        ?? null;
      const tailFlightRecord =
        tailFlightId && matchedFlightsMap.has(tailFlightId)
          ? matchedFlightsMap.get(tailFlightId)!
          : tailFlightId
            ? await ctx.deps.getFlight(brokerUrl, tailFlightId).catch(() => null)
            : null;
      const tailFlightSummary = tailFlightRecord
        ? (tailFlightRecord.id === primarySummary?.id ? primarySummary : await toAppFlightSummary(brokerUrl, tailFlightRecord))
        : primarySummary;

      const nativeEvents = tailFlightId
        ? await ctx.deps.readTailEvents({
            baseUrl: brokerUrl,
            limit: limit ?? 24,
            sessionId: tailFlightSummary?.sessionId || undefined,
            query: tailFlightSummary?.sessionId ? undefined : tailFlightId,
            ...(tailFlightSummary?.hostIsLocal === false && tailFlightSummary.targetNodeId
              ? { nodeId: tailFlightSummary.targetNodeId }
              : {}),
            transcripts: true,
          }).then((res) => res.events.map((ev) => ({
            ts: typeof ev.ts === "number" ? ev.ts : undefined,
            kind: typeof ev.kind === "string" ? ev.kind : undefined,
            source: typeof ev.source === "string" ? ev.source : undefined,
            summary: typeof ev.summary === "string" ? ev.summary : undefined,
          }))).catch(() => [])
        : [];

      const activeLifecycle = deriveFlightLifecycle(tailFlightSummary, nativeEvents);
      const events = mergeFlightTailEvents(
        synthesizeFlightLifecycleEvents(tailFlightSummary, activeLifecycle),
        nativeEvents,
        limit ?? 24,
      );

      const followUrl =
        primarySummary?.followUrl
        ?? (rootWorkId ? buildScoutPath(resolveScoutWebOrigin(ctx.call().env), `/work/${encodeURIComponent(rootWorkId)}`) : null);

      const title =
        (typeof rootRecord?.title === "string" && rootRecord.title.trim())
        || matchedSweep?.params.brief?.trim()
        || primarySummary?.title
        || null;

      const workState =
        matchedWorkRun?.state
        ?? matchedSweep?.run.state
        ?? primarySummary?.state
        ?? (typeof rootRecord?.state === "string" ? rootRecord.state : "unknown");
      const workPhase = workState === "partial" ? "failed"
        : workState === "active" ? "running" : normalizeWorkTopologyPhase(workState);

      return {
        workId: rootWorkId,
        flightId: primarySummary?.id ?? tailFlightId,
        title,
        targetDisplayName: primarySummary?.targetDisplayName ?? null,
        harness: primarySummary?.harness ?? null,
        state: workState,
        phase: workPhase,
        terminal: workPhase === "completed" || workPhase === "failed" || workPhase === "cancelled",
        prompt: truncatePrompt(primarySummary?.prompt ?? matchedSweep?.params.brief ?? null),
        summary: matchedWorkRun?.coverage ? formatWorkCoverage(matchedWorkRun) : primarySummary?.summary ?? tailFlightSummary?.summary ?? null,
        coverage: matchedWorkRun?.coverage,
        output: primarySummary?.output ?? tailFlightSummary?.output ?? null,
        error: primarySummary?.error ?? tailFlightSummary?.error ?? null,
        waitingOn: primarySummary?.waitingOnLabel ?? tailFlightSummary?.waitingOnLabel ?? null,
        followUrl,
        topology,
        artifacts,
        files: filePaths,
        beforeAfterPairs: detectBeforeAfterPairs(filePaths),
        events,
        selectedFlightId: tailFlightId,
        updatedAt: Date.now(),
      } satisfies ScoutMcpAppWorkSnapshot;
    },
    listRecentFlights: async (limit) => {
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const broker = await loadScoutBrokerContext(brokerUrl).catch(() => null);
      if (!broker && ctx.deps.listFlights) {
        const listed = await ctx.deps.listFlights(brokerUrl, { limit }).catch(() => null);
        if (listed?.flights?.length) {
          return listed.flights.slice(0, limit).map((flight) => ({
            id: flight.id,
            invocationId: flight.invocationId,
            targetAgentId: flight.targetAgentId,
            state: flight.state,
            summary: flight.summary,
            output: flight.output,
            error: flight.error,
            startedAt: flight.startedAt,
            completedAt: flight.completedAt,
            metadata: flight.metadata,
          }));
        }
      }
      const flightsMap = broker?.snapshot?.flights ?? {};
      const agentsMap = (broker?.snapshot?.agents ?? {}) as unknown as Record<string, Record<string, unknown>>;
      const endpointsList = Object.values((broker?.snapshot?.endpoints ?? {}) as unknown as Record<string, Record<string, unknown>>);
      const snapAny = (broker?.snapshot ?? {}) as Record<string, unknown>;
      const invocationsMap = (snapAny.invocations ?? {}) as Record<string, Record<string, unknown>>;
      const workItemsMap = (snapAny.workItems ?? snapAny.work ?? {}) as Record<string, Record<string, unknown>>;

      const sorted = Object.values(flightsMap)
        .sort((a, b) => (b.completedAt ?? b.startedAt ?? 0) - (a.completedAt ?? a.startedAt ?? 0))
        .slice(0, limit);

      return Promise.all(
        sorted.map(async (flight) => {
          const meta = (flight.metadata ?? {}) as Record<string, unknown>;
          const runtimeMeta = extractFlightRuntimeMetadata(flight);
          const workId = runtimeMeta.workId;
          const inv = flight.invocationId ? invocationsMap[flight.invocationId] : undefined;
          const workItem = workId ? workItemsMap[workId] : undefined;
          let prompt: string | null =
            typeof inv?.task === "string" && inv.task.trim()
              ? inv.task.trim()
              : (typeof meta.prompt === "string" && meta.prompt.trim() ? meta.prompt.trim() : null);
          if (!prompt && flight.invocationId) {
            const ctx = await readAppInvocationContext(brokerUrl, flight.invocationId).catch(() => ({ prompt: null, targetNodeId: null }));
            prompt = ctx.prompt;
          }
          const agent = flight.targetAgentId ? agentsMap[flight.targetAgentId] : undefined;
          const endpoint = endpointsList.find((e) => e.agentId === flight.targetAgentId);
          const harness =
            runtimeMeta.harness ||
            (typeof endpoint?.harness === "string" && endpoint.harness) ||
            (typeof agent?.harness === "string" && agent.harness) ||
            (typeof (inv?.metadata as Record<string, unknown> | undefined)?.harness === "string"
              ? String((inv?.metadata as Record<string, unknown>).harness)
              : null);
          const project =
            (typeof meta.project === "string" && meta.project) ||
            (typeof agent?.project === "string" && agent.project) ||
            (typeof endpoint?.cwd === "string" && endpoint.cwd ? basename(endpoint.cwd) : null);
          const workTitle =
            (typeof workItem?.title === "string" && workItem.title.trim()) ||
            (typeof meta.title === "string" && meta.title.trim()) ||
            (prompt ? prompt.split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 120) ?? null : null);
          const follow = buildScoutFollowArtifacts({
            flight,
            flightId: flight.id,
            invocationId: flight.invocationId,
            targetAgentId: flight.targetAgentId,
            conversationId: runtimeMeta.conversationId,
            workItem: workId ? { id: workId } as any : null,
          }, ctx.call().env);
          return {
            id: flight.id,
            invocationId: flight.invocationId,
            workId,
            targetAgentId: flight.targetAgentId,
            sessionId: runtimeMeta.sessionId,
            harness,
            project,
            title: workTitle,
            prompt,
            state: flight.state,
            summary: flight.summary ?? null,
            output: flight.output ?? null,
            error: flight.error ?? null,
            startedAt: flight.startedAt ?? null,
            completedAt: flight.completedAt ?? null,
            lastActivityAt: runtimeMeta.lastActivityAt,
            acknowledgedAt: runtimeMeta.acknowledgedAt,
            waitingOnLabel: runtimeMeta.waitingOnLabel,
            dispatchReason: runtimeMeta.dispatchReason,
            followUrl: follow.followUrl ?? follow.links.follow ?? null,
            workUrl: follow.links.work ?? null,
          };
        }),
      );
    },
    listShows: async (limit) => {
      type ShowsPayload = { shows?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> };
      const payload: ShowsPayload = await ctx.brokerRequest<ShowsPayload>(
        `/v1/shows?limit=${encodeURIComponent(String(limit))}`,
      ).catch((): ShowsPayload => ({ shows: [] }));
      const list: Array<Record<string, unknown>> = Array.isArray(payload.shows)
        ? payload.shows
        : (Array.isArray(payload.items) ? payload.items : []);
      return list.slice(0, limit).map((item: Record<string, unknown>) => {
        const rawPaths = Array.isArray(item.paths)
          ? item.paths.filter((p: unknown): p is string => typeof p === "string")
          : (typeof item.path === "string" ? [item.path] : []);
        return {
          id: String(item.id ?? item.showId ?? "show"),
          title: typeof item.title === "string" ? item.title : undefined,
          caption: typeof item.caption === "string" ? item.caption : undefined,
          url: typeof item.url === "string" ? item.url : undefined,
          paths: rawPaths,
          questions: Array.isArray(item.questions)
            ? item.questions.filter((q: unknown): q is string => typeof q === "string")
            : undefined,
          audience: typeof item.audience === "string" ? item.audience : undefined,
          createdAt: typeof item.createdAt === "number" ? item.createdAt : undefined,
          author: typeof item.author === "string" ? item.author : undefined,
        };
      });
    },
    readRadar: async ({ mode, on, limit }) => {
      const cap = limit ?? 20;
      if (mode === "hosts") {
        const load = ctx.deps.loadMeshOverview ?? ((machine?: string) => loadScoutMeshOverview(machine ? { machine } : {}));
        const overview = await load(on?.trim() || undefined).catch(() => null);
        return { mode: "hosts", ...(overview ? (overview as unknown as Record<string, unknown>) : { machines: [] }) };
      }
      if (mode === "fleet") {
        const fleet = await (ctx.deps.readSessionFleetRadar ?? ((input) => readObservedSessionFleetRadar({ env: ctx.call().env }, input)))({
          limit: cap,
        });
        const hosts = await (ctx.deps.loadMeshOverview ?? (() => loadScoutMeshOverview({})))().catch(() => null);
        return {
          mode: "fleet",
          ...(fleet ? (fleet as unknown as Record<string, unknown>) : {}),
          ...(hosts ? { machines: (hosts as any).machines ?? [] } : {}),
        };
      }
      const radar = await (ctx.deps.readSessionRadar ?? ((input) => readObservedSessionRadar({ env: ctx.call().env }, input)))({
        ...(on ? { on } : {}),
        limit: cap,
      });
      const hosts = await (ctx.deps.loadMeshOverview ?? (() => loadScoutMeshOverview({})))().catch(() => null);
      return {
        mode: "local",
        ...(radar ? (radar as unknown as Record<string, unknown>) : { sessions: [] }),
        ...(hosts ? { machines: (hosts as any).machines ?? [] } : {}),
      };
    },
    peekSession: async ({ ref, on }) => {
      const brief = await (ctx.deps.readSessionBrief ?? ((input) => readObservedSessionBrief({ env: ctx.call().env }, input)))({
        ref,
        ...(on ? { on } : {}),
      });
      return brief as unknown as Record<string, unknown>;
    },
    readRooms: async ({ view, channel, roomId, limit, since }) => {
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const cap = limit ?? 30;
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(undefined, ctx.call().defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(ctx.deps, undefined, resolvedCurrentDirectory, ctx.call().env)
        .catch(() => mcpSessionAgentId(resolvedCurrentDirectory, ctx.call().env));
      if (view === "room" && roomId) {
        const roomData = await ctx.brokerRequest<Record<string, unknown>>(
          `/v1/rooms/${encodeURIComponent(roomId)}/messages?limit=${encodeURIComponent(String(cap))}`,
        ).catch(() => ({ messages: [] }));
        return { view: "room", roomId, senderId: resolvedSenderId, ...roomData };
      }
      if (view === "channel") {
        const target = await describeScoutChannelRead(channel);
        const base = { view: "channel", ...target, senderId: resolvedSenderId };
        try {
          const messages = await ctx.deps.loadMessages({
            channel: target.channel,
            since,
            limit: cap,
            baseUrl: brokerUrl,
          });
          return { ...base, ok: true, messages };
        } catch {
          return { ...base, ok: false, messages: [], detail: channelReadFailure };
        }
      }
      if (view === "feed") {
        const feed = await ctx.deps.readBrokerFeed({
          agentId: resolvedSenderId,
          since: null,
          limit: cap,
          includeAcknowledged: false,
          baseUrl: brokerUrl,
        }).catch(() => null);
        return { view: "feed", ...(feed ?? { agentId: resolvedSenderId, items: [], counts: { items: 0 } }) };
      }
      if (view === "chat") {
        const status = await chatListeningRequest({ env: ctx.call().env }, "status", { agentId: resolvedSenderId }).catch(() => ({ subscriptions: [] }));
        return { view: "chat_status", agentId: resolvedSenderId, ...(status && typeof status === "object" ? (status as Record<string, unknown>) : {}) };
      }
      const [inbox, shared, chatStatus] = await Promise.all([
        ctx.deps.loadMessages({ participantId: resolvedSenderId, inboxOnly: true, limit: cap, baseUrl: brokerUrl }).catch(() => []),
        ctx.deps.loadMessages({ channel: channel?.trim() || "shared", limit: Math.min(cap, 20), baseUrl: brokerUrl }).catch(() => []),
        chatListeningRequest({ env: ctx.call().env }, "status", { agentId: resolvedSenderId }).catch(() => null),
      ]);
      return {
        view: "inbox",
        senderId: resolvedSenderId,
        channel: channel?.trim() || "shared",
        messages: inbox,
        sharedMessages: shared,
        chatStatus,
      };
    },
    replyRoom: async ({ channel, roomId, body, replyTo }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(undefined, ctx.call().defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(ctx.deps, undefined, resolvedCurrentDirectory, ctx.call().env)
        .catch(() => mcpSessionAgentId(resolvedCurrentDirectory, ctx.call().env));
      if (roomId) {
        try {
          // The rooms.say operation route; it attributes the session's agent id.
          const res = await ctx.brokerRequest<Record<string, unknown>>("/v1/rooms/messages", {
            method: "POST",
            body: JSON.stringify({ room: roomId, body, actorId: resolvedSenderId, ...(replyTo ? { replyToMessageId: replyTo } : {}) }),
          });
          return { ok: true, roomId, ...res };
        } catch (error) {
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
      }
      try {
        const res = await ctx.brokerRequest<Record<string, unknown>>("/v1/messages", {
          method: "POST",
          body: JSON.stringify({
            senderId: resolvedSenderId,
            channel: channel?.trim() || "shared",
            body,
            ...(replyTo ? { replyToMessageId: replyTo } : {}),
          }),
        });
        return { ok: true, channel: channel?.trim() || "shared", ...res };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },
    readViewport: async ({ includeWindows }) => {
      const [status, driveStatus, desktop] = await Promise.all([
        computerClient.status().catch(() => ({ available: false })),
        computerClient.driveStatus().catch(() => ({ connected: false, leases: [] })),
        includeWindows !== false
          ? windowManager.desktop().catch(() => ({ windows: [], displays: [] }))
          : Promise.resolve({ windows: [], displays: [] }),
      ]);
      return {
        ok: true,
        kind: "viewport_snapshot",
        status,
        driveStatus,
        windows: (desktop as any).windows ?? [],
        displays: (desktop as any).displays ?? [],
      };
    },
    controlViewport: async ({ action, leaseId, screenId, summary }) => {
      if (action === "undo_wm") {
        try {
          const res = await windowManager.undo();
          return { ok: true, action, detail: "Restored previous window arrangement.", result: res };
        } catch (error) {
          return { ok: false, action, detail: error instanceof Error ? error.message : String(error) };
        }
      }
      if (action === "pip") {
        const receipt = await computerClient.layerPip({ leaseId, screenId });
        return { ok: receipt.ok, action, detail: receipt.ok ? "Agent Layer viewer shown." : (receipt.error ?? "Could not show PiP."), receipt };
      }
      if (action === "release") {
        let targetLeaseId = leaseId;
        if (!targetLeaseId) {
          const ds = await computerClient.driveStatus().catch(() => null) as any;
          targetLeaseId = ds?.active?.leaseId ?? ds?.activeLease?.id ?? ds?.leases?.find((l: any) => l.active || l.state === "active")?.leaseId;
        }
        if (!targetLeaseId) {
          return { ok: false, action, detail: "No active drive lease to release." };
        }
        const receipt = await computerClient.driveRelease({ leaseId: targetLeaseId, outcome: "cancelled", summary: summary ?? "Released from Scout MCP panel" });
        return { ok: receipt.ok, action, detail: receipt.ok ? `Released drive lease ${targetLeaseId}.` : (receipt.error ?? "Release failed."), receipt };
      }
      return { ok: false, action, detail: "Unsupported viewport action." };
    },
    readDecisions: async ({ all }) => {
      const read = ctx.deps.readDecisions ?? readBrokerDecisions;
      const result = await read({ ...(all ? { all } : {}) }).catch(() => ({ decisions: [] }));
      return result as unknown as Record<string, unknown>;
    },
    readAttention: async () => {
      const [radar, decisions] = await Promise.all([
        (ctx.deps.readSessionRadar ?? ((input) => readObservedSessionRadar({ env: ctx.call().env }, input)))({ activeOnly: true, limit: 100 }).catch(() => null),
        (ctx.deps.readDecisions ?? readBrokerDecisions)({}).catch(() => null),
      ]);
      const states = radar?.sessions.map((row) => row.activity.state) ?? null;
      const open = decisions && "decisions" in decisions ? decisions.decisions.length : null;
      return {
        needsYou: states ? states.filter((state) => state === "waiting_for_approval").length : null,
        working: states ? states.filter((state) => state === "working").length : null,
        decisions: open,
      };
    },
    readBoard: input => readBoardForTool(ctx.boardReadDeps, input),
    readWorkVerification: ctx.remotePrincipal ? undefined : async ({ workId, checkpointId }) => {
      if (!isLoopbackProofOrigin(new URL(ctx.deps.resolveBrokerUrl()))) return null;
      const query = new URLSearchParams({ workId });
      if (checkpointId) query.set("checkpointId", checkpointId);
      return ctx.brokerRequest<WorkVerification>(scoutBrokerPaths.v1.workCheckpoint + "?" + query);
    },
    // Reading a Show still requires the apps group, even where local work checks are available.
    readCheckpointReview: !ctx.toolFilter("artifact_view") ? undefined : async ({ showId }) => {
      const baseUrl = ctx.deps.resolveBrokerUrl();
      const socketPath = resolveBrokerSocketPathForBaseUrl(baseUrl);
      const detail = await requestScoutBrokerJson<{
        show?: { id?: string; kind?: string; mediaType?: string; title?: string; caption?: string };
      }>(
        baseUrl,
        `/v1/shows/${encodeURIComponent(showId)}`,
        { socketPath, signal: AbortSignal.timeout(5_000) },
      ).catch(() => null);
      const show = detail?.show;
      if (!show || show.mediaType !== CHECKPOINT_SHOW_MEDIA_TYPE) return null;
      const bytesUrl = new URL(`/v1/shows/${encodeURIComponent(showId)}/bytes`, baseUrl);
      const response = await fetch(bytesUrl, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        ...(socketPath ? { unix: socketPath } : {}),
      } as RequestInit).catch(() => null);
      if (!response || !response.ok) return null;
      const text = await response.text().catch(() => "");
      if (!text || Buffer.byteLength(text, "utf8") > 64 * 1024) return null;
      let checkpoint: unknown;
      try {
        checkpoint = JSON.parse(text);
      } catch {
        return null;
      }
      return {
        checkpoint,
        review: {
          id: show.id || showId,
          outcome: "completed",
        },
      };
    },
  });
}
