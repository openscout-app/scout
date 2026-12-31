import type { AgentIdentityCandidate, CollaborationRecord, CollaborationEvent, FlightRecord, InvocationRequest, MessageRecord, WorkMoveResponse, WorkMoveRecord, WorkLifecycleSummary } from '@openscout/protocol';
import { nativeSessionUuid, qualifyScoutSessionTarget, type ScoutRouteTarget } from '@openscout/protocol';
import { RUN_CONTRACT_SCHEMA, parseRunContractInput, TaskClosedError, validateTaskAsk, validateTaskReply, REPLY_POINTS_CAPABILITY, SCOUT_TASKS_CAPABILITY } from "@openscout/protocol";
import { principalSchema } from "./identity.ts";
import { labelBrief, labelFeed, matchingLabelWorks } from "./label-views.ts";
import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { diagnoseAgentIdentity, parseAgentIdentity, namedChannelNaturalKey, systemChannelNaturalKey, stableChannelId, parseScoutComposerRouteTarget, normalizeScoutLaunchableHarness, parseScoutRuntimeSpec, SCOUT_MCP_CORE_TOOL_NAMES, resolveCanonicalMcpToolName, normalizeScoutSearchScopes, normalizeScoutSearchTerms, extractScoutSearchFilters, matchAndScoreSearchCandidate, parseScoutSearchSinceMs, sortScoutSearchResults, type McpEventPrincipal, type ScoutSearchResultItem, type ScoutSearchScope, type ScoutSearchScopeStatus } from '@openscout/protocol';
import definitions from './core-tools.json';
import { RuntimeHttpClient, RuntimeHttpError } from './http-client.ts';

const tools = definitions as unknown as Tool[];
const validators = new AjvJsonSchemaValidator();
type Fields = Record<string, unknown>;
type Profile = Pick<AgentIdentityCandidate, 'profile' | 'model' | 'harness'>;
type Agent = Fields & Profile & { id: string; definitionId?: string; metadata?: Fields & Profile };
type RadarSession = Fields & { identity?: Fields; activity?: Fields; links?: Fields[] };
type Collections = { actor: Agent; endpoint: Fields; node: Fields; flight: FlightRecord; invocation: InvocationRequest; message: MessageRecord };
// Only the fields consumed after validation against the selected tool's JSON schema.
type AskArgs = Partial<Record<'to' | 'targetAgentId' | 'targetSessionId' | 'targetLabel' | 'projectPath' | 'on' | 'profile' | 'runtime' | 'harness' | 'ref' | 'continue', string>> & { workItem?: Fields };
type ToolInputs = {
  ask: AskArgs;
  reply: Parameters<typeof validateTaskReply>[0];
  feedback_send: { images?: unknown[] };
  agent_resolve: { label: string };
  label_feed: { label: string };
  label_brief: { label: string };
  flight_get: { flightId: string };
  wait: { flightId: string };
  work_update: { work: Fields };
};
type CommonArgs = Fields & { limit?: number; since?: number; timeoutSeconds?: number; channel?: string; currentDirectory?: string };
type CoreName = typeof SCOUT_MCP_CORE_TOOL_NAMES[number];
type CheckedCall = { [N in CoreName]: [N, CommonArgs & (N extends keyof ToolInputs ? ToolInputs[N] : unknown)] }[CoreName];
const values = <T>(input?: T[] | Record<string, T>): T[] => Array.isArray(input) ? input : Object.values(input ?? {});
const byId = <T extends { id: string }>(rows: T[]) => Object.fromEntries(rows.filter(r => r?.id).map(r => [r.id, r]));

const pick = (input: Fields, names: string[]) => Object.fromEntries(names.filter(k => input[k] !== undefined).map(k => [k, input[k]]));
/** Safe caller-facing diagnostic error surfaced directly through MCP tool responses. */
export class CoreToolUserError extends Error {
  constructor(message: string) { super(message); this.name = 'CoreToolUserError'; }
}

/** Exact session input must never fall through to a project launch or a new profile. */
function exactAskSession(a: AskArgs & CommonArgs) {
  const id = a.targetSessionId?.trim().replace(/^session:/i, '') || nativeSessionUuid(a.to);
  const parsed = parseScoutComposerRouteTarget(id ? `session:${id}` : a.to ?? '');
  if (parsed?.kind !== 'session_id') {
    if (a.targetSessionId) throw new CoreToolUserError('invalid session target');
    if (a.session === 'fork') throw new CoreToolUserError('session=fork requires an exact session target');
    return undefined;
  }
  if ((a.to && a.targetSessionId) || a.targetAgentId || a.targetLabel || a.profile || a.on?.trim().toLowerCase() === 'cloud') {
    throw new CoreToolUserError('an exact session cannot be combined with another target, profile or cloud launch');
  }
  const result = qualifyScoutSessionTarget(parsed, {
    host: a.on, sessionProjectPath: a.projectPath, forkIfLive: a.session === 'fork',
  });
  if (!result.ok) throw new CoreToolUserError(result.message);
  if ((a.completion || a.relation || a.runContract) && (result.target.host || result.target.forkIfLive)) {
    throw new CoreToolUserError('completion and contracted asks require a local target without a fork');
  }
  return result.target;
}

const PROMPT_FIELDS = new Set(['systemPrompt', 'system_prompt', 'prompt', 'instructions', 'persona', 'system']);

function sanitizeAgentRecord(agent: Agent, endpointsByAgent: Map<string, Fields[]>): Agent {
  const clean: Fields = { agentId: agent.id };
  for (const [key, value] of Object.entries(agent)) {
    if (PROMPT_FIELDS.has(key)) continue;
    if (key === 'metadata' && value && typeof value === 'object' && !Array.isArray(value)) {
      const cleanMeta: Record<string, unknown> = {};
      for (const [mk, mv] of Object.entries(value as Record<string, unknown>)) {
        if (!PROMPT_FIELDS.has(mk)) cleanMeta[mk] = mv;
      }
      clean.metadata = cleanMeta;
      continue;
    }
    clean[key] = value;
  }
  const endpoints = endpointsByAgent.get(String(agent.id ?? ''));
  if (endpoints && endpoints.length > 0) {
    const states = endpoints.map(ep => String(ep?.state ?? '').toLowerCase()).filter(Boolean);
    const hasHealthy = states.some(st => ['active', 'idle', 'ready', 'waiting', 'online', 'running'].includes(st));
    const allUnreachable = states.length > 0 && states.every(st => ['offline', 'stopped', 'unreachable', 'error', 'failed', 'disconnected'].includes(st));
    if (hasHealthy) clean.reachable = true;
    else if (allUnreachable) clean.reachable = false;
    if (states.length > 0) clean.endpointState = states[0];
  }
  return clean as Agent;
}

