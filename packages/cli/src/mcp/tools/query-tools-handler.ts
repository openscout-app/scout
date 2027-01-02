import { resolveMcpSenderId, parseScoutReplyContextFromEnv, createPlainTextContent } from "../helpers.ts";
import type { McpServerContext } from "../context.ts";
import {
  projectFlightBriefSummary,
  NORMALIZED_SESSION_LIMITS,
  normalizedSessionJsonSchemas,
  ORCHESTRATION_ROLE_IDS,
  SessionRawRefSchema,
} from "@openscout/protocol";
import {
  isLoopbackProofOrigin,
  requestScoutBrokerJson,
  ScoutBrokerHttpError,
  type BrokerBriefPayload,
} from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";
import { detectCodingAgentHost } from "@openscout/runtime/coding-agent-host";
import * as z from "zod/v4";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import { resolveRadarProjectFilter } from "../../lib/core/radar-filters.ts";
import type { ReadObservedSessionRadarOptions } from "../../lib/core/runtime-read.ts";
import { resolveExplicitSessionId } from "../../lib/session-env.ts";
import { deferred, lazyCall, lazyClient } from "../lazy.ts";
import {
  addressListQueryInputSchema,
  addressPreviewGrantQueryInputSchema,
  addressPreviewSetQueryInputSchema,
  addressPreviewUngrantQueryInputSchema,
  addressPreviewUnlistQueryInputSchema,
} from "../address-inputs.ts";
import {
  createToolUseQueryOperations,
  describeScoutQueryApi,
  runScoutQuery,
  ScoutQueryOperationError,
  type ScoutQueryDescribeSection,
  type ScoutQueryOperation,
} from "../code-mode.ts";

const addressServiceModule = deferred(() => import("../address-service.ts"));
const runtimeRead = deferred(() => import("../../lib/core/runtime-read.ts"));
const providersService = deferred(() => import("../../lib/core/providers/providers-service.ts"));
const detectRexBlockHarness = lazyCall(() => import("../runtime-tools.ts"), "detectRexBlockHarness");
const readNormalizedSession = lazyCall(runtimeRead, "readNormalizedSession");
const readObservedSessionRadar = lazyCall(runtimeRead, "readObservedSessionRadar");
const readSessionRawSlice = lazyCall(runtimeRead, "readSessionRawSlice");
const readProvidersAdvice = lazyCall(providersService, "readProvidersAdvice");
const readProvidersSnapshot = lazyCall(providersService, "readProvidersSnapshot");
const readProviderUsage = lazyCall(() => import("../../lib/core/providers/read-usage.ts"), "readProviderUsage");

