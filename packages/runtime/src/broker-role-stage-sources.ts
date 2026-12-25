/** Reads broker records into the facet rows that role stages match against. */
import { basename } from "node:path";
import type { createSessionRadarRead } from "./broker-session-brief-read.js";
import { createAgentRepoSlugResolver } from "./agent-repo-slugs.js";
import type { createBrokerRoleStageRoutes } from "./broker-role-stage-routes.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";
import type { BrokerHttpRouterDeps } from "./broker-http-router-deps.js";

export function createRoleStageSources(
  deps: BrokerHttpRouterDeps,
  readSessionRadar: ReturnType<typeof createSessionRadarRead>,
): Parameters<typeof createBrokerRoleStageRoutes>[0] {
  const { nodeId, runtime } = deps;
  return {
    resolveContextDirs: () => {
      const snap = runtime.peek ? runtime.peek() : (runtime.snapshot() as RuntimeSnapshot);
      const dirs = new Set<string>();
      for (const ep of Object.values(snap.endpoints ?? {})) {
        if (typeof ep.projectRoot === "string" && ep.projectRoot.trim()) dirs.add(ep.projectRoot.trim());
        else if (typeof ep.cwd === "string" && ep.cwd.trim()) dirs.add(ep.cwd.trim());
      }
      return Array.from(dirs);
    },
    readRadar: async () => {
      const res = await readSessionRadar(new URL("http://local/v1/observed-sessions/radar?limit=100"));
      return res.status === 200 ? (res.body as import("@openscout/protocol").ObservedSessionRadar) : null;
    },
    readWorkItems: async () => {
      const snap = (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
      const records = Object.values(snap.collaborationRecords ?? {});
      const out: import("./scope-facets.js").RawWorkItemForFacets[] = [];
      const resolveAgentRepoSlug = createAgentRepoSlugResolver(snap);
      for (const record of records) {
        if (record.kind !== "work_item") continue;
        const meta = (record.metadata ?? {}) as Record<string, unknown>;
        const ext = record.externalContext;
        const projectRoot = typeof meta.projectRoot === "string" && meta.projectRoot.trim()
          ? meta.projectRoot.trim()
          : typeof meta.cwd === "string" && meta.cwd.trim()
            ? meta.cwd.trim()
            : null;
        const repoSlug =
          (projectRoot ? basename(projectRoot) : null) ??
          (typeof ext?.source?.projectId === "string" && ext.source.projectId.trim() ? ext.source.projectId.trim() : null) ??
          resolveAgentRepoSlug(record.ownerId ?? record.requestedById ?? null);
        const waitingOn = record.waitingOn
          ? record.waitingOn.label || record.waitingOn.kind || null
          : null;
        const progressLabel = record.progress
          ? record.progress.summary ||
            record.progress.checkpoint ||
            (typeof record.progress.percent === "number"
              ? `${record.progress.percent}%`
              : typeof record.progress.completedSteps === "number" && typeof record.progress.totalSteps === "number"
                ? `${record.progress.completedSteps}/${record.progress.totalSteps}`
                : null)
          : null;
        out.push({
          id: record.id,
          title: record.title || "Untitled work item",
          state: record.state,
          acceptanceState: record.acceptanceState ?? null,
          ownerId: record.ownerId ?? null,
          requestedById: record.requestedById ?? null,
          parentId: record.parentId ?? null,
          conversationId: record.conversationId ?? null,
          summary: record.summary ?? null,
          waitingOn,
          progressLabel,
          sourceAdapter: ext?.source?.adapterId ?? null,
          boardTitle: ext?.board?.title ?? null,
          url: ext?.source?.url ?? null,
          repoSlug,
          hostId: nodeId,
          labels: Array.isArray(record.labels) ? record.labels : [],
          updatedAt: record.updatedAt ?? record.createdAt,
        });
      }
      return out;
    },
    readFlights: async () => {
      const snap = (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
      const flights = Object.values(snap.flights ?? {});
      const out: import("./scope-facets.js").RawFlightForFacets[] = [];
      const resolveAgentRepoSlug = createAgentRepoSlugResolver(snap);
      for (const flight of flights) {
        const meta = (flight.metadata ?? {}) as Record<string, unknown>;
        const projectRoot = typeof meta.projectRoot === "string" && meta.projectRoot.trim()
          ? meta.projectRoot.trim()
          : typeof meta.cwd === "string" && meta.cwd.trim()
            ? meta.cwd.trim()
            : null;
        const repoSlug =
          (projectRoot ? basename(projectRoot) : null) ??
          resolveAgentRepoSlug(flight.targetAgentId);
        const waitingOn = flight.waitingOn?.summary ?? null;
        const updatedAt = flight.completedAt ?? flight.startedAt ?? 0;
        out.push({
          id: flight.id,
          invocationId: flight.invocationId,
          requesterId: flight.requesterId,
          targetAgentId: flight.targetAgentId,
          state: flight.state,
          summary: flight.summary ?? null,
          waitingOn,
          error: flight.error ?? null,
          sessionId: flight.sessionId ?? null,
          repoSlug,
          hostId: nodeId,
          labels: Array.isArray(flight.labels) ? flight.labels : [],
          startedAt: flight.startedAt ?? null,
          completedAt: flight.completedAt ?? null,
          updatedAt,
        });
      }
      return out;
    },
    readConversations: async () => {
      const snap = (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
      const conversations = Object.values(snap.conversations ?? {});
      const allMessages = Object.values(snap.messages ?? {});
      const byConversation = new Map<string, typeof allMessages>();
      for (const msg of allMessages) {
        const list = byConversation.get(msg.conversationId);
        if (list) list.push(msg);
        else byConversation.set(msg.conversationId, [msg]);
      }

      const out: import("./scope-facets.js").RawConversationForFacets[] = [];
      const resolveAgentRepoSlug = createAgentRepoSlugResolver(snap);
      const seenIds = new Set<string>();
      for (const conv of conversations) {
        const msgs = (byConversation.get(conv.id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
        if (msgs.length === 0 && conv.kind === "direct") continue;
        const recent = msgs.slice(-5).map((m) => ({
          id: m.id,
          actorId: m.actorId,
          body: (m.body ?? "").slice(0, 280),
          createdAt: m.createdAt,
        }));
        const last = msgs[msgs.length - 1];
        const meta = (conv.metadata ?? {}) as Record<string, unknown>;
        const isVercelBoard =
          meta.source === "vercel-board" ||
          typeof meta.vercelBoardChannel === "string" ||
          typeof meta.boardConnectionId === "string";
        const projectRoot = typeof meta.projectRoot === "string" && meta.projectRoot.trim() ? meta.projectRoot.trim() : null;
        const firstAgentParticipant = conv.participantIds.find((pid) => Boolean(snap.agents?.[pid]));
        const repoSlug =
          (projectRoot ? basename(projectRoot) : null) ??
          resolveAgentRepoSlug(firstAgentParticipant ?? last?.actorId ?? null);

        seenIds.add(conv.id);
        out.push({
          id: conv.id,
          title: conv.title || conv.id,
          conversationKind: isVercelBoard ? "vercel_board" : conv.kind,
          sourceAdapter: isVercelBoard ? "vercel-board" : null,
          participants: conv.participantIds,
          messageCount: msgs.length,
          lastSpeakerId: last?.actorId ?? null,
          lastMessageId: last?.id ?? null,
          lastMessagePreview: last?.body ? last.body.slice(0, 240) : null,
          recentMessages: recent,
          repoSlug,
          hostId: conv.authorityNodeId || nodeId,
          updatedAt: last?.createdAt ?? 0,
        });
      }

      // Also include mirrored Vercel Board channels when connected and not already represented as a Scout room.
      if (deps.vercelBoardService) {
        try {
          const statuses = await deps.vercelBoardService.status();
          for (const conn of statuses) {
            const channels = Array.isArray(conn.mirror) ? conn.mirror : [];
            for (const ch of channels) {
              const roomKey = `vercel-board:${conn.id}:${ch.channel}`;
              if (seenIds.has(roomKey)) continue;
              const boardMessages = await deps.vercelBoardService
                .messages({ connectionId: conn.id, channel: ch.channel, limit: 5 })
                .catch(() => null);
              if (!boardMessages) continue;
              if (boardMessages.conversationId && seenIds.has(boardMessages.conversationId)) continue;
              const msgs = boardMessages.messages ?? [];
              const last = msgs[msgs.length - 1];
              const actorOf = (m: (typeof msgs)[number]): string =>
                m.by?.scoutActorId || m.by?.actor || "board";
              const participants = Array.from(
                new Set(msgs.map(actorOf).filter((a): a is string => a.length > 0)),
              );
              out.push({
                id: boardMessages.conversationId || roomKey,
                title: `#${ch.channel} (Vercel Board)`,
                conversationKind: "vercel_board",
                sourceAdapter: "vercel-board",
                participants,
                messageCount: msgs.length,
                lastSpeakerId: last ? actorOf(last) : null,
                lastMessageId: last?.id ?? null,
                lastMessagePreview: last?.text ? last.text.slice(0, 240) : null,
                recentMessages: msgs.slice(-5).map((m) => ({
                  id: m.id,
                  actorId: actorOf(m),
                  body: (m.text ?? "").slice(0, 280),
                  createdAt: typeof m.createdAt === "number" ? m.createdAt : 0,
                })),
                repoSlug: null,
                hostId: nodeId,
                updatedAt: typeof last?.createdAt === "number" ? last.createdAt : conn.lastGoodReadAt ?? 0,
              });
            }
          }
        } catch {
          // Vercel Board mirror is optional; never block role stage reads.
        }
      }

      return out;
    },
    readApprovals: async () => {
      const snap = (runtime.peek ? runtime.peek() : runtime.snapshot()) as RuntimeSnapshot;
      const records = Object.values(snap.collaborationRecords ?? {});
      const out: import("./scope-facets.js").RawApprovalForFacets[] = [];
      for (const record of records) {
        if (record.kind !== "question" || record.state !== "open") continue;
        const meta = (record.metadata ?? {}) as Record<string, unknown>;
        const perm = (meta.permissionRequest ?? null) as Record<string, unknown> | null;
        const projectRoot = typeof perm?.projectRoot === "string" && perm.projectRoot.trim() ? perm.projectRoot.trim() : null;
        const verdict = (meta.permissionVerdict ?? null) as Record<string, unknown> | null;
        const risk = verdict?.risk === "one_way" || verdict?.risk === "two_way" ? verdict.risk : null;
        out.push({
          id: record.id,
          title: record.title || "Approval request",
          agentId: record.askedById ?? record.createdById ?? null,
          conversationId: record.conversationId ?? null,
          repoSlug: projectRoot ? basename(projectRoot) : null,
          status: record.state,
          risk,
          summary: record.summary ?? null,
          hostId: nodeId,
          updatedAt: record.updatedAt ?? record.createdAt,
        });
      }
      return out;
    },
    ...(deps.shows?.store ? {
      readShows: async () => {
        const shows = await deps.shows!.store!.listAll();
        return shows.map((show) => ({
          id: show.id,
          title: show.title || show.sourcePath || show.id,
          agentId: show.agentId ?? null,
          repoSlug: show.projectRoot ? basename(show.projectRoot) : null,
          hostId: show.nodeId || nodeId,
          paths: show.sourcePath ? [show.sourcePath] : [],
          mediaType: show.mediaType ?? null,
          caption: show.caption ?? null,
          packetId: show.packetId ?? null,
          sha256: show.sha256 ?? null,
          createdAt: show.createdAt,
        }));
      },
    } : {}),
  };
}