function inventory(rawActors: Agent[], rawEndpoints: Fields[]) {
  const endpointsByAgent = new Map<string, Fields[]>();
  for (const ep of rawEndpoints) {
    const owner = typeof ep?.agentId === 'string' ? ep.agentId : (typeof ep?.actorId === 'string' ? ep.actorId : undefined);
    if (!owner) continue;
    const list = endpointsByAgent.get(owner) ?? [];
    list.push(ep);
    endpointsByAgent.set(owner, list);
  }
  const agents = rawActors
    .filter(actor => actor && actor.kind === 'agent')
    .map(agent => sanitizeAgentRecord(agent, endpointsByAgent));
  return { agents, endpointsByAgent };
}

function waitGuidance(flightId: string) {
  const waitCommand = `scout wait ${flightId} --timeout 1800`;
  return { waitCommand, waitHint: `For waits >50s without polling loops, run \`${waitCommand}\` in the background (run_command / bash background) so your harness wakes you reactively on completion, or call wait again.` };
}

function channelId(name: string) {
  const normalized = name.trim().replace(/^#+/, '').toLowerCase().replace(/^channel\./, '').replace(/[^a-z0-9_.-]+/g, '-');
  const channel = normalized === 'shared' ? 'broadcast' : normalized;
  const naturalKey = channel === 'system' ? systemChannelNaturalKey(channel) : namedChannelNaturalKey(channel);
  return stableChannelId(naturalKey);
}
const query = (path: string, input: Fields) => {
  const q = new URLSearchParams(); for (const [k,v] of Object.entries(input)) if (v !== undefined && v !== null) {
    for (const item of Array.isArray(v) ? v : [v]) q.append(k, String(item));
  }
  return `${path}?${q}`;
};
const EXTERNAL_SESSION_TOOLS = new Set(['session_attach', 'session_get', 'session_poll', 'session_ack']);
export function selectCoreTools(selection: 'core' | readonly string[] = 'core'): Tool[] {
  const names = selection === 'core' ? [...SCOUT_MCP_CORE_TOOL_NAMES] : selection.map(name => resolveCanonicalMcpToolName(name));
  const unsupported = names.filter(name => !SCOUT_MCP_CORE_TOOL_NAMES.includes(name as never));
  if (!names.length || unsupported.length) throw new Error(`unsupported bridge tools: ${unsupported.join(', ') || '(empty list)'}`);
  return [...new Set(names)].map(name => {
    const tool = tools.find(t => t.name === name);
    if (!tool) throw new Error(`missing bridge tool: ${name}`);
    return tool;
  });
}
export class CoreHttpAdapter {
  readonly tools: Tool[];
  constructor(readonly options: { client: RuntimeHttpClient; principal: McpEventPrincipal; tools?: 'core' | readonly string[]; currentDirectory?: string; replyContext?: Record<string, unknown>; diagnosticsIdentityVerified?: boolean }) {
    this.tools = selectCoreTools(options.tools);
    principalSchema.parse(options.principal);
  }
  call(name: 'agent_resolve', input: unknown): Promise<Fields & { candidate: AgentIdentityCandidate | null }>;
  call(name: 'agent_search', input: unknown): Promise<Fields & { candidates: Agent[] }>;
  call(name: 'search', input: unknown): Promise<Fields & { results: ScoutSearchResultItem[]; coverage: Fields & { scopes: Record<ScoutSearchScope, ScoutSearchScopeStatus> } }>;
  call(name: 'flight_get' | 'wait', input: unknown): Promise<Fields & { flight: FlightRecord | null }>;
  call(name: 'ask', input: unknown): Promise<Fields & { ids: { invocationId?: string; messageId?: string } }>;
  call(name: 'work_update', input: unknown): Promise<Fields & { workItem?: CollaborationRecord }>;
  call(name: string, input?: unknown, signal?: AbortSignal, inlineBudget?: { cutoff: number; signal: AbortSignal }): Promise<Fields>;
  async call(requestedName: string, input: unknown = {}, signal?: AbortSignal, inlineBudget?: { cutoff: number; signal: AbortSignal }): Promise<Fields> {
    // A legacy tool name (SCOUT_MCP_TOOL_ALIASES) runs its canonical tool, only when this adapter serves it.
    const canonical = resolveCanonicalMcpToolName(requestedName);
    const tool = this.tools.find(t => t.name === canonical); if (!tool) throw new CoreToolUserError(`unsupported bridge tool: ${canonical}`);
    const checked = validators.getValidator<Fields>(tool.inputSchema as never)(input);
    if (!checked.valid) throw new CoreToolUserError(`invalid arguments for ${canonical}${checked.errorMessage ? `: ${checked.errorMessage}` : ''}`);
    const [name, a] = [canonical, { ...checked.data }] as CheckedCall;
    const p = this.options.principal; const senderId = p.agentId;
    if (a.senderId !== undefined && a.senderId !== senderId) throw new CoreToolUserError(`sender identity is pinned to the relay principal (@${senderId}); use identity_rename to change your Scout handle`);
    const currentDirectory = a.currentDirectory ?? this.options.currentDirectory ?? '/';
    // Start the relay clock before node lookup and delivery, not at the first poll.
    if (name === 'ask' && (a.wait || a.replyMode === 'inline')) {
      inlineBudget = { cutoff: Date.now() + 55_000, signal: AbortSignal.timeout(55_000) };
    }
    const requestSignal = inlineBudget && name === 'ask'
      ? signal ? AbortSignal.any([signal, inlineBudget.signal]) : inlineBudget.signal
      : signal;
    const request = <T = Fields>(path: string, body?: unknown) => this.options.client.request<T>(path, body, requestSignal);
    const listSpine = async <K extends keyof Collections>(collection: K, params: Record<string, string> = {}): Promise<Collections[K][]> => {
      const segment = collection === 'node' ? 'nodes' : collection;
      const items: Collections[K][] = [];
      let before: string | undefined;
      const seenCursors = new Set<string>();
      for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
        const page = await request(query(`/v1/${segment}`, { limit: '250', ...params, ...(before ? { before } : {}) }));
        if (Array.isArray(page?.items)) {
          items.push(...page.items);
        }
        if (!page?.hasMore) break;
        const cursor = page.nextCursor ?? page.nextBefore;
        const nextCursor = typeof cursor === 'string' ? cursor.trim() : '';
        if (!nextCursor || nextCursor === before || seenCursors.has(nextCursor)) throw new CoreToolUserError(`Invalid runtime pagination for ${segment}`);
        seenCursors.add(nextCursor);
        before = nextCursor;
      }
      return items;
    };
    const context = { currentDirectory, brokerUrl: this.options.client.origin, senderId };
    if (EXTERNAL_SESSION_TOOLS.has(name)) return request(`/v1/external-sessions/${name.slice('session_'.length)}`, { ...a, ownerId: senderId });
    const runtimeHealthy = async () => {
      const timeout = AbortSignal.timeout(2000);
      try {
        const health = await this.options.client.request('/health', undefined, signal ? AbortSignal.any([signal, timeout]) : timeout);
        return health?.ok === true;
      } catch { return false; }
    };
    const runtimeDown = { ok: false, layer: 'local_runtime', nextAction: 'Run scout doctor on the host and restart the local runtime.' };
    if (name === 'whoami') return { senderId, defaultSenderId: senderId, ...((await runtimeHealthy()) ? { ok: true } : runtimeDown) };
    if (name === 'current_reply_context') return { active: !!this.options.replyContext, context: this.options.replyContext ?? null };
    if (name === 'feedback_send') {
      if (a.noteOnly && (a.diagnostics || a.image || a.images?.length)) {
        throw new CoreToolUserError('noteOnly feedback cannot include diagnostics or screenshots.');
      }
      // Bridge reports with diagnostics off already omit sender and system details.
      // Provenance is constructor state from the authenticated envelope, never a tool argument.
      const saved = await request('/v1/mesh/bridge/feedback/collect', { message: a.note, diagnostics: a.diagnostics === true && this.options.diagnosticsIdentityVerified !== false, principal: p });
      // Never upload a minimal note unless this runtime confirms it excluded diagnostics.
      if (a.localOnly || (a.noteOnly && saved.diagnosticsIncluded !== false)) return saved;
      try { return { ...saved, ...await request('/v1/mesh/bridge/feedback/upload', { id: saved.id, principal: p }) }; }
      catch { return saved; } // A failed upload never switches to local-operator provenance.
    }
    if (name === 'tail_events') return { ...context, ...await request(query('/v1/tail/recent', { limit: a.limit ?? 80, ...pick(a, ['sources','kinds','sessionId','project','cwd','query']), transcripts: a.transcripts ? '1' : '0' })) };
    if (name === 'broker_feed') return { ...context, ...await request(query('/v1/broker/messages', { agentId: a.agentId ?? senderId, ...pick(a,['since','limit']), includeAcknowledged: a.includeAcknowledged ? '1' : undefined })) };
    if (name === 'message_inbox' || name === 'message_channel') {
      const filter = name === 'message_inbox' ? { participantId: senderId, inboxOnly: '1' } : { conversationId: channelId(a.channel ?? 'shared') };
      const messages = await request(query('/v1/messages', { ...filter, limit: a.limit ?? 20, since: a.since }));
      return { ...context, ...filter, limit: a.limit ?? 20, since: a.since ?? null, messages };
    }
    if (name === 'search') {
      const now = Date.now();
      const scopes = normalizeScoutSearchScopes(a.scope, ['agents', 'hosts', 'sessions']);
      const scopeSet = new Set<ScoutSearchScope>(scopes);
      const terms = normalizeScoutSearchTerms(a.query);
      const filters = extractScoutSearchFilters(a);
      const limit = Math.max(1, Math.min(50, Math.floor(Number(a.limit ?? 10) || 10)));
      const scopeStatus: Record<ScoutSearchScope, ScoutSearchScopeStatus> = {
        agents: scopeSet.has('agents') ? 'checked' : 'not_requested',
        sessions: scopeSet.has('sessions') ? 'unavailable' : 'not_requested',
        hosts: scopeSet.has('hosts') ? 'checked' : 'not_requested',
        rooms: scopeSet.has('rooms') ? 'unavailable' : 'not_requested',
      };
      let radarTruncated = false;

      // Also load agent/endpoint inventory when sessions are requested so linked-session
      // routability is verified against live endpoint reachability rather than assumed.
      const needAgentInventory = scopeSet.has('agents') || scopeSet.has('sessions');
      const loadAgents = needAgentInventory
        ? Promise.all([listSpine('actor', { kind: 'agent' }), listSpine('endpoint')])
            .catch(() => {
              if (scopeSet.has('agents')) scopeStatus.agents = 'error';
              return [[], []] as [Agent[], Fields[]];
            })
        : Promise.resolve([[], []] as [Agent[], Fields[]]);

      const loadNodes = scopeSet.has('hosts')
        ? listSpine('node').catch(() => {
            scopeStatus.hosts = 'error';
            return [];
          })
        : Promise.resolve([]);

      const loadSessions = scopeSet.has('sessions')
        ? (async (): Promise<RadarSession[]> => {
            try {
              const cutoffMs = parseScoutSearchSinceMs(filters.since, now);
              const maxAgeSeconds = cutoffMs !== undefined
                ? Math.max(1, Math.min(365 * 86_400, Math.ceil((now - cutoffMs) / 1_000)))
                : undefined;
              const radar = await request(query('/v1/observed-sessions/radar', {
                limit: 50,
                ...(filters.project ? { project: filters.project } : {}),
                ...(filters.state === 'active' || filters.state === 'working' ? { activeOnly: '1' } : {}),
                ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
              }));
              const availability = radar && typeof radar === 'object' ? String(radar.availability ?? '') : '';
              if (availability !== 'available' && availability !== 'partial') {
                scopeStatus.sessions = 'unavailable';
                return [];
              }
              scopeStatus.sessions = 'checked';
              radarTruncated = Boolean(radar.truncated || availability === 'partial');
              return Array.isArray(radar.sessions) ? radar.sessions : [];
            } catch (error) {
              scopeStatus.sessions = error instanceof RuntimeHttpError && error.status === 404 ? 'unavailable' : 'error';
              return [];
            }
          })()
        : Promise.resolve([]);

      const [[rawActors, rawEndpoints], nodes, radarSessions] = await Promise.all([
        loadAgents,
        loadNodes,
        loadSessions,
      ]);
      const results: ScoutSearchResultItem[] = [];
      const totalByScope: Partial<Record<ScoutSearchScope, number>> = {};

      const { agents, endpointsByAgent } = inventory(rawActors, rawEndpoints);
      const reachable = new Map(agents.map(agent => [String(agent.id ?? '').trim(), agent.reachable === true]));

      if (scopeSet.has('agents') && scopeStatus.agents === 'checked') {
        let agentTotal = 0;
        for (const agent of agents) {
          const epState = typeof agent.endpointState === 'string' ? agent.endpointState.toLowerCase() : '';
          const state: ScoutSearchResultItem['state'] =
            epState === 'working' || epState === 'running' ? 'working'
              : agent.reachable === true || epState === 'active' || epState === 'online' || epState === 'ready' ? 'active'
                : epState === 'idle' || epState === 'waiting' ? 'idle'
                  : agent.reachable === false || epState === 'offline' || epState === 'stopped' ? 'offline'
                    : 'unknown';
          const meta = (agent.metadata && typeof agent.metadata === 'object' ? agent.metadata : {}) as Fields;
          const handle = typeof agent.handle === 'string' ? agent.handle : String(agent.id ?? '');
          const selector = typeof agent.selector === 'string' ? agent.selector : (handle ? `@${handle}` : null);
          const endpoints = endpointsByAgent.get(String(agent.id ?? '')) ?? [];
          const latestEndpointSeen = endpoints.reduce<number>((best, ep) => {
            const ts = typeof ep?.lastSeenAt === 'number' ? ep.lastSeenAt : (typeof ep?.updatedAt === 'number' ? ep.updatedAt : 0);
            return ts > best ? ts : best;
          }, 0);
          const rawSeen = latestEndpointSeen || (typeof agent.updatedAt === 'number' ? agent.updatedAt : 0);
          const lastSeenAt = rawSeen > 0 ? new Date(rawSeen).toISOString() : null;
          // Sanitize local project paths to project basenames on hosted bridge responses.
          const rawProject = typeof meta.projectRoot === 'string' && meta.projectRoot.trim()
            ? basename(meta.projectRoot.trim())
            : (typeof meta.project === 'string' && meta.project.trim() ? basename(meta.project.trim()) : null);
          const match = matchAndScoreSearchCandidate({
            id: String(agent.id ?? ''),
            handle,
            displayName: typeof agent.displayName === 'string' ? agent.displayName : handle,
            selector,
            node: typeof meta.nodeQualifier === 'string' ? meta.nodeQualifier : (typeof agent.homeNodeId === 'string' ? agent.homeNodeId : null),
            harness: typeof meta.harness === 'string' ? meta.harness : (typeof agent.harness === 'string' ? agent.harness : null),
            model: typeof meta.model === 'string' ? meta.model : (typeof agent.model === 'string' ? agent.model : null),
            project: rawProject,
            transport: typeof meta.transport === 'string' ? meta.transport : 'local',
            state,
            lastSeenAt,
            detail: typeof meta.summary === 'string' ? meta.summary : null,
          }, terms, filters, now);
          if (!match.matched) continue;
          agentTotal += 1;
          const agentId = String(agent.id ?? handle);
          results.push({
            kind: 'agent',
            id: agentId,
            source: 'host',
            address: agentId ? `id:${agentId}` : (selector ?? (handle ? `@${handle}` : null)),
            displayName: typeof agent.displayName === 'string' ? agent.displayName : handle,
            handle,
            selector,
            state,
            routable: agent.reachable !== false,
            node: typeof meta.nodeQualifier === 'string' ? meta.nodeQualifier : (typeof agent.homeNodeId === 'string' ? agent.homeNodeId : null),
            harness: typeof meta.harness === 'string' ? meta.harness : (typeof agent.harness === 'string' ? agent.harness : null),
            model: typeof meta.model === 'string' ? meta.model : (typeof agent.model === 'string' ? agent.model : null),
            project: rawProject,
            transport: typeof meta.transport === 'string' ? meta.transport : 'local',
            ...(lastSeenAt ? { lastSeenAt } : {}),
            matchedOn: match.matchedOn,
            score: match.score,
            ...(typeof meta.summary === 'string' ? { detail: meta.summary } : {}),
          });
        }
        totalByScope.agents = agentTotal;
      }

      if (scopeSet.has('hosts') && scopeStatus.hosts === 'checked') {
        let hostTotal = 0;
        for (const n of nodes) {
          if (!n || typeof n.id !== 'string') continue;
          const name = String(n.name ?? n.hostName ?? n.id);
          const supportsTasks = Array.isArray(n.capabilities) && n.capabilities.includes(SCOUT_TASKS_CAPABILITY);
          const lastSeenAt = typeof n.lastSeenAt === 'number' ? new Date(n.lastSeenAt).toISOString() : (typeof n.lastSeenAt === 'string' ? n.lastSeenAt : null);
          const state: ScoutSearchResultItem['state'] = supportsTasks ? 'active' : 'idle';
          const match = matchAndScoreSearchCandidate({
            id: n.id,
            handle: name,
            displayName: name,
            node: n.id,
            transport: 'local',
            state,
            lastSeenAt,
          }, terms, filters, now);
          if (!match.matched) continue;
          hostTotal += 1;
          results.push({
            kind: 'host',
            id: n.id,
            source: 'mesh',
            address: name,
            displayName: name,
            state,
            routable: supportsTasks,
            node: n.id,
            lastSeenAt,
            matchedOn: match.matchedOn,
            score: match.score,
            detail: supportsTasks
              ? `Host online. Start work with ask({ projectPath: "<abs-path-on-host>", harness: "<claude|codex|antigravity>", body: "..." })`
              : `Host visible (task dispatch not advertised on this node).`,
          });
        }
        totalByScope.hosts = hostTotal;
      }

      if (scopeSet.has('sessions') && scopeStatus.sessions === 'checked') {
        let sessionTotal = 0;
        for (const row of radarSessions) {
          const identity = row?.identity;
          const nodeId = typeof identity?.nodeId === 'string' ? identity.nodeId.trim() : '';
          const harness = typeof identity?.harness === 'string' ? identity.harness.trim() : '';
          const nativeSessionId = typeof identity?.nativeSessionId === 'string' ? identity.nativeSessionId.trim() : '';
          if (!nodeId || !harness || !nativeSessionId) continue;
          const ref = `${nodeId}/${harness}/${nativeSessionId}`;
          const rawState = String(row?.activity?.state ?? 'unknown').toLowerCase();
          const state: ScoutSearchResultItem['state'] =
            rawState === 'working' || rawState === 'waiting_for_approval' ? 'working'
              : rawState === 'idle' ? 'idle'
                : rawState === 'errored' ? 'offline'
                  : 'unknown';
          const links = Array.isArray(row?.links) ? row.links : [];
          const agentLinks = links
            .filter((link) => link?.kind === 'agent' && typeof link?.id === 'string' && link.id.trim())
            .map((link) => String(link.id).trim());
          // Require an exact, verified, reachable host agent link before advertising routability;
          // use unambiguous host-pinned `id:<agentId>` so a same-named cloud peer cannot intercept.
          const reachableLinks = agentLinks.filter(id => reachable.get(id));
          const verifiedLink = reachableLinks.length === 1 ? reachableLinks[0] : undefined;
          // Keep hosted session projection deliberately narrow: safe routing metadata only
          // (no raw prompts, headlines, goals, file lists, blockers, or home paths).
          const rawRepo = typeof row?.repoName === 'string' ? row.repoName.trim() : '';
          const rawCwd = typeof row?.cwd === 'string' ? row.cwd.trim() : '';
          const project = rawRepo || (rawCwd ? basename(rawCwd) : null);
          const nickname = typeof row?.agentNickname === 'string' && row.agentNickname.trim() ? row.agentNickname.trim() : null;
          const handle = verifiedLink ?? agentLinks[0] ?? nickname ?? nativeSessionId;
          const displayName = project ? `${harness} · ${project}` : `${harness} · ${nativeSessionId.slice(0, 12)}`;
          const model = typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null;
          const lastSeenAt = typeof row?.activity?.lastActivityAt === 'number'
            ? new Date(row.activity.lastActivityAt).toISOString()
            : null;
          const routable = Boolean(verifiedLink) && state !== 'offline';
          const address = routable && verifiedLink ? `id:${verifiedLink}` : null;
          const detail = routable && address
            ? `Live ${harness} session linked to host agent ${address}. Ask directly with ask({ to: "${address}", body: "..." }).`
            : `Live observed ${harness} session (not directly askable). Start work on this host with ask({ projectPath: "<abs-path-on-host>", harness: "${harness}", body: "..." }).`;
          const match = matchAndScoreSearchCandidate({
            id: ref,
            handle,
            displayName,
            selector: address ?? ref,
            node: nodeId,
            harness,
            model,
            project,
            transport: 'local',
            state,
            lastSeenAt,
          }, terms, filters, now);
          if (!match.matched) continue;
          sessionTotal += 1;
          results.push({
            kind: 'session',
            id: ref,
            source: 'host',
            address,
            displayName,
            handle,
            state,
            routable,
            node: nodeId,
            harness,
            model,
            project,
            transport: 'local',
            ...(lastSeenAt ? { lastSeenAt } : {}),
            matchedOn: match.matchedOn,
            score: match.score,
            detail,
          });
        }
        totalByScope.sessions = sessionTotal;
      }

      const sorted = sortScoutSearchResults(results);
      const sliced = sorted.slice(0, limit);
      const hostScopes = scopes.filter((scope) => scope !== 'rooms');
      const hostDegraded = hostScopes.some((scope) => scopeStatus[scope] === 'error' || scopeStatus[scope] === 'unavailable');
      // Omit host-local `currentDirectory` and `brokerUrl` from hosted search responses.
      return {
        ...(hostScopes.length && hostScopes.every(scope => scopeStatus[scope] === 'error') && !(await runtimeHealthy()) ? runtimeDown : {}),
        query: terms,
        scopes,
        results: sliced,
        coverage: {
          scopes: scopeStatus,
          host: hostDegraded ? 'unverified' : 'checked',
          truncated: sorted.length > sliced.length || radarTruncated,
          totalByScope,
        },
      };
    }

    if (name === 'agent_search' || name === 'agent_resolve') {
      // Discovery reads only Spine actor, endpoint, and (for search) node collections.
      const [rawActors, rawEndpoints, nodes] = await Promise.all([
        listSpine('actor', { kind: 'agent' }),
        listSpine('endpoint'),
        name === 'agent_search' ? listSpine('node') : Promise.resolve([]),
      ]);
      const { agents } = inventory(rawActors, rawEndpoints);
      const term = String(a.query ?? a.label ?? '').trim().replace(/^@/, '').toLowerCase();
      let candidates: (Agent | AgentIdentityCandidate)[] = agents.filter(v => [v.id,v.name,v.label,v.displayName,v.handle,v.selector].some(s => typeof s === 'string' && (name === 'agent_resolve' ? s.replace(/^@/,'').toLowerCase() === term : s.toLowerCase().includes(term))));
      let kind = candidates.length === 1 ? 'resolved' : candidates.length ? 'ambiguous' : 'unresolved';
      if (name === 'agent_resolve') {
        const identity = parseAgentIdentity(a.label);
        if (identity) {
          const identities = agents.map(agent => ({ ...agent, agentId: agent.id, definitionId: agent.definitionId ?? agent.id,
            aliases: [agent.name,agent.displayName,agent.selector,agent.handle].filter((v): v is string => typeof v === "string" && !!v),
            profile: agent.metadata?.profile ?? agent.profile, model: agent.metadata?.model ?? agent.model, harness: agent.metadata?.harness ?? agent.harness }));
          const diagnosis = diagnoseAgentIdentity(identity, identities);
          if (diagnosis.kind === 'resolved') { candidates = [diagnosis.match];kind = 'resolved'; }
          else if (diagnosis.kind === 'ambiguous') { candidates = diagnosis.candidates;kind = 'ambiguous'; }
        }
      }
      const total = candidates.length, limit = a.limit ?? 50;
      candidates = candidates.slice(0, limit);
      const machines = nodes.filter(n => n && typeof n.id === 'string')
        .filter(n => !term || [n.id,n.name,n.hostName].some(v => typeof v === 'string' && v.toLowerCase().includes(term)))
        .map(n => ({ nodeId: n.id, name: n.name ?? n.hostName ?? n.id, lastSeenAt: n.lastSeenAt ?? null,
          supportsTasks: Array.isArray(n.capabilities) && n.capabilities.includes(SCOUT_TASKS_CAPABILITY) }));
      return name === 'agent_search' ? { ...context, query: term, candidates, machines: machines.slice(0,limit),
        coverage: { source: 'runtime_registry', liveReachabilityChecked: false, candidatesTotal: total, candidatesTruncated: total > limit, machinesTotal: machines.length, machinesTruncated: machines.length > limit } }
        : { ...context, label: a.label, kind, candidate: kind === 'resolved' ? candidates[0] : null, candidates };
    }

    if (name === 'flight_get' || name === 'wait') {
      // Poll for at most 50s. All reads share one cutoff, leaving 5s for relay delivery.
      const budget = inlineBudget?.signal ?? AbortSignal.timeout(55_000);
      const readSignal = signal ? AbortSignal.any([signal, budget]) : budget;
      const read = <T = unknown>(path: string) => this.options.client.request<T>(path, undefined, readSignal);
      const deadline = Math.min(
        Date.now() + (name === 'wait' ? Math.min(a.timeoutSeconds ?? 30, 50) * 1000 : 0),
        inlineBudget ? inlineBudget.cutoff - 5_000 : Infinity,
      );
      let flight: FlightRecord | undefined, lifecycle: unknown;
      try {
        do {
          readSignal.throwIfAborted();
          try { flight = (await read<{ flight?: FlightRecord }>(`/v1/flights/${encodeURIComponent(a.flightId)}`)).flight; }
          catch (error) { if (error instanceof RuntimeHttpError && error.status === 404) flight = undefined; else throw error; }
          if (!flight || ['completed','failed','cancelled'].includes(flight.state) || Date.now() >= deadline) break;
          await delay(Math.min(500, deadline - Date.now()), undefined, { signal: readSignal });
        } while (true);
        if (flight?.invocationId) lifecycle = await read(`/v1/invocations/${encodeURIComponent(flight.invocationId)}/lifecycle`);
      } catch (error) {
        // Preserve the last flight and retry guidance only on our own deadline.
        if (!budget.aborted || signal?.aborted) throw error;
      }
      const terminal = !!flight && ['completed','failed','cancelled'].includes(flight.state);
      const output = flight?.output ?? null;
      // The reply text is carried once, at the top level; drop the identical copy from the returned flight.
      let returned = flight ?? null;
      if (returned && typeof returned.output === 'string' && returned.output.length > 0 && returned.output === output) {
        const { output: _duplicate, ...rest } = returned; returned = rest;
      }
      const guidance = terminal ? undefined : waitGuidance(a.flightId);
      return { ...context, flightId: a.flightId, found: !!flight, flight: returned, lifecycle: lifecycle ?? null,
        terminal, output, error: flight?.error ?? null,
        waitStatus: name === 'flight_get' ? 'not_requested' : terminal ? 'completed' : 'timed_out',
        ...(guidance && { ...guidance, nextAction: guidance.waitHint }) };
    }
    if (name === 'label_brief' || name === 'label_feed') {
      const [collaborationRecords, flights, invocations, messages] = await Promise.all([
        request<CollaborationRecord[]>('/v1/collaboration/records'),
        listSpine('flight'),
        listSpine('invocation'),
        name === 'label_feed' ? listSpine('message') : Promise.resolve([]),
      ]);
      const s = { collaborationRecords, flights: byId(flights), invocations: byId(invocations), messages: byId(messages) };
      if (name === 'label_brief') return { ...context, ...labelBrief(s,a.label) };
      const ids = matchingLabelWorks(s,a.label).map(v => v.id).slice(0,128);
      const events = [];
      for (const recordId of ids) events.push(...values(await request<CollaborationEvent[]>(query('/v1/collaboration/events', { recordId, limit: a.limit ?? 100 }))));
      return { ...context, ...labelFeed(s,a.label,events,a.since,a.limit) };
    }

    if (name === 'work_update') {
      const result = await request<Fields & { record?: CollaborationRecord }>('/v1/work/update', {
        ...pick(a.work, ['workId','title','summary','state','acceptanceState','ownerId','nextMoveOwnerId','priority','labels','waitingOn','progress','metadata','eventSummary','expectedRevision','requestId']),
        actorId: senderId,
        source: 'scout-mesh-http',
      });
      return { ...context, usedBroker: true, workItem: result.record, workId: result.workId ?? result.record?.id, revision: result.revision };
    }
    // The runtime decides every move; the relay principal is always the mover or reviewer.
    if (name === 'work_retry') return request('/v1/work/retry', pick(a, ['workId','attempt']));
    if (name === 'work_move') {
      const result = await request<WorkMoveResponse>('/v1/work/move', { ...pick(a, ['workId','to','note','waitingOn','evidence','claim','dryRun']), actorId: senderId });
      return { senderId, applied: result.applied, verdict: result.decision.verdict, from: result.decision.from, to: result.decision.to,
        state: result.decision.toState, review: result.decision.review,
        reasons: values(result.decision.reasons).filter(r => r.outcome === 'fail').map(r => `${r.shadow ? 'shadow ' : ''}${r.effect}: ${r.message}`),
        moveId: result.move?.id ?? null, revision: result.move?.revision ?? null };
    }
    if (name === 'work_review') {
      const result = await request('/v1/work/review', { ...pick(a, ['workId','moveId','revision','verdict','note']), actorId: senderId });
      return { senderId, status: result.status, station: result.station ?? null };
    }
    if (name === 'work_lifecycle') {
      const workId = typeof a.workId === 'string' && a.workId.trim() ? a.workId.trim() : undefined;
      const read = await request<{ lifecycles: WorkLifecycleSummary[]; position?: Fields }>(query('/v1/work/lifecycles', { workId }));
      const moves = workId ? values((await request<{ moves: WorkMoveRecord[] }>(query('/v1/work/moves', { workId, limit: 20 }))).moves) : [];
      return {
        lifecycles: values(read.lifecycles).map(({ lifecycle }) => ({ id: lifecycle.id, name: lifecycle.name, version: lifecycle.version,
          stations: values(lifecycle.stations).map(s => ({ id: s.id, name: s.name, state: s.state,
            rules: values(s.rules).map(r => `${r.effect}: ${r.message}`), judges: values(s.judges).map(j => j.criterion) })) })),
        position: read.position ? pick(read.position, ['workId','lifecycleId','station','stationName','state','reviewPending','revision','next']) : null,
        moves: moves.map(m => ({ id: m.id, from: m.from, to: m.to, moverId: m.moverId, verdict: m.verdict, review: m.review,
          revision: m.revision ?? null, note: m.note ?? null, at: m.createdAt })),
      };
    }
    if (name === 'reply') {
      if (a.promptFile) throw new Error('promptFile paths are host-local; pass inline body over remote MCP or run through a local Scout client');
      if (typeof a.body !== 'string' || !a.body.trim()) throw new CoreToolUserError('reply requires body');
      try { validateTaskReply(a); } catch (error) { throw new CoreToolUserError((error as Error).message); }
      if (a.sessionId || a.deliveryId || a.replyToken) {
        // The external mailbox contract has no blocked state; refuse before HTTP, as the local MCP does.
        if (a.waitingOn) throw new CoreToolUserError('waitingOn is not available on external mailbox replies');
        if (!a.ref || !a.sessionId || !a.deliveryId || a.image)
          throw new Error('external reply requires its exact task and correlated return address');
        if (a.points?.length && !(await request<{ capabilities?: string[] }>('/v1/node')).capabilities?.includes(REPLY_POINTS_CAPABILITY))
          throw new Error(`runtime requires ${REPLY_POINTS_CAPABILITY} for reply points`);
        return request('/v1/external-sessions/reply', { ...pick(a, ['sessionId','deliveryId','replyToken','body','ref','progress','failed','points','attachments']), requestId: a.requestId ?? `external-${createHash("sha256").update(JSON.stringify([a.deliveryId, a.progress ? ["progress", a.body] : ["final"]])).digest("hex")}`, ownerId: senderId });
      }
      const node = await request<{ capabilities?: string[] }>('/v1/node');
      if (!node.capabilities?.includes(SCOUT_TASKS_CAPABILITY)) throw new Error(`runtime requires ${SCOUT_TASKS_CAPABILITY}`);
      if (a.points?.length && !node.capabilities.includes(REPLY_POINTS_CAPABILITY)) throw new Error(`runtime requires ${REPLY_POINTS_CAPABILITY} for reply points`);
      if (a.image) throw new Error('image paths are host-local; submit inline evidence through a local Scout client');
      return request('/v1/messages/reply', { ...pick(a, ['ref','to','progress','failed','waitingOn','points','body','attachments']),
        requestId: a.requestId ?? `reply-${randomUUID()}`, senderId });
    }
    if (name === 'ask') {
      const isAsk = !a.fyi, operator = a.operator === true;
      if (a.callback) throw new Error('callback paths are host-local; send the ask through a local Scout client');
      if (a.decision) throw new Error('decision cards read local pictures; send the ask through a local Scout client');
      if (a.attachDiff !== undefined && a.attachDiff !== false) throw new Error('attachDiff is host-local; send the ask through a local Scout client');
      if (Array.isArray(a.attachFiles) && a.attachFiles.length > 0) throw new Error('attachFiles paths are host-local; send the ask through a local Scout client');
      if (a.promptFile) throw new Error('promptFile paths are host-local; pass inline body over remote MCP or run through a local Scout client');
      if (typeof a.body !== 'string' || !a.body.trim()) throw new CoreToolUserError('ask requires body');
      if (a.role && !a.to && !a.targetSessionId && !a.targetAgentId && !a.targetLabel && !a.runtime && !a.harness && !a.profile && !operator && !a.ref && !a.continue && !a.channel) {
        throw new Error('crew.json role bindings are host-local; pass an explicit runtime or target, or send the ask through a local Scout client');
      }
      if (!a.projectPath && !a.on && !operator && !a.ref && !a.continue && !a.channel && !a.to && !a.targetSessionId && !a.targetAgentId && !a.targetLabel
        && (a.runtime || a.harness || a.model || a.reasoningEffort || a.profile)) {
        // A portable client can default only to a project configured on the bridge.
        const project = this.options.currentDirectory;
        if (!project || project === '/') throw new Error('runtime launch requires an explicit projectPath');
        a.projectPath = project;
      }
      const task = { version: 1, ...pick(a, ['operator','ref','continue','cancel','steer','fyi','notify','defaultAction','options','permission','because','skill','window','subject']) } as import('@openscout/protocol').ScoutTaskAsk;
      const session = exactAskSession(a);
      validateTaskAsk(task, {
        to: a.to ?? a.targetSessionId, channel: a.channel, relation: Boolean(a.relation),
        capability: !session && !a.continue && Boolean(a.projectPath || a.profile),
        execution: Boolean(a.model || a.reasoningEffort || a.runtime || a.placement || (session
          ? a.session === 'fork' || a.session === 'new' || a.workspace === 'new_worktree'
          : a.harness || a.on || a.projectPath)),
      });
      const node = await request<{ capabilities?: string[] }>('/v1/node');
      if (!node.capabilities?.includes(SCOUT_TASKS_CAPABILITY)) throw new Error(`runtime requires ${SCOUT_TASKS_CAPABILITY}`);
      if (a.image) throw new Error('image paths are host-local; submit inline evidence through a local Scout client');
      if (a.runContract !== undefined) {
        if (!node.capabilities?.includes(RUN_CONTRACT_SCHEMA)) {
          throw new CoreToolUserError(`runtime requires ${RUN_CONTRACT_SCHEMA} for contracted asks`);
        }
        if (!isAsk || operator || a.continue || a.ref || a.on || a.channel) {
          throw new CoreToolUserError('runContract requires a new ask to a local agent');
        }
        // The portable adapter cannot launch workload-scoped executions.
        if (a.workload || a.executionMode === 'workload') throw new CoreToolUserError('Send a workload contract through a local Scout client');
        try {
          a.runContract = parseRunContractInput(a.runContract, { ask: true, requesterId: senderId });
        } catch (error) {
          throw new CoreToolUserError((error as Error).message);
        }
      }
      a.requestId ??= `ask-${randomUUID()}`;
      if (!session && a.on && !a.continue && (!a.projectPath || a.to || a.targetSessionId || a.profile)) throw new Error('on requires projectPath and cannot combine with an exact target or profile');
      if (a.continue && (a.on || a.projectPath)) task.successor = { host: a.on, projectPath: a.projectPath };
      let target: ScoutRouteTarget | null;
      if (a.ref || a.continue) target = { kind: 'binding_ref', ref: a.ref ?? a.continue ?? '' };
      else if (operator) target = { kind: 'agent_id', agentId: 'operator' };
      else if (a.targetAgentId) target = { kind: 'agent_id', agentId: a.targetAgentId };
      else if (session) target = session;
      else if (a.profile && a.projectPath) target = { kind: 'runtime_profile', profile: a.profile, projectPath: a.projectPath };
      else if (a.projectPath) target = { kind: 'project_path', projectPath: a.projectPath, ...(a.on ? { host: a.on } : {}) };
      else target = parseScoutComposerRouteTarget(a.to ?? a.targetLabel ?? (a.channel ? `channel:${a.channel}` : ''));
      if (!target) throw new Error('one explicit target or project is required');
      if ((a.completion || a.relation) && (!a.requestId || !['agent_id','session_id'].includes(target.kind))) throw new Error('completion requires requestId and an exact target');
      let execution = pick(a,['harness','model','reasoningEffort','placement']);
      if (a.harness) execution.harness = normalizeScoutLaunchableHarness(a.harness);
      if (a.runtime) {
        const spec = parseScoutRuntimeSpec(a.runtime);if (!spec.ok) throw new Error(`invalid runtime specification: ${spec.error}`);
        for (const [key,value] of Object.entries(spec.value)) if (execution[key] !== undefined && String(execution[key]).toLowerCase() !== value.toLowerCase()) throw new Error(`conflicting runtime field ${key}`);
        execution = { ...spec.value, ...execution };
      }
      if (target.kind === 'session_id') a.targetSessionId = target.sessionId;
      const body = a.body;
      if (target.kind === 'route_alias' && (a.aliasProject || a.aliasHost)) target = { ...target, scope: { ...(a.aliasProject ? { projectRoot: a.aliasProject } : {}), ...(a.aliasHost ? { authorityNodeId: a.aliasHost } : {}) } } as typeof target;
      const intent = 'task_ask';
      const workRecordId = a.workItem ? a.requestId ? `work-request-${createHash('sha256').update(JSON.stringify([senderId,a.requestId])).digest('hex')}` : `work.${randomUUID()}` : undefined;
      const metadata = { source: 'scout-mesh-http', ...(a.workspace ? { askWorkspace: a.workspace } : {}),
        ...(workRecordId ? { collaborationRecordId: workRecordId, workId: workRecordId } : {}),
        ...(a.labels ? { labels: a.labels } : {}), ...(a.replyToSessionId ? { replyToSessionId: a.replyToSessionId } : {}),
        replyMode: a.wait ? 'inline' : a.replyMode ?? 'notify', senderContext: { agentId: senderId, cwd: currentDirectory } };
      let result: Fields & { flight?: FlightRecord; message?: MessageRecord; conversation?: Fields; workItem?: Fields };
      try {
        result = await request('/v1/deliver', { caller: { actorId: senderId, currentDirectory, metadata: { source: 'scout-mesh-http' } }, target, body, intent, task,
          ...pick(a,['requestId','runContract','completion','relation','targetSessionId','replyToSessionId','traceparent','labels','channel']),
          ...(isAsk && !a.ref && !operator ? { execution: { ...execution, session: a.targetSessionId ? 'existing' : 'new' } } : {}), ...(operator ? {} : { ensureAwake: isAsk || a.wake === true }), ...(a.shouldSpeak ? { speechText: body } : {}),
          ...(a.workItem ? { collaborationRecordId: workRecordId, workItem: { id: workRecordId, ...a.workItem } } : {}),
          messageMetadata: isAsk ? metadata : { source: 'scout-mesh-http' }, ...(isAsk ? { invocationMetadata: metadata } : {}),
        });
      } catch (error) {
        if (error instanceof RuntimeHttpError && (error.code === 'target_unroutable' || error.code === 'agent_not_found')) {
          const targetLabel = a.to ?? a.targetLabel ?? a.targetAgentId ?? a.ref ?? 'target';
          throw new CoreToolUserError(`${error.code}: no agent matches ${targetLabel}`);
        }
        throw error;
      }
      // An older runtime may have replaced the one we queried before delivery.
      if (a.runContract && result.kind === 'delivery' && !result.workItem?.runContract) {
        throw new CoreToolUserError(`Contract missing from delivery receipt. Work may have started. Recover request ${a.requestId} before retrying.`);
      }
      const flightId = result.flight?.id ?? result.flightId;
      const inline = isAsk && (a.wait || a.replyMode === 'inline') && flightId ? await this.call('wait', { flightId, timeoutSeconds: a.timeoutSeconds ?? 30 }, signal, inlineBudget) : undefined;
      return { ...context, ...result, ...(inline ? { flight: inline.flight, waitStatus: inline.waitStatus } : {}), flightId,
        ...(isAsk && flightId && !inline?.terminal ? waitGuidance(String(flightId)) : {}),
        ids: { flightId, invocationId: result.flight?.invocationId ?? result.invocationId, messageId: result.message?.id ?? result.messageId, conversationId: result.conversation?.id ?? result.conversationId }, usedBroker: true };
    }
    throw new Error(`unsupported bridge tool: ${canonical}`);
  }
  server() {
    const server = new Server({ name: 'scout-mesh', version: '0.3.9' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.tools }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      try { const result = await this.call(request.params.name, request.params.arguments, extra.signal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result && typeof result === 'object' && !Array.isArray(result) ? result : { result } }; }
      catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof TaskClosedError || error instanceof CoreToolUserError
        ? error.message
        : error instanceof RuntimeHttpError ? `Scout tool ${request.params.name}: ${error.message}`
        : error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? `Scout tool ${request.params.name}: runtime request timed out or was cancelled`
        : `Scout tool ${request.params.name} failed; inspect the bridge logs for runtime transport errors.` }] }; }
    });
    return server;
  }
}