export async function handleScoutQueryTool(
  serverCtx: McpServerContext,
  args: { code?: string; describe?: ScoutQueryDescribeSection; timeoutMs?: number },
) {
  const { code, describe, timeoutMs } = args;
  type ScoutQueryRequestContext = {
    sessionCwd: string;
    requestEnv: NodeJS.ProcessEnv;
    brokerUrl: string;
    explicitAgentId: string | null;
    explicitSessionId: string | null;
    resolveSenderId: () => Promise<string>;
    signal?: AbortSignal;
  };

  function resolveExplicitQueryAgentId(sourceEnv: NodeJS.ProcessEnv): string | null {
    const replyContext = parseScoutReplyContextFromEnv(sourceEnv);
    return (
      replyContext?.toAgentId?.trim()
      || sourceEnv.OPENSCOUT_AGENT?.trim()
      || null
    );
  }

  function buildScoutQueryOperations(ctx: ScoutQueryRequestContext): ScoutQueryOperation<any, any>[] {
    const ops: ScoutQueryOperation<any, any>[] = [];
    const {
      sessionCwd,
      requestEnv,
      brokerUrl,
      explicitAgentId,
      explicitSessionId,
      resolveSenderId,
      signal,
    } = ctx;
    const readProviderUsageSnapshot = serverCtx.deps.readProviderUsage ?? ((readOpts: { refresh?: boolean }) =>
      readProviderUsage(
        {
          cwd: sessionCwd,
          env: brokerUrl ? { ...requestEnv, OPENSCOUT_BROKER_URL: brokerUrl } : requestEnv,
        } as Parameters<typeof readProviderUsage>[0],
        {
          refresh: readOpts.refresh ?? false,
          ...(signal ? { signal } : {}),
        },
      )
    );
    const addressService = lazyClient(async () =>
      (await addressServiceModule()).createAddressQueryService(serverCtx.deps.addressServiceDeps));

    if (!serverCtx.remotePrincipal && serverCtx.queryGrantFilter("whoami")) {
      ops.push({
        id: "whoami",
        section: "core",
        methodName: "whoami",
        methodDts:
          "/** Session-pinned local Scout identity, detected harness, workspace, and broker URL (local-only; never probes remote hosts). */\n  whoami(): Promise<{ brokerUrl: string; defaultSenderId: string; currentDirectory: string; explicitAgentId: string | null; explicitSessionId: string | null; harness?: string; harnessSignal?: string }>;",
        inputSchema: z.object({}).strict().optional(),
        execute: async () => {
          const { OPENSCOUT_AGENT: _agent, OPENSCOUT_MANAGED_AGENT: _managed, ...harnessEnv } = requestEnv;
          let detectedHost = detectCodingAgentHost(harnessEnv) ?? detectCodingAgentHost(requestEnv);
          const [resolvedSenderId, rexHost] = await Promise.all([
            resolveSenderId(),
            (!detectedHost || detectedHost.harness === "scout") && requestEnv.REX_BLOCK?.trim()
              ? detectRexBlockHarness(requestEnv).catch(() => null)
              : Promise.resolve(null),
          ]);
          if (rexHost) detectedHost = rexHost;
          return {
            brokerUrl,
            defaultSenderId: resolvedSenderId,
            currentDirectory: sessionCwd,
            explicitAgentId,
            explicitSessionId,
            ...(detectedHost ? { harness: detectedHost.harness, harnessSignal: detectedHost.signal } : {}),
          };
        },
      });
    }

    if (serverCtx.queryGrantFilter("agents")) {
      ops.push({
        id: "agents",
        section: "core",
        methodName: "agents",
        methodDts:
          "/** Search local broker/discovered Scout agent metadata candidates (local-only; never performs remote mesh lookups). */\n  agents(opts?: { query?: string; limit?: number }): Promise<{ candidates: Array<{ agentId: string; label: string; displayName: string; handle: string | null; selector: string | null; state: string; registrationKind: string; routable: boolean; harness: string | null; model: string | null; workspace: string | null; node: string | null }>; total: number }>;",
        inputSchema: z.object({
          query: z.string().trim().min(1).max(200).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }).strict().optional(),
        execute: async (opts) => {
          const candidates = await serverCtx.deps.searchAgents({
            ...(opts?.query ? { query: opts.query } : {}),
            currentDirectory: sessionCwd,
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
            brokerUrl,
            ...(signal ? { signal } : {}),
          } as Parameters<typeof serverCtx.deps.searchAgents>[0]);
          const list = Array.isArray(candidates)
            ? candidates.map((c) => ({
              agentId: c.agentId,
              label: c.label,
              displayName: c.displayName,
              handle: c.handle ?? null,
              selector: c.selector ?? null,
              state: c.state,
              registrationKind: c.registrationKind,
              routable: Boolean(c.routable),
              harness: c.harness ?? null,
              model: c.model ?? null,
              workspace: c.workspace ?? null,
              node: c.node ?? null,
            }))
            : [];
          return { candidates: list, total: list.length };
        },
      });
    }

    if (serverCtx.queryGrantFilter("sessions")) {
      ops.push({
        id: "sessions",
        section: "core",
        methodName: "sessions",
        methodDts:
          "/** Local observed harness session metadata only (no remote hosts, no transcript/headline bodies). */\n  sessions(opts?: { activeOnly?: boolean; project?: string; limit?: number }): Promise<{ nodeId: string | null; scannedAt: number | null; totalMatched: number; truncated: boolean; sessions: Array<{ nodeId: string; harness: string; nativeSessionId: string; state: string; lastActivityAt: number | null; ageSeconds: number | null; repoName: string | null; branch: string | null; changedFileCount: number; hasBlocker: boolean; linkedAgentIds: string[] }> }>;",
        inputSchema: z.object({
          activeOnly: z.boolean().optional(),
          project: z.string().trim().min(1).max(256).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }).strict().optional(),
        execute: async (opts) => {
          const resolvedProject = opts?.project
            ? resolveRadarProjectFilter(opts.project, sessionCwd)
            : undefined;
          const radarInput: ReadObservedSessionRadarOptions = {
            ...(resolvedProject !== undefined ? { project: resolvedProject } : {}),
            ...(opts?.activeOnly !== undefined ? { activeOnly: opts.activeOnly } : {}),
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          };
          const radarWithSignal = { ...radarInput, ...(signal ? { signal } : {}) };
          const radar = serverCtx.deps.readSessionRadar
            ? await serverCtx.deps.readSessionRadar(radarWithSignal, requestEnv)
            : await readObservedSessionRadar({ env: requestEnv }, radarWithSignal);
          if (radar.availability === "unavailable") {
            throw new ScoutQueryOperationError("Observed session radar is unavailable.", { retryable: true });
          }
          const rawSessions = Array.isArray(radar.sessions) ? radar.sessions : [];
          return {
            nodeId: radar.nodeId ?? null,
            scannedAt: radar.scannedAt ?? null,
            totalMatched: radar.totalMatched ?? rawSessions.length,
            truncated: Boolean(radar.truncated),
            sessions: rawSessions.map((entry) => ({
              nodeId: entry.identity.nodeId,
              harness: entry.identity.harness,
              nativeSessionId: entry.identity.nativeSessionId,
              state: entry.activity.state,
              lastActivityAt: entry.activity.lastActivityAt ?? null,
              ageSeconds: entry.activity.ageSeconds ?? null,
              repoName: entry.repoName ?? null,
              branch: entry.branch ?? null,
              changedFileCount: entry.changedFileCount,
              hasBlocker: entry.hasBlocker,
              linkedAgentIds: entry.links
                .filter((link) => link.kind === "agent")
                .map((link) => link.id),
            })),
          };
        },
      });

      ops.push(
        ...createToolUseQueryOperations({
          env: requestEnv,
          ...serverCtx.deps.toolUseQueryDeps,
        }),
      );

      if (!serverCtx.remotePrincipal && URL.canParse(brokerUrl) && isLoopbackProofOrigin(new URL(brokerUrl))) {
        ops.push({
          id: "sessionShareStatus",
          section: "core",
          methodName: "sessionShareStatus",
          methodDts:
            "/** Read-only live share status for one local session (active flag, access tier, joined guests, allowGuestQuestions policy, and pending guest questions). To start, stop, or toggle sharing, call execute({ op: \"session.share.start\" | \"session.share.stop\" | \"session.share.questions\", args }). */\n  sessionShareStatus(opts: { sessionId: string }): Promise<{ active: boolean; spaceId?: string; accessTier?: \"link\" | \"link_signin\" | \"signin_only\"; inviteUrl?: string; recipientEmail?: string; includeEarlier?: boolean; allowGuestQuestions?: boolean; guests?: Array<{ principalId: string; displayName: string }>; guestQuestions?: Array<{ questionId: string; targetTurnId: string; authorName: string; body: string; status: \"asked\" | \"forwarding\" | \"forwarded\" | \"failed\" | \"dismissed\" | \"saved_draft\"; createdAt: number }> }>;",
          inputSchema: z.object({
            sessionId: z.string().trim().min(1).max(128).regex(/^[\w-][\w.:-]{0,127}$/u),
          }).strict(),
          execute: async (opts) => {
            try {
              if (serverCtx.deps.readSessionShareStatus) {
                return await serverCtx.deps.readSessionShareStatus(opts);
              }
              const { readWebAuthToken, resolveWebPort } = await import("@openscout/runtime/local-config");
              const port = requestEnv.OPENSCOUT_WEB_PORT?.trim() || String(resolveWebPort());
              const token = readWebAuthToken(requestEnv);
              const res = await fetch(`http://127.0.0.1:${port}/api/team/session`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(token ? { authorization: `Bearer ${token}` } : {}),
                },
                body: JSON.stringify({ sessionId: opts.sessionId, action: "status" }),
                signal: signal ?? AbortSignal.timeout(15_000),
              }).catch(() => null);
              if (!res) {
                throw new ScoutQueryOperationError("The Scout app isn't running on this computer.", { retryable: true });
              }
              const body = await res.json().catch(() => ({})) as Record<string, unknown>;
              if (!res.ok) {
                throw new ScoutQueryOperationError(
                  typeof body.error === "string" ? `Could not read session share status (${body.error}).` : `HTTP ${res.status}`,
                  { retryable: res.status >= 500 },
                );
              }
              return body;
            } catch (error) {
              if (error instanceof ScoutQueryOperationError) throw error;
              const message = error instanceof Error ? error.message : String(error);
              throw new ScoutQueryOperationError(message, { retryable: /HTTP (?:503|504)\b/u.test(message) });
            }
          },
        });
      }
    }

    // Radar grants metadata, not transcript content, even on a built-in profile.
    if (!serverCtx.remotePrincipal && serverCtx.queryGrantFilter("sessions")
      && serverCtx.toolFilter("tail_events")
      && URL.canParse(brokerUrl) && isLoopbackProofOrigin(new URL(brokerUrl))) {
      const sessionEnv = {
        ...requestEnv,
        OPENSCOUT_BROKER_URL: brokerUrl,
        OPENSCOUT_BROKER_SOCKET_PATH: resolveBrokerSocketPathForBaseUrl(brokerUrl) ?? undefined,
      };
      const selectorPart = z.string().trim().min(1).max(1024).regex(/^[^\x00-\x1f]+$/u);
      const toQueryError = (error: unknown): ScoutQueryOperationError => {
        const message = error instanceof Error ? error.message : String(error);
        return new ScoutQueryOperationError(message, { retryable: /HTTP (?:503|504)\b/u.test(message) });
      };

      ops.push({
        id: "session.normalized",
        section: "session",
        namespace: "session",
        methodName: "normalized",
        methodDts:
          "/** Normalized, typed view of one local session: state (incl. waiting_on_operator / blocked), blockers, and the newest turns with replies and tool calls. Every item carries a rawRef deep link for session.raw. Bounded and redacted; local machine only. Select with `ref` (session id, agent id, or canonical ref) or the exact { nodeId, harness, nativeSessionId } tuple. */\n  normalized(opts: { ref?: string; nodeId?: string; harness?: string; nativeSessionId?: string; turns?: number }): Promise<NormalizedSession>;",
        inputSchema: z.object({
          ref: selectorPart.optional(),
          nodeId: selectorPart.optional(),
          harness: z.string().trim().min(1).max(64).optional(),
          nativeSessionId: selectorPart.optional(),
          turns: z.number().int().min(1).max(NORMALIZED_SESSION_LIMITS.maxTurns).optional(),
        }).strict().refine((opts) => (opts.ref === undefined) !== (opts.nativeSessionId === undefined), {
          message: "pass exactly one of ref or nativeSessionId",
          path: ["ref"],
        }),
        execute: async (opts) => {
          try {
            const input = { ...opts, ...(signal ? { signal } : {}) };
            return serverCtx.deps.readNormalizedSession
              ? await serverCtx.deps.readNormalizedSession(input)
              : await readNormalizedSession({ env: sessionEnv }, opts, signal ? { signal } : {});
          } catch (error) {
            throw toQueryError(error);
          }
        },
      });

      ops.push({
        id: "session.raw",
        section: "session",
        namespace: "session",
        methodName: "raw",
        methodDts:
          "/** Follow one rawRef from session.normalized to the original transcript records behind it (<= 64 KB, redacted). The ref names no file: it resolves only within that session's own transcript. */\n  raw(opts: { rawRef: SessionRawRef; nodeId?: string }): Promise<SessionRawSlice>;",
        inputSchema: z.object({
          rawRef: SessionRawRefSchema,
          nodeId: selectorPart.optional(),
        }).strict(),
        execute: async (opts) => {
          try {
            return serverCtx.deps.readSessionRawSlice
              ? await serverCtx.deps.readSessionRawSlice({ ...opts, ...(signal ? { signal } : {}) })
              : await readSessionRawSlice({ env: sessionEnv }, opts, signal ? { signal } : {});
          } catch (error) {
            throw toQueryError(error);
          }
        },
      });

      ops.push({
        id: "session.jsonSchema",
        section: "session",
        namespace: "session",
        methodName: "jsonSchema",
        methodDts:
          "/** JSON Schema (draft 2020-12) of NormalizedSession, SessionRawRef and SessionRawSlice, derived from the protocol's Zod contract. */\n  jsonSchema(): Promise<{ normalizedSession: Record<string, unknown>; rawRef: Record<string, unknown>; rawSlice: Record<string, unknown> }>;",
        inputSchema: z.object({}).strict().optional(),
        execute: async () => normalizedSessionJsonSchemas(),
      });
    }

    if (serverCtx.queryGrantFilter("flights")) {
      const QUERY_FLIGHT_STATES = [
        "queued",
        "waking",
        "running",
        "waiting",
        "completed",
        "failed",
        "cancelled",
      ] as const;

      const fetchScopedBrokerFlights = async (filter: {
        requesterSessionId?: string;
        requesterId?: string;
        flightId?: string;
        state?: string;
        limit?: number;
        ownership?: "exact" | "causal";
      }): Promise<{
        flights: ScoutFlightRecord[];
        totalMatched?: number;
        stateFiltered?: boolean;
        flightIdFiltered?: boolean;
        ownership?: "exact" | "causal";
      }> => {
        if (serverCtx.deps.listFlights) {
          return serverCtx.deps.listFlights(brokerUrl, { ...filter, ...(signal ? { signal } : {}) });
        }
        const params = new URLSearchParams();
        if (filter.requesterSessionId) {
          params.set("requesterSessionId", filter.requesterSessionId);
        }
        if (filter.requesterId) {
          params.set("requesterId", filter.requesterId);
        }
        if (filter.flightId) {
          params.set("flightId", filter.flightId);
        }
        if (filter.ownership) {
          params.set("ownership", filter.ownership);
        }
        if (filter.state) {
          params.set("state", filter.state);
        }
        if (filter.limit !== undefined) {
          params.set("limit", String(filter.limit));
        }
        const query = params.toString();
        const path = query ? `/v1/flights?${query}` : "/v1/flights";
        const effectiveSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000);
        const payload = await requestScoutBrokerJson<{
          flights?: ScoutFlightRecord[];
          totalMatched?: number;
          truncated?: boolean;
          stateFiltered?: boolean;
          flightIdFiltered?: boolean;
          ownership?: "exact" | "causal";
        }>(
          brokerUrl,
          path,
          {
            signal: effectiveSignal,
            socketPath: resolveBrokerSocketPathForBaseUrl(brokerUrl),
          },
        );
        const flights = Array.isArray(payload?.flights) ? payload.flights : [];
        return {
          flights,
          ...(typeof payload?.totalMatched === "number" ? { totalMatched: payload.totalMatched } : {}),
          ...(typeof payload?.truncated === "boolean" ? { truncated: payload.truncated } : {}),
          ...(typeof payload?.stateFiltered === "boolean" ? { stateFiltered: payload.stateFiltered } : {}),
          ...(typeof payload?.flightIdFiltered === "boolean" ? { flightIdFiltered: payload.flightIdFiltered } : {}),
          ...(payload?.ownership ? { ownership: payload.ownership } : {}),
        };
      };

      ops.push({
        id: "flights",
        section: "core",
        methodName: "flights",
        methodDts:
          "/** Caller-owned flights via scoped /v1/flights (no reply bodies). Requires an explicit session or agent identity binding (e.g. session id, agent env, or active reply context); otherwise returns ownerScope: \"unavailable\" and flights: []. */\n  flights(opts?: { flightId?: string; state?: \"queued\" | \"waking\" | \"running\" | \"waiting\" | \"completed\" | \"failed\" | \"cancelled\"; limit?: number }): Promise<{ ownerId: string | null; ownerScope: \"session\" | \"agent\" | \"unavailable\"; totalMatched: number; truncated: boolean; flights: Array<{ id: string; invocationId: string; requesterId: string; targetAgentId: string; state: string; startedAt: number | null; completedAt: number | null; labels: string[]; waitingOnKind: string | null }> }>;",
        inputSchema: z.object({
          flightId: z.string().trim().min(1).max(200).optional(),
          state: z.enum(QUERY_FLIGHT_STATES).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }).strict().optional(),
        execute: async (opts) => {
          const ownerScope: "session" | "agent" | "unavailable" = explicitSessionId
            ? "session"
            : explicitAgentId ? "agent" : "unavailable";
          const ownerId = explicitSessionId ?? explicitAgentId;

          const projectFlight = (flight: ScoutFlightRecord) => projectFlightBriefSummary(flight);

          if (ownerScope === "unavailable" || !ownerId) {
            return {
              ownerId: null,
              ownerScope: "unavailable" as const,
              totalMatched: 0,
              truncated: false,
              flights: [],
            };
          }

          if (opts?.flightId) {
            if (ownerScope === "session" && explicitSessionId) {
              let sessionResult: {
                flights: ScoutFlightRecord[];
                totalMatched?: number;
                truncated?: boolean;
                flightIdFiltered?: boolean;
                ownership?: "exact" | "causal";
              };
              try {
                sessionResult = await fetchScopedBrokerFlights({
                  requesterSessionId: explicitSessionId,
                  ...(explicitAgentId ? { requesterId: explicitAgentId } : {}),
                  flightId: opts.flightId,
                  ownership: "exact",
                  ...(opts.state ? { state: opts.state } : {}),
                  limit: 1,
                });
              } catch (error) {
                throw new ScoutQueryOperationError(
                  `Broker unavailable while reading flight '${opts.flightId}': ${error instanceof Error ? error.message : String(error)}`,
                  { retryable: true },
                );
              }
              if (sessionResult.ownership !== "exact") {
                throw new ScoutQueryOperationError(
                  "Broker does not support exact session-owned flight queries.",
                  { retryable: false },
                );
              }
              let bySession = sessionResult.flights.find((f) => (
                f.id === opts.flightId
                && (!explicitAgentId || f.requesterId === explicitAgentId)
                && (!opts.state || f.state === opts.state)
              ));
              if (!bySession && sessionResult.flightIdFiltered !== true) {
                const initialHasTotal = typeof sessionResult.totalMatched === "number";
                const morePagesExist =
                  sessionResult.truncated === true
                  || (initialHasTotal
                    ? sessionResult.totalMatched! > sessionResult.flights.length
                    : sessionResult.truncated !== false && sessionResult.flights.length >= 1);
                if (morePagesExist) {
                  let compatResult: {
                    flights: ScoutFlightRecord[];
                    totalMatched?: number;
                    truncated?: boolean;
                    ownership?: "exact" | "causal";
                  };
                  try {
                    compatResult = await fetchScopedBrokerFlights({
                      requesterSessionId: explicitSessionId,
                      ...(explicitAgentId ? { requesterId: explicitAgentId } : {}),
                      ownership: "exact",
                      ...(opts.state ? { state: opts.state } : {}),
                      limit: 200,
                    });
                  } catch (error) {
                    throw new ScoutQueryOperationError(
                      `Broker unavailable while reading flight '${opts.flightId}': ${error instanceof Error ? error.message : String(error)}`,
                      { retryable: true },
                    );
                  }
                  if (compatResult.ownership !== "exact") {
                    throw new ScoutQueryOperationError(
                      "Broker does not support exact session-owned flight queries.",
                      { retryable: false },
                    );
                  }
                  bySession = compatResult.flights.find((f) => (
                    f.id === opts.flightId
                    && (!explicitAgentId || f.requesterId === explicitAgentId)
                    && (!opts.state || f.state === opts.state)
                  ));
                  const knownTotal = typeof compatResult.totalMatched === "number"
                    ? Math.max(compatResult.totalMatched, sessionResult.totalMatched ?? 0)
                    : sessionResult.totalMatched;
                  const initialImpliedMinimum = sessionResult.truncated === true
                    ? sessionResult.flights.length + 1
                    : 0;
                  const compatIncomplete =
                    compatResult.truncated === true
                    || initialImpliedMinimum > compatResult.flights.length
                    || (typeof knownTotal === "number"
                      ? knownTotal > compatResult.flights.length
                      : compatResult.truncated !== false && compatResult.flights.length >= 200);
                  if (!bySession && compatIncomplete) {
                    throw new ScoutQueryOperationError(
                      "Broker does not support server-side flightId filtering across paginated session flights.",
                      { retryable: false },
                    );
                  }
                }
              }
              if (!bySession) {
                // Never silently widen a session-scoped lookup to agent scope.
                return { ownerId, ownerScope, totalMatched: 0, truncated: false, flights: [] };
              }
              return {
                ownerId,
                ownerScope,
                totalMatched: 1,
                truncated: false,
                flights: [projectFlight(bySession)],
              };
            }

            let flight: ScoutFlightRecord | null;
            try {
              flight = await serverCtx.deps.getFlight(brokerUrl, opts.flightId);
            } catch (error) {
              throw new ScoutQueryOperationError(
                `Broker unavailable while reading flight '${opts.flightId}': ${error instanceof Error ? error.message : String(error)}`,
                { retryable: true },
              );
            }
            if (!flight || !explicitAgentId || flight.requesterId !== explicitAgentId) {
              return { ownerId, ownerScope, totalMatched: 0, truncated: false, flights: [] };
            }
            if (opts.state && flight.state !== opts.state) {
              return { ownerId: explicitAgentId, ownerScope: "agent" as const, totalMatched: 0, truncated: false, flights: [] };
            }
            return {
              ownerId: explicitAgentId,
              ownerScope: "agent" as const,
              totalMatched: 1,
              truncated: false,
              flights: [projectFlight(flight)],
            };
          }

          const limit = opts?.limit ?? 20;
          const requestLimit = opts?.state ? 200 : Math.min(200, limit);
          let scopedResult: { flights: ScoutFlightRecord[]; totalMatched?: number; stateFiltered?: boolean; ownership?: "exact" | "causal" };
          try {
            if (ownerScope === "session" && explicitSessionId) {
              scopedResult = await fetchScopedBrokerFlights({
                requesterSessionId: explicitSessionId,
                ...(explicitAgentId ? { requesterId: explicitAgentId } : {}),
                ownership: "exact",
                ...(opts?.state ? { state: opts.state } : {}),
                limit: requestLimit,
              });
            } else {
              scopedResult = await fetchScopedBrokerFlights({
                requesterId: explicitAgentId!,
                ownership: "exact",
                ...(opts?.state ? { state: opts.state } : {}),
                limit: requestLimit,
              });
            }
          } catch (error) {
            throw new ScoutQueryOperationError(
              `Broker unavailable while listing flights: ${error instanceof Error ? error.message : String(error)}`,
              { retryable: true },
            );
          }

          if (ownerScope === "session" && explicitSessionId && scopedResult.ownership !== "exact") {
            throw new ScoutQueryOperationError(
              "Broker does not support exact session-owned flight queries.",
              { retryable: false },
            );
          }

          const hasBackendTotal = typeof scopedResult.totalMatched === "number";
          const backendTotal = hasBackendTotal
            ? scopedResult.totalMatched!
            : scopedResult.flights.length;
          const backendTruncated = hasBackendTotal
            ? backendTotal > scopedResult.flights.length
            : scopedResult.flights.length >= requestLimit;
          const ownedFlights = scopedResult.flights.filter((flight) => (
            (!explicitAgentId || flight.requesterId === explicitAgentId)
            && (!opts?.state || flight.state === opts.state)
          ));
          const sorted = ownedFlights
            .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
          const sliced = sorted.slice(0, limit);
          const stateRequested = Boolean(opts?.state);
          const backendConfirmedExact = scopedResult.ownership === "exact"
            && (!stateRequested || scopedResult.stateFiltered === true);
          const filteredOutClientSide = ownedFlights.length < scopedResult.flights.length;
          const backendConfirmedStateFilter = !stateRequested || scopedResult.stateFiltered === true;
          const legacyUnfilteredTruncated = ((stateRequested && !backendConfirmedStateFilter) || filteredOutClientSide)
            && backendTruncated;
          const totalMatched = backendConfirmedExact || (backendConfirmedStateFilter && !filteredOutClientSide)
            ? Math.max(backendTotal, sorted.length)
            : sorted.length;
          return {
            ownerId,
            ownerScope,
            totalMatched,
            truncated: totalMatched > sliced.length || legacyUnfilteredTruncated,
            flights: sliced.map(projectFlight),
          };
        },
      });
    }

    if (serverCtx.queryGrantFilter("providers")) {
      const snapshotDeps = () => ({
        env: requestEnv,
        readUsage: readProviderUsageSnapshot,
        watchStorePath: serverCtx.deps.providerQuotaWatchStorePath,
        identity: serverCtx.deps.providerExecutionIdentity,
        now: serverCtx.deps.providerNow?.(),
      });

      ops.push({
        id: "providers.snapshot",
        section: "providers",
        namespace: "providers",
        methodName: "snapshot",
        methodDts:
          "/** Pure read-only quota snapshot (no refresh, no watch evaluation, no notifications). When no explicit session id is bound, watchScope is \"unavailable\" and watches is null. */\n  snapshot(): Promise<{ schema: \"scout.providers-status/v1\"; generatedAt: number; watchScope: \"session\" | \"unavailable\"; self: Record<string, unknown>; peers: Array<Record<string, unknown>>; watches: Array<Record<string, unknown>> | null }>;",
        inputSchema: z.object({}).strict().optional(),
        execute: async () => {
          const snapshot = await readProvidersSnapshot(snapshotDeps());
          const hasExplicitSession = Boolean(
            serverCtx.deps.providerExecutionIdentity !== undefined
              ? serverCtx.deps.providerExecutionIdentity.sessionId?.trim()
              : explicitSessionId,
          );
          return {
            ...snapshot,
            watchScope: hasExplicitSession ? ("session" as const) : ("unavailable" as const),
            watches: hasExplicitSession ? snapshot.watches : null,
          };
        },
      });

      ops.push({
        id: "providers.advise",
        section: "providers",
        namespace: "providers",
        methodName: "advise",
        methodDts:
          "/** Pure read-only routing advice from cached observations (no refresh, no watch evaluation). */\n  advise(opts: { role: OrchestrationRoleId; bias?: RoutingBias }): Promise<{ schema: \"scout.provider-advice/v1\"; role: OrchestrationRoleId; bias: RoutingBias; recommendation: \"stay\" | \"delegate\" | \"insufficient_evidence\"; rationale: string; selfScore: number | null; scoreDelta: number | null; posture: string | null; confidence: \"fresh\" | \"stale\" | \"unknown\"; bestAlternative: Record<string, unknown> | null }>;",
        inputSchema: z.object({
          role: z.enum(ORCHESTRATION_ROLE_IDS),
          bias: z.enum(["capability", "balanced", "quota"]).optional(),
        }).strict(),
        execute: async (opts) => readProvidersAdvice(opts, snapshotDeps()),
      });
    }

    if (serverCtx.queryGrantFilter("address")) {
      ops.push(
        {
          id: "address.list",
          section: "address",
          namespace: "address",
          methodName: "list",
          methodDts:
            "/** List local scoped A2A addresses from this host's store (local-only; never uses remote host credentials). */\n  list(): Promise<{ local: Array<{ agentId: string; workloadId: string; scope: AddressScope; posture: AddressPosture; cardVisibility: \"private\" | \"members\" | \"public\"; offlineQueue: \"hub\" | \"reject\"; canonicalUrl: string | null; workloadUrl: string | null; updatedAt: string }> }>;",
          inputSchema: addressListQueryInputSchema,
          execute: async () => addressService.list(),
        },
        {
          id: "address.previewSet",
          section: "address",
          namespace: "address",
          methodName: "previewSet",
          methodDts:
            "/** Dry-run structured diff for listing or updating an agent's scoped A2A address. Never mutates state. */\n  previewSet(opts: { agent: string; scope?: AddressScope; team?: string; owner?: string; node?: string; slug?: string; posture?: AddressPosture; card?: \"private\" | \"members\" | \"public\"; offlineQueue?: \"hub\" | \"reject\"; issuers?: string[]; subjects?: string[]; maxTtlSeconds?: number; localOnly?: boolean }): Promise<{ dryRun: true; requiresApproval: true; action: \"set\"; agentId: string; workloadId: string; before: Record<string, unknown> | null; after: Record<string, unknown>; changes: AddressDiffChange[]; canonicalUrl: string | null; workloadUrl: string | null; edgeSync: \"upsert\" | \"revoke\" | \"skipped\" }>;",
          inputSchema: addressPreviewSetQueryInputSchema,
          execute: async (opts) => addressService.previewSet(opts),
        },
        {
          id: "address.previewUnlist",
          section: "address",
          namespace: "address",
          methodName: "previewUnlist",
          methodDts:
            "/** Dry-run structured diff for unlisting an agent from a2a.openscout.app. Never mutates state. */\n  previewUnlist(opts: { target: string; localOnly?: boolean }): Promise<{ dryRun: true; requiresApproval: true; action: \"unlist\"; workloadId: string; agentId?: string; before: Record<string, unknown> | null; after: null; changes: AddressDiffChange[]; edgeSync: \"revoke\" | \"skipped\" }>;",
          inputSchema: addressPreviewUnlistQueryInputSchema,
          execute: async (opts) => addressService.previewUnlist(opts),
        },
        {
          id: "address.previewGrant",
          section: "address",
          namespace: "address",
          methodName: "previewGrant",
          methodDts:
            "/** Dry-run structured diff for granting explicit A2A actions to a principal. Requires explicit actions; never mutates state. */\n  previewGrant(opts: { target: string; principal: string; actions: AddressGrantAction[]; expiresAt?: string }): Promise<{ dryRun: true; requiresApproval: true; action: \"grant\"; workloadId: string; agentId?: string; before: null; after: { principalId: string; allowedActions: AddressGrantAction[]; expiresAt?: string }; changes: AddressDiffChange[] }>;",
          inputSchema: addressPreviewGrantQueryInputSchema,
          execute: async (opts) => addressService.previewGrant(opts),
        },
        {
          id: "address.previewUngrant",
          section: "address",
          namespace: "address",
          methodName: "previewUngrant",
          methodDts:
            "/** Dry-run preview of an intended principal grant revocation (remote grant presence is not queried locally). Never mutates state. */\n  previewUngrant(opts: { target: string; principal: string }): Promise<{ dryRun: true; requiresApproval: true; action: \"ungrant\"; workloadId: string; agentId?: string; before: null; after: null; intendedRevoke: { principalId: string }; changes: AddressDiffChange[]; note: string }>;",
          inputSchema: addressPreviewUngrantQueryInputSchema,
          execute: async (opts) => addressService.previewUngrant(opts),
        },
      );
    }

    return ops;
  }

  const startedMono = performance.now();
      const hasCodeParam = code !== undefined;
      const hasDescribeParam = describe !== undefined;

      if (hasCodeParam && hasDescribeParam) {
        const message = "Pass at most one of `code` or `describe`, not both.";
        const structuredContent = {
          ok: false,
          error: message,
          field: "describe",
          retryable: false,
          truncated: false,
          logs: [] as string[],
        };
        return {
          isError: true,
          content: createPlainTextContent(`query error: ${message}`),
          structuredContent,
        };
      }

      if (hasCodeParam && !code.trim()) {
        const message = "`code` must be a non-empty JavaScript snippet.";
        const structuredContent = {
          ok: false,
          error: message,
          field: "code",
          retryable: false,
          truncated: false,
          logs: [] as string[],
        };
        return {
          isError: true,
          content: createPlainTextContent(`query error: ${message}`),
          structuredContent,
        };
      }

      // Snapshot request-scoped ALS state synchronously before any worker callbacks run.
      const sessionCwd = serverCtx.call().defaultCurrentDirectory;
      const requestEnv: NodeJS.ProcessEnv = { ...serverCtx.call().env };
      const brokerUrl = serverCtx.deps.resolveBrokerUrl();
      const explicitAgentId = resolveExplicitQueryAgentId(requestEnv);
      const explicitSessionId = resolveExplicitSessionId(requestEnv);

      const isBriefMode = !hasCodeParam && !hasDescribeParam;
      const briefBudgetMs = Math.max(50, Math.min(5_000, timeoutMs ?? 1_500));
      const briefDeadlineMono = startedMono + briefBudgetMs;

      let cachedSenderPromise: Promise<string> | undefined;
      const resolveSenderLazy = (): Promise<string> => {
        if (!cachedSenderPromise) {
          cachedSenderPromise = hasDescribeParam
            ? Promise.resolve(explicitAgentId ?? "")
            : resolveMcpSenderId(serverCtx.deps, undefined, sessionCwd, requestEnv);
        }
        return cachedSenderPromise;
      };

      const briefAbort = isBriefMode ? new AbortController() : undefined;
      const briefAbortTimer = briefAbort
        ? setTimeout(() => briefAbort.abort(new Error("Brief budget exceeded")), briefBudgetMs)
        : undefined;

      const operations = buildScoutQueryOperations({
        sessionCwd,
        requestEnv,
        brokerUrl,
        explicitAgentId,
        explicitSessionId,
        resolveSenderId: resolveSenderLazy,
        ...(briefAbort ? { signal: briefAbort.signal } : {}),
      });

      if (hasDescribeParam) {
        if (briefAbortTimer) clearTimeout(briefAbortTimer);
        const api = describeScoutQueryApi(describe, operations);
        return {
          content: createPlainTextContent(api),
          structuredContent: {
            ok: true,
            mode: "describe",
            section: describe,
            operations: operations
              .filter((op) => describe === "all" || op.section === describe)
              .map((op) => op.id),
          },
        };
      }

      // Zero-arg `query({})`: cooperatively budgeted, local-only brief strictly scoped
      // to the active profile's read grants (zero JS output tokens, zero `next` field).
      // Consumes runtime GET /v1/brief in one round trip when available (falling back cleanly
      // to grant-scoped parallel ops on legacy brokers or injected per-section test mocks),
      // while running `whoami` and `providers` in parallel with zero serial sender stall.
      if (isBriefMode) {
        try {
          const opById = new Map(operations.map((op) => [op.id, op]));

          type BriefOutcome =
            | { status: "ok"; value: unknown }
            | { status: "unscoped"; value: unknown }
            | { status: "timed_out" }
            | { status: "unavailable" };

          const runSection = (opId: string, arg?: unknown): Promise<BriefOutcome> => {
            const op = opById.get(opId);
            if (!op) {
              return Promise.resolve({ status: "unavailable" });
            }
            const remaining = Math.floor(briefDeadlineMono - performance.now());
            if (remaining <= 0) {
              return Promise.resolve({ status: "timed_out" });
            }
            return new Promise<BriefOutcome>((resolveSection) => {
              let settled = false;
              const done = (outcome: BriefOutcome) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolveSection(outcome);
              };
              const timer = setTimeout(() => done({ status: "timed_out" }), remaining);
              Promise.resolve()
                .then(() => op.execute(arg))
                .then(
                  (value) => {
                    if (performance.now() > briefDeadlineMono) {
                      done({ status: "timed_out" });
                      return;
                    }
                    done({ status: "ok", value });
                  },
                  () => {
                    if (briefAbort?.signal.aborted || performance.now() > briefDeadlineMono) {
                      done({ status: "timed_out" });
                      return;
                    }
                    done({ status: "unavailable" });
                  },
                );
            });
          };

          const hasCustomBrokerSectionDeps = serverCtx.hasCustomBrokerSectionDeps;
          const brokerSectionDefs: Array<{ key: "agents" | "sessions" | "flights"; opId: string; arg: unknown }> = [];
          if (opById.has("agents")) brokerSectionDefs.push({ key: "agents", opId: "agents", arg: { limit: 12 } });
          if (opById.has("sessions")) brokerSectionDefs.push({ key: "sessions", opId: "sessions", arg: { limit: 8 } });
          if (opById.has("flights")) brokerSectionDefs.push({ key: "flights", opId: "flights", arg: { limit: 10 } });

          const runBrokerSections = async (): Promise<Array<{ key: "agents" | "sessions" | "flights"; outcome: BriefOutcome }>> => {
            if (brokerSectionDefs.length === 0) return [];
            if (!hasCustomBrokerSectionDeps) {
              const remaining = Math.max(50, Math.min(5_000, Math.floor(briefDeadlineMono - performance.now())));
              const params = new URLSearchParams();
              params.set("budgetMs", String(remaining));
              params.set("agentLimit", "12");
              params.set("sessionLimit", "8");
              params.set("flightLimit", "10");
              if (opById.has("flights")) {
                if (explicitSessionId) params.set("requesterSessionId", explicitSessionId);
                if (explicitAgentId) params.set("requesterId", explicitAgentId);
              }
              try {
                const brokerBrief = await requestScoutBrokerJson<BrokerBriefPayload>(
                  brokerUrl,
                  `/v1/brief?${params.toString()}`,
                  {
                    signal: briefAbort!.signal,
                    socketPath: resolveBrokerSocketPathForBaseUrl(brokerUrl),
                  },
                );
                if (brokerBrief && brokerBrief.schema === "scout.brief/v1") {
                  if (performance.now() > briefDeadlineMono) {
                    return brokerSectionDefs.map((def) => ({ key: def.key, outcome: { status: "timed_out" } }));
                  }
                  return brokerSectionDefs.map((def) => {
                    const secStatus = brokerBrief.coverage?.sections?.[def.key] ?? "unavailable";
                    if (secStatus === "unscoped") {
                      return {
                        key: def.key,
                        outcome: { status: "unscoped", value: def.key === "flights" ? brokerBrief.flights : undefined },
                      };
                    }
                    if (secStatus !== "ok") {
                      return { key: def.key, outcome: { status: secStatus } };
                    }
                    if (def.key === "agents") {
                      const candidates = (brokerBrief.agents?.candidates ?? []).map((c) => ({
                        agentId: c.agentId,
                        label: c.displayName,
                        displayName: c.displayName,
                        handle: c.handle,
                        selector: c.selector,
                        state: c.state,
                        registrationKind: "broker",
                        routable: c.routable,
                        harness: c.harness,
                        model: c.model,
                        workspace: c.workspace,
                        node: c.node,
                      }));
                      return {
                        key: "agents",
                        outcome: { status: "ok", value: { candidates, total: brokerBrief.agents?.totalMatched ?? candidates.length } },
                      };
                    }
                    if (def.key === "sessions") {
                      return { key: "sessions", outcome: { status: "ok", value: brokerBrief.sessions } };
                    }
                    if (brokerBrief.flights?.ownerScope === "unavailable") {
                      return { key: "flights", outcome: { status: "unscoped", value: brokerBrief.flights } };
                    }
                    return { key: "flights", outcome: { status: "ok", value: brokerBrief.flights } };
                  });
                }
              } catch (error) {
                const isLegacyUnsupported =
                  error instanceof ScoutBrokerHttpError
                  && (error.status === 404 || error.status === 405 || error.status === 501);
                if (!isLegacyUnsupported) {
                  const status: "timed_out" | "unavailable" =
                    briefAbort?.signal.aborted || performance.now() > briefDeadlineMono
                      ? "timed_out"
                      : "unavailable";
                  return brokerSectionDefs.map((def) => ({ key: def.key, outcome: { status } }));
                }
                // Legacy broker without /v1/brief: fall through to per-section parallel ops.
              }
            }
            return Promise.all(
              brokerSectionDefs.map(async (def) => ({
                key: def.key,
                outcome: await runSection(def.opId, def.arg),
              })),
            );
          };

          const nonBrokerDefs: Array<{ key: "whoami" | "providers" | "address"; opId: string }> = [];
          if (opById.has("whoami")) nonBrokerDefs.push({ key: "whoami", opId: "whoami" });
          if (opById.has("providers.snapshot")) nonBrokerDefs.push({ key: "providers", opId: "providers.snapshot" });
          if (brokerSectionDefs.length === 0 && nonBrokerDefs.length === 0 && opById.has("address.list")) {
            nonBrokerDefs.push({ key: "address", opId: "address.list" });
          }

          const [nonBrokerOutcomes, brokerOutcomes] = await Promise.all([
            Promise.all(
              nonBrokerDefs.map(async (def) => ({
                key: def.key,
                outcome: await runSection(def.opId),
              })),
            ),
            runBrokerSections(),
          ]);

          const outcomes: Array<{ key: string; outcome: BriefOutcome }> = [
            ...nonBrokerOutcomes.filter((o) => o.key === "whoami"),
            ...brokerOutcomes,
            ...nonBrokerOutcomes.filter((o) => o.key !== "whoami"),
          ];

          const sectionsStatus: Record<string, "ok" | "unscoped" | "timed_out" | "unavailable"> = {};
          const timedOut: string[] = [];
          const briefBody: Record<string, unknown> = {
            ok: true,
            mode: "brief",
            schema: "scout.query-brief/v1",
            generatedAt: serverCtx.deps.providerNow?.() ?? Date.now(),
          };

          for (const { key, outcome } of outcomes) {
            if (
              key === "flights"
              && outcome.status === "ok"
              && (outcome.value as { ownerScope?: string } | null)?.ownerScope === "unavailable"
            ) {
              sectionsStatus[key] = "unscoped";
              briefBody[key] = outcome.value;
            } else {
              sectionsStatus[key] = outcome.status;
              if (outcome.status === "timed_out") {
                timedOut.push(key);
              } else if (outcome.status === "ok" || outcome.status === "unscoped") {
                briefBody[key] = outcome.value;
              }
            }
          }

          const elapsedMs = Math.max(0, Math.round(performance.now() - startedMono));
          const allOk = Object.values(sectionsStatus).every((status) => status === "ok")
            && elapsedMs <= briefBudgetMs;
          briefBody.coverage = {
            status: allOk ? "complete" : "partial",
            budgetMs: briefBudgetMs,
            elapsedMs,
            sections: sectionsStatus,
            timedOut,
          };

          const renderQueryBriefText = (): string => {
            const lines: string[] = [];
            const nonOk: string[] = [];
            if (timedOut.length > 0) nonOk.push(`timed out: ${timedOut.join(", ")}`);
            const unscoped = Object.entries(sectionsStatus)
              .filter(([, s]) => s === "unscoped")
              .map(([k]) => k);
            if (unscoped.length > 0) nonOk.push(`unscoped: ${unscoped.join(", ")}`);
            const unavailable = Object.entries(sectionsStatus)
              .filter(([, s]) => s === "unavailable")
              .map(([k]) => k);
            if (unavailable.length > 0) nonOk.push(`unavailable: ${unavailable.join(", ")}`);
            const covTag = allOk
              ? `complete in ${elapsedMs}ms`
              : `partial in ${elapsedMs}ms${nonOk.length > 0 ? ` (${nonOk.join("; ")})` : ""}`;
            lines.push(`Scout Brief · ${covTag}`);

            const me = briefBody.whoami as {
              defaultSenderId?: string;
              currentDirectory?: string;
              explicitAgentId?: string | null;
              explicitSessionId?: string | null;
              harness?: string;
            } | undefined;
            if (me) {
              const parts = [
                me.defaultSenderId ?? "unknown",
                me.explicitSessionId ? `session ${me.explicitSessionId}` : null,
                me.explicitAgentId ? `agent ${me.explicitAgentId}` : null,
                me.harness ? `harness ${me.harness}` : null,
                me.currentDirectory ?? null,
              ].filter(Boolean);
              lines.push(`Me: ${parts.join(" · ")}`);
            }

            const ag = briefBody.agents as {
              total?: number;
              candidates?: Array<{
                agentId?: string;
                selector?: string | null;
                state?: string;
                routable?: boolean;
                harness?: string | null;
                model?: string | null;
                workspace?: string | null;
              }>;
            } | undefined;
            if (ag && Array.isArray(ag.candidates)) {
              const total = ag.total ?? ag.candidates.length;
              lines.push(`Agents (${ag.candidates.length}/${total}):`);
              if (ag.candidates.length === 0) {
                lines.push("  none");
              } else {
                const selCounts = new Map<string, number>();
                for (const c of ag.candidates) {
                  const s = c.selector || c.agentId || "unknown";
                  selCounts.set(s, (selCounts.get(s) ?? 0) + 1);
                }
                for (const c of ag.candidates) {
                  const sel = c.selector || c.agentId || "unknown";
                  const disambig = (selCounts.get(sel) ?? 0) > 1 && c.agentId && c.agentId !== sel
                    ? ` [${c.agentId}]`
                    : "";
                  const meta = [c.state, c.routable === false ? "not routable" : null, c.harness, c.model, c.workspace].filter(Boolean).join(" · ");
                  lines.push(`  ${sel}${disambig}${meta ? ` (${meta})` : ""}`);
                }
              }
            }

            const sess = briefBody.sessions as {
              totalMatched?: number;
              truncated?: boolean;
              sessions?: Array<{
                harness?: string;
                nativeSessionId?: string;
                state?: string;
                repoName?: string | null;
                branch?: string | null;
                hasBlocker?: boolean;
              }>;
            } | undefined;
            if (sess && Array.isArray(sess.sessions)) {
              const total = sess.totalMatched ?? sess.sessions.length;
              lines.push(`Sessions (${sess.sessions.length}/${total}${sess.truncated ? "+" : ""}):`);
              if (sess.sessions.length === 0) {
                lines.push("  none");
              } else {
                for (const s of sess.sessions) {
                  const repo = s.repoName || "no-repo";
                  const branch = s.branch ? `@${s.branch}` : "";
                  const blocker = s.hasBlocker ? " · BLOCKER" : "";
                  lines.push(`  ${s.harness ?? "session"}:${s.nativeSessionId ?? "?"} · ${s.state ?? "unknown"} · ${repo}${branch}${blocker}`);
                }
              }
            }

            const flt = briefBody.flights as {
              ownerId?: string | null;
              ownerScope?: string;
              totalMatched?: number;
              truncated?: boolean;
              flights?: Array<{
                id?: string;
                state?: string;
                targetAgentId?: string;
                labels?: string[];
                waitingOnKind?: string | null;
              }>;
            } | undefined;
            if (flt) {
              if (flt.ownerScope === "unavailable") {
                lines.push("Flights: unscoped (no session/agent identity bound; set OPENSCOUT_SESSION_ID or OPENSCOUT_AGENT)");
              } else if (Array.isArray(flt.flights)) {
                const total = flt.totalMatched ?? flt.flights.length;
                lines.push(`Flights [${flt.ownerScope}:${flt.ownerId}] (${flt.flights.length}/${total}${flt.truncated ? "+" : ""}):`);
                if (flt.flights.length === 0) {
                  lines.push("  none");
                } else {
                  for (const f of flt.flights) {
                    const labels = Array.isArray(f.labels) && f.labels.length > 0 ? ` [${f.labels.join(", ")}]` : "";
                    const wait = f.waitingOnKind ? ` (waiting: ${f.waitingOnKind})` : "";
                    lines.push(`  ${f.id} · ${f.state} -> ${f.targetAgentId}${labels}${wait}`);
                  }
                }
              }
            }

            const prov = briefBody.providers as {
              self?: { providerId?: string | null; resolution?: string; remainingPercent?: number | null };
              peers?: Array<{ provider?: string; remainingPercent?: number | null }>;
              watches?: Array<unknown> | null;
            } | undefined;
            if (prov) {
              const peerSummaries = (prov.peers ?? [])
                .slice(0, 4)
                .map((p) => `${p.provider ?? "provider"} ${typeof p.remainingPercent === "number" ? `${Math.round(p.remainingPercent)}% rem` : "observed"}`);
              const selfSummary = prov.self?.providerId
                ? (typeof prov.self.remainingPercent === "number"
                  ? `${prov.self.providerId} ${Math.round(prov.self.remainingPercent)}% rem`
                  : prov.self.resolution && prov.self.resolution !== "unresolved"
                    ? `${prov.self.providerId} ${prov.self.resolution}`
                    : null)
                : null;
              const items = [selfSummary, ...peerSummaries].filter(Boolean);
              if (items.length > 0) {
                lines.push(`Providers: ${items.join(", ")}`);
              } else {
                const res = prov.self?.resolution;
                lines.push(res && res !== "unresolved" ? `Providers: ${res}` : "Providers: none cached");
              }
            }

            const addr = briefBody.address as { addresses?: Array<{ slug?: string; url?: string }> } | undefined;
            if (addr && Array.isArray(addr.addresses)) {
              lines.push(`Addresses (${addr.addresses.length}): ${addr.addresses.map((a) => a.url || a.slug).filter(Boolean).join(", ") || "none"}`);
            }

            return lines.join("\n");
          };

          return {
            content: createPlainTextContent(renderQueryBriefText()),
            structuredContent: briefBody,
          };
        } finally {
          if (briefAbort && !briefAbort.signal.aborted) {
            briefAbort.abort(new Error("Brief finished"));
          }
          if (briefAbortTimer) clearTimeout(briefAbortTimer);
        }
      }

      const run = await runScoutQuery({
        code: code!,
        operations,
        timeoutMs,
      });

      if (!run.ok) {
        const structuredContent = {
          ok: false,
          error: run.error,
          ...(run.operation ? { operation: run.operation } : {}),
          ...(run.field ? { field: run.field } : {}),
          retryable: run.retryable,
          truncated: run.truncated,
          logs: run.logs,
        };
        const text = [
          `query error: ${run.error}`,
          ...(run.logs.length > 0 ? ["Logs:", ...run.logs.map((line) => `  ${line}`)] : []),
        ].join("\n");
        return {
          isError: true,
          content: createPlainTextContent(text),
          structuredContent,
        };
      }

      const structuredContent = {
        ok: true,
        ...(run.value !== undefined ? { value: run.value } : {}),
        truncated: run.truncated,
        logs: run.logs,
      };
      const textParts: string[] = [];
      if (run.value !== undefined) {
        textParts.push(typeof run.value === "string" ? run.value : JSON.stringify(run.value));
      }
      if (run.logs.length > 0) {
        textParts.push(`Logs:\n${run.logs.map((line) => `  ${line}`).join("\n")}`);
      }
      return {
        content: createPlainTextContent(textParts.join("\n\n") || "ok"),
        structuredContent,
      };
}
