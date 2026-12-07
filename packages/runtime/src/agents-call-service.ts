import { randomBytes } from "node:crypto";
import { VERCEL_BOARD_LABELS, type AgentDefinition, type AgentEndpoint, type AgentState, type NodeDefinition } from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import {
  addAgentLabels,
  deriveAgentLabelAliases,
  deriveAgentLabels,
  formatAgentLabels,
  LabelSelectorError,
  type AgentLabelProvider,
  type AgentLabelProviderSubject,
  type LabelSelector,
  matchesSelector,
  parseLabelSelector,
  providersForSelector,
  selectorWithoutKeys,
} from "./agent-label-select.js";
import { OperationError } from "./operations/define-operation.js";
import type {
  AgentsCallAgentRecord,
  AgentsCallBoard,
  AgentsCallInput,
  AgentsCallOutput,
  AgentsCallRecord,
  AgentsCallReplyInput,
  AgentsCallReplyOutput,
  AgentsCallStatusInput,
  AgentsCallStatusOutput,
} from "./operations/agents-call.js";

/** The registry slice a call resolves against. */
export interface AgentsCallRegistry {
  readonly nodes: Readonly<Record<string, NodeDefinition>>;
  readonly agents: Readonly<Record<string, AgentDefinition>>;
  readonly endpoints: Readonly<Record<string, AgentEndpoint>>;
}

export interface CallReceivedEvent {
  readonly callId: string;
  readonly agentId: string;
  readonly select: string;
  readonly body: string;
  readonly replyWith: string;
  readonly at: number;
  /** For a via "board" call: the room ref (`board:<connection>:<channel>`) and the root post. */
  readonly boardRef?: string;
  readonly boardMessageId?: string;
  readonly boardUrl?: string;
}

/** A board connection a via "board" call can post to. */
export interface AgentsCallBoardConnection {
  readonly id: string;
  readonly url?: string;
  readonly channels: readonly string[];
}

/**
 * The runtime's Vercel Board service, narrowed to what a call needs. Posts go
 * through the board service's outbox with a durable idempotency key.
 */
export interface AgentsCallBoardPort {
  connections(): Promise<readonly AgentsCallBoardConnection[]>;
  post(input: {
    connectionId: string;
    channel: string;
    text: string;
    labels: Record<string, string>;
    replyToMessageId?: string;
    idempotencyKey: string;
  }): Promise<{ messageId: string }>;
}

export type AgentsCallTimer = { cancel: () => void };

export interface AgentsCallServiceDeps {
  readonly db: ControlPlaneSqliteDatabase;
  /** This runtime's node; v1 direct delivery reaches agents on it only. */
  readonly nodeId: string;
  readonly operatorId: string;
  readonly registry: () => AgentsCallRegistry;
  /**
   * Emit one `call.received` MCP event. Absent when MCP events are off; then a
   * call can still be resolved with dryRun but not sent.
   */
  readonly emitCallReceived?: (event: CallReceivedEvent) => void;
  /** The Vercel Board service, for via "board". Absent: board calls are refused. */
  readonly board?: AgentsCallBoardPort;
  /** Labels worked out only when a selector names their keys (has:open-pr). */
  readonly labelProviders?: readonly AgentLabelProvider[];
  /** Runs `run` after `delayMs` so a call closes (and posts its board summary) on time. Default: an unref'd setTimeout. */
  readonly schedule?: (run: () => void, delayMs: number) => AgentsCallTimer;
  readonly now?: () => number;
  readonly createId?: () => string;
}

/** Endpoint states that cannot take a call. */
const UNREACHABLE_STATES: ReadonlySet<AgentState> = new Set(["offline", "unreachable", "failed", "stopped", "superseded"]);
/** setTimeout's ceiling. */
const MAX_TIMER_MS = 2_147_483_647;

function endpointRank(endpoint: AgentEndpoint): number {
  switch (endpoint.state) {
    case "active":
    case "working":
    case "waiting":
    case "idle":
      return 0;
    case "waking":
    case "attaching":
    case "registered":
      return 1;
    case "superseded":
      return 3;
    default:
      return 2;
  }
}

/** The endpoint a call would reach: a live preferred one, else the liveliest. */
function bestEndpoint(endpoints: readonly AgentEndpoint[]): AgentEndpoint | undefined {
  return [...endpoints].sort((a, b) => {
    const rank = endpointRank(a) - endpointRank(b);
    if (rank !== 0) return rank;
    return Number(Boolean(b.preferred)) - Number(Boolean(a.preferred));
  })[0];
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function basename(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || undefined;
}

/** A Board label value: no control characters, at most 256 characters. */
function boardLabelValue(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 256);
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, 400) || "unknown error";
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

type CallRow = {
  id: string; select_text: string; via: string; body: string; window_s: number; lim: number;
  created_by: string; created_at: number; updated_at: number; closes_at: number; closed_at: number | null; state: string;
  board: string | null; board_error: string | null; board_closed_at: number | null; warnings: string | null;
};
type AgentRow = {
  call_id: string; agent_id: string; position: number; display_name: string | null; host: string | null; harness: string | null;
  project: string | null; labels: string; state: string; reason: string | null; delivered_at: number | null;
  replied_at: number | null; reply: string | null; follow_ups: string;
};

function summarize(agents: readonly AgentsCallAgentRecord[]): AgentsCallRecord["summary"] {
  const summary = { matched: agents.length, pending: 0, replied: 0, silent: 0, skipped: 0 };
  for (const agent of agents) summary[agent.state]++;
  return summary;
}

/**
 * `agents.call`: resolve a label selector, poke each reachable agent with a
 * `call.received` event, and collect one reply each. A query, not a command:
 * it writes only its own call rows, never flights, invocations or work items.
 * With via "board" it also posts the call to a board channel, relays each
 * reply into that post's thread, and posts a closing summary.
 */
export class AgentsCallService {
  private timer?: AgentsCallTimer;
  private readonly boardWrites = new Set<Promise<void>>();

  constructor(private readonly deps: AgentsCallServiceDeps) {
    deps.db.exec(`CREATE TABLE IF NOT EXISTS agents_calls (
      id TEXT PRIMARY KEY, select_text TEXT NOT NULL, via TEXT NOT NULL, body TEXT NOT NULL,
      window_s INTEGER NOT NULL, lim INTEGER NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, closes_at INTEGER NOT NULL, closed_at INTEGER, state TEXT NOT NULL,
      board TEXT, board_error TEXT, board_closed_at INTEGER, warnings TEXT NOT NULL DEFAULT '[]');
      CREATE INDEX IF NOT EXISTS agents_calls_created ON agents_calls(created_at);
      CREATE INDEX IF NOT EXISTS agents_calls_open ON agents_calls(state, closes_at);
      CREATE TABLE IF NOT EXISTS agents_call_agents (
      call_id TEXT NOT NULL, agent_id TEXT NOT NULL, position INTEGER NOT NULL, display_name TEXT, host TEXT,
      harness TEXT, project TEXT, labels TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, delivered_at INTEGER,
      replied_at INTEGER, reply TEXT, follow_ups TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (call_id, agent_id));`);
    // Tables made before board delivery lack its columns.
    const columns = new Set(deps.db.query<{ name: string }>("PRAGMA table_info(agents_calls)").all().map((row) => row.name));
    for (const [name, type] of [["board", "TEXT"], ["board_error", "TEXT"], ["board_closed_at", "INTEGER"], ["warnings", "TEXT NOT NULL DEFAULT '[]'"]] as const) {
      if (!columns.has(name)) deps.db.exec(`ALTER TABLE agents_calls ADD COLUMN ${name} ${type}`);
    }
    this.armTimer();
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private createId(): string { return this.deps.createId?.() ?? `call-${randomBytes(4).toString("hex")}`; }

  async call(input: AgentsCallInput): Promise<AgentsCallOutput> {
    if (input.via === "room") {
      throw new OperationError(501, "via_not_available", `via "${input.via}" is not available yet.`, 'Use via "direct" or "board"; room delivery comes later.');
    }
    if (input.board && input.via !== "board") {
      throw new OperationError(400, "board_requires_via_board", "board names where a board call posts, but via is not \"board\".", 'Pass via "board", or drop board.');
    }
    let selector: LabelSelector;
    try {
      selector = parseLabelSelector(input.select);
    } catch (error) {
      if (error instanceof LabelSelectorError) throw new OperationError(400, "invalid_selector", error.message);
      throw error;
    }
    if (!input.dryRun && !this.deps.emitCallReceived) {
      throw new OperationError(503, "call_events_unavailable", "This runtime cannot send call.received events: MCP events are off.",
        "Start the runtime with OPENSCOUT_MCP_EVENTS=1, or pass dryRun to resolve the selector only.");
    }
    const boardTarget = input.via === "board" ? await this.boardTarget(input.board) : undefined;
    this.reconcile();

    const createdBy = input.from?.trim() || this.deps.operatorId;
    const registry = this.deps.registry();
    const byAgent = new Map<string, AgentEndpoint[]>();
    for (const endpoint of Object.values(registry.endpoints)) {
      const list = byAgent.get(endpoint.agentId);
      if (list) list.push(endpoint); else byAgent.set(endpoint.agentId, [endpoint]);
    }

    type Candidate = {
      agent: AgentDefinition; endpoint: AgentEndpoint; labels: Map<string, Set<string>>; aliases: Map<string, Set<string>>;
      subject: AgentLabelProviderSubject; projectRoot?: string;
    };
    let candidates: Candidate[] = [];
    for (const agent of Object.values(registry.agents)) {
      if (agent.kind !== "agent") continue;
      const endpoint = bestEndpoint(byAgent.get(agent.id) ?? []);
      // An agent with no endpoint, or only superseded ones, is a retired record, not a callee.
      if (!endpoint || endpoint.state === "superseded") continue;
      const node = registry.nodes[endpoint.nodeId];
      const branch = metadataString(agent.metadata, "branch") ?? metadataString(endpoint.metadata, "branch");
      const projectRoot = endpoint.projectRoot ?? endpoint.cwd;
      const local = endpoint.nodeId === this.deps.nodeId;
      candidates.push({
        agent,
        endpoint,
        projectRoot,
        labels: deriveAgentLabels({
          labels: agent.labels,
          host: node?.name,
          hostId: endpoint.nodeId,
          harness: endpoint.harness,
          projectRoot,
          branch,
          state: endpoint.state,
        }),
        aliases: deriveAgentLabelAliases({ hostId: endpoint.nodeId }),
        subject: {
          agentId: agent.id,
          local,
          checkoutPaths: local ? [...new Set([endpoint.cwd, endpoint.projectRoot].filter((path): path is string => Boolean(path?.trim())))] : [],
          ...(branch ? { branch } : {}),
        },
      });
    }

    // Costly labels: only when the selector names their keys, only for agents that pass every other term.
    const warnings: string[] = [];
    const providers = providersForSelector(selector, this.deps.labelProviders ?? []);
    if (providers.length) {
      const providerKeys = new Set(providers.flatMap((provider) => provider.keys.map((key) => key.toLowerCase())));
      const prefilter = selectorWithoutKeys(selector, providerKeys);
      candidates = candidates.filter((candidate) => matchesSelector(prefilter, candidate.labels, candidate.aliases));
      const byId = new Map(candidates.map((candidate) => [candidate.agent.id, candidate]));
      for (const provider of providers) {
        try {
          const result = await provider.resolve(candidates.map((candidate) => candidate.subject));
          for (const [agentId, entries] of result.labels) {
            const candidate = byId.get(agentId);
            if (candidate) addAgentLabels(candidate.labels, entries);
          }
          warnings.push(...(result.warnings ?? []));
        } catch (error) {
          warnings.push(`${provider.id}: labels ${provider.keys.join(", ")} unavailable (${errorText(error)}).`);
        }
      }
    }

    type Matched = { agent: AgentDefinition; endpoint: AgentEndpoint; record: AgentsCallAgentRecord };
    const matched: Matched[] = [];
    for (const candidate of candidates) {
      if (!matchesSelector(selector, candidate.labels, candidate.aliases)) continue;
      const { agent, endpoint } = candidate;
      matched.push({
        agent,
        endpoint,
        record: {
          agentId: agent.id,
          ...(agent.displayName ? { displayName: agent.displayName } : {}),
          host: registry.nodes[endpoint.nodeId]?.name ?? endpoint.nodeId,
          harness: endpoint.harness,
          ...(basename(candidate.projectRoot) ? { project: basename(candidate.projectRoot) } : {}),
          labels: formatAgentLabels(candidate.labels),
          state: "pending",
          followUps: [],
        },
      });
    }
    matched.sort((a, b) => a.agent.id.localeCompare(b.agent.id));

    if (matched.length > input.limit) {
      throw new OperationError(422, "selector_too_broad",
        `Selector "${selector.source}" matches ${matched.length} agents, over the limit of ${input.limit}.`,
        "Narrow the selector, or raise limit (at most 200). dryRun shows the matched set.");
    }

    // Validate: record why a matched agent is not disturbed.
    for (const candidate of matched) {
      const reason = candidate.agent.id === createdBy ? "caller: the calling agent is not sent its own call"
        : !registry.nodes[candidate.endpoint.nodeId] && candidate.endpoint.nodeId !== this.deps.nodeId ? `unknown host ${candidate.endpoint.nodeId}`
        : UNREACHABLE_STATES.has(candidate.endpoint.state) ? `endpoint ${candidate.endpoint.state}`
        : candidate.endpoint.nodeId !== this.deps.nodeId ? "remote host: direct delivery reaches agents on this host only"
        : undefined;
      if (reason) {
        candidate.record.state = "skipped";
        candidate.record.reason = reason;
      }
    }

    const at = this.now();
    const id = input.dryRun ? `call-dry-${randomBytes(4).toString("hex")}` : this.createId();
    const record: AgentsCallRecord = {
      id,
      select: selector.source,
      via: input.via,
      body: input.body,
      windowSeconds: input.window,
      limit: input.limit,
      dryRun: input.dryRun,
      createdByActorId: createdBy,
      createdAt: at,
      updatedAt: at,
      closesAt: at + input.window * 1000,
      state: input.dryRun ? "closed" : "open",
      ...(input.dryRun ? { closedAt: at } : {}),
      summary: { matched: 0, pending: 0, replied: 0, silent: 0, skipped: 0 },
      agents: matched.map((candidate) => candidate.record),
      warnings,
    };
    record.summary = summarize(record.agents);
    if (boardTarget) record.board = this.boardPost(record, boardTarget);
    if (input.dryRun) return record;

    if (record.board) {
      // One root post per call, before anything is stored or sent: if it fails, nothing happened.
      try {
        const posted = await this.deps.board!.post({
          connectionId: record.board.connectionId,
          channel: record.board.channel,
          text: record.board.text,
          labels: record.board.labels,
          idempotencyKey: `agents-call:${id}:root`,
        });
        record.board.messageId = posted.messageId;
      } catch (error) {
        throw new OperationError(502, "board_post_failed",
          `Could not post call ${id} to ${record.board.connectionId} ${record.board.channel}: ${errorText(error)}`,
          'Check the connection with `scout integration status vercel-board`, retry, or call with via "direct". Nothing was sent.');
      }
    }

    const db = this.deps.db;
    db.query(`INSERT INTO agents_calls (id, select_text, via, body, window_s, lim, created_by, created_at, updated_at, closes_at, closed_at, state, board, warnings)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open', ?, ?)`)
      .run(id, record.select, record.via, record.body, record.windowSeconds, record.limit, createdBy, at, at, record.closesAt,
        record.board ? JSON.stringify(record.board) : null, JSON.stringify(warnings));
    record.agents.forEach((agent, position) => {
      if (agent.state === "pending") agent.deliveredAt = at;
      db.query(`INSERT INTO agents_call_agents (call_id, agent_id, position, display_name, host, harness, project, labels, state, reason, delivered_at, follow_ups)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')`)
        .run(id, agent.agentId, position, agent.displayName ?? null, agent.host ?? null, agent.harness ?? null, agent.project ?? null,
          JSON.stringify(agent.labels), agent.state, agent.reason ?? null, agent.deliveredAt ?? null);
    });
    const replyWith = `agents_call_reply with id "${id}" and your answer as text, once, within ${record.windowSeconds}s`;
    const boardFields = record.board?.messageId ? {
      boardRef: `board:${record.board.connectionId}:${record.board.channel}`,
      boardMessageId: record.board.messageId,
      ...(record.board.url ? { boardUrl: record.board.url } : {}),
    } : {};
    for (const agent of record.agents) {
      if (agent.state !== "pending") continue;
      this.deps.emitCallReceived!({ callId: id, agentId: agent.agentId, select: record.select, body: record.body, replyWith, at, ...boardFields });
    }
    if (record.agents.every((agent) => agent.state === "skipped")) {
      // Nobody to wait for: the call is final at once.
      db.query("UPDATE agents_calls SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
      await this.postCloseSummary(id);
    } else {
      this.armTimer();
    }
    return this.read(id)!;
  }

  async status(input: AgentsCallStatusInput): Promise<AgentsCallStatusOutput> {
    if (input.reconcile) this.reconcile();
    if (input.id) {
      const call = this.read(input.id);
      if (!call) throw new OperationError(404, "call_not_found", `No agents call ${input.id}.`, "List recent calls with agents_call_status and no id.");
      return call;
    }
    const ids = this.deps.db.query<{ id: string }>("SELECT id FROM agents_calls ORDER BY created_at DESC, id DESC LIMIT ?").all(input.limit);
    return { calls: ids.map((row) => this.read(row.id)!).filter(Boolean) };
  }

  async reply(input: AgentsCallReplyInput): Promise<AgentsCallReplyOutput> {
    const agentId = input.agentId?.trim();
    if (!agentId) {
      throw new OperationError(400, "replying_agent_required", "The replying agent is unknown.", "Pass agentId, or reply through the Scout MCP tool, which fills it in.");
    }
    this.reconcile();
    const call = this.deps.db.query<CallRow>("SELECT * FROM agents_calls WHERE id = ?").get(input.id);
    if (!call) throw new OperationError(404, "call_not_found", `No agents call ${input.id}.`);
    const row = this.deps.db.query<AgentRow>("SELECT * FROM agents_call_agents WHERE call_id = ? AND agent_id = ?").get(input.id, agentId);
    if (!row) throw new OperationError(403, "not_called", `Agent ${agentId} was not called by ${input.id}.`);
    if (row.state === "skipped") throw new OperationError(403, "not_called", `Agent ${agentId} was skipped by ${input.id}: ${row.reason ?? "skipped"}.`);
    if (call.state === "closed") {
      throw new OperationError(409, "call_closed", `Call ${input.id} closed; its record is final.`, "If the answer still matters, send it with ask.");
    }
    const at = this.now();
    let sequence = 0;
    if (row.state === "pending") {
      this.deps.db.query("UPDATE agents_call_agents SET state = 'replied', replied_at = ?, reply = ? WHERE call_id = ? AND agent_id = ?")
        .run(at, input.text, input.id, agentId);
    } else {
      const followUps = JSON.parse(row.follow_ups) as Array<{ text: string; at: number }>;
      followUps.push({ text: input.text, at });
      sequence = followUps.length;
      this.deps.db.query("UPDATE agents_call_agents SET follow_ups = ? WHERE call_id = ? AND agent_id = ?")
        .run(JSON.stringify(followUps.slice(-20)), input.id, agentId);
    }
    this.deps.db.query("UPDATE agents_calls SET updated_at = ? WHERE id = ?").run(at, input.id);
    // The reply is stored; relaying it to the board can only add a boardError, never fail the reply.
    const board = this.boardOf(call);
    if (board?.messageId && this.deps.board) {
      const name = row.display_name || agentId;
      await this.boardWrite(input.id, () => this.deps.board!.post({
        connectionId: board.connectionId,
        channel: board.channel,
        replyToMessageId: board.messageId,
        text: `${sequence === 0 ? `${name} replied` : `${name} followed up`} (call ${input.id}):\n\n${input.text}`,
        labels: {
          [VERCEL_BOARD_LABELS.call]: boardLabelValue(input.id),
          [VERCEL_BOARD_LABELS.callAgent]: boardLabelValue(agentId),
        },
        idempotencyKey: `agents-call:${input.id}:${agentId}:${sequence}`,
      }));
    }
    return this.read(input.id)!;
  }

  /** Close calls past their window; unreplied agents become silent. A board call then posts its closing summary. */
  reconcile(): number {
    const at = this.now();
    const due = this.deps.db.query<{ id: string }>("SELECT id FROM agents_calls WHERE state = 'open' AND closes_at <= ?").all(at);
    for (const { id } of due) {
      this.deps.db.query("UPDATE agents_call_agents SET state = 'silent' WHERE call_id = ? AND state = 'pending'").run(id);
      this.deps.db.query("UPDATE agents_calls SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
      this.track(this.postCloseSummary(id));
    }
    if (due.length) this.armTimer();
    return due.length;
  }

  /** Wait for board writes started by reconcile (tests, shutdown). */
  async settleBoardWrites(): Promise<void> {
    while (this.boardWrites.size) await Promise.all([...this.boardWrites]);
  }

  /** Stop the close timer. */
  stop(): void {
    this.timer?.cancel();
    this.timer = undefined;
  }

  read(id: string): AgentsCallRecord | undefined {
    const call = this.deps.db.query<CallRow>("SELECT * FROM agents_calls WHERE id = ?").get(id);
    if (!call) return undefined;
    const agents = this.deps.db.query<AgentRow>("SELECT * FROM agents_call_agents WHERE call_id = ? ORDER BY position").all(id)
      .map((row): AgentsCallAgentRecord => ({
        agentId: row.agent_id,
        ...(row.display_name ? { displayName: row.display_name } : {}),
        ...(row.host ? { host: row.host } : {}),
        ...(row.harness ? { harness: row.harness } : {}),
        ...(row.project ? { project: row.project } : {}),
        labels: JSON.parse(row.labels) as string[],
        state: row.state as AgentsCallAgentRecord["state"],
        ...(row.reason ? { reason: row.reason } : {}),
        ...(row.delivered_at !== null ? { deliveredAt: row.delivered_at } : {}),
        ...(row.replied_at !== null ? { repliedAt: row.replied_at } : {}),
        ...(row.reply !== null ? { reply: row.reply } : {}),
        followUps: JSON.parse(row.follow_ups) as Array<{ text: string; at: number }>,
      }));
    const board = this.boardOf(call);
    return {
      id: call.id,
      select: call.select_text,
      via: call.via as AgentsCallRecord["via"],
      body: call.body,
      windowSeconds: call.window_s,
      limit: call.lim,
      dryRun: false,
      createdByActorId: call.created_by,
      createdAt: call.created_at,
      updatedAt: call.updated_at,
      closesAt: call.closes_at,
      ...(call.closed_at !== null ? { closedAt: call.closed_at } : {}),
      state: call.state as AgentsCallRecord["state"],
      summary: summarize(agents),
      agents,
      ...(board ? { board } : {}),
      ...(call.board_error ? { boardError: call.board_error } : {}),
      warnings: call.warnings ? JSON.parse(call.warnings) as string[] : [],
    };
  }

  private boardOf(call: CallRow): AgentsCallBoard | undefined {
    return call.board ? JSON.parse(call.board) as AgentsCallBoard : undefined;
  }

  /** Pick the connection and channel: the named ones, else the only one. */
  private async boardTarget(request: AgentsCallInput["board"]): Promise<{ connectionId: string; channel: string; url?: string }> {
    const board = this.deps.board;
    if (!board) {
      throw new OperationError(503, "board_unavailable", "This runtime has no Vercel Board service.",
        'Connect a board with `scout integration connect vercel-board`, or call with via "direct".');
    }
    let connections: readonly AgentsCallBoardConnection[];
    try {
      connections = await board.connections();
    } catch (error) {
      throw new OperationError(503, "board_unavailable", `Could not list board connections: ${errorText(error)}`, 'Retry, or call with via "direct".');
    }
    const listing = connections.map((connection) => `${connection.id} (channels: ${connection.channels.join(", ") || "none"})`).join("; ");
    if (!connections.length) {
      throw new OperationError(400, "board_not_connected", "No board connection is configured.",
        'Connect one with `scout integration connect vercel-board`, or call with via "direct".');
    }
    const wanted = request?.connectionId?.trim();
    const connection = wanted ? connections.find((candidate) => candidate.id === wanted)
      : connections.length === 1 ? connections[0] : undefined;
    if (!connection) {
      throw new OperationError(400, wanted ? "board_connection_unknown" : "board_connection_required",
        wanted ? `No board connection ${wanted}.` : `${connections.length} board connections are configured; name one.`,
        `Pass board.connectionId (--board-connection). Connections: ${listing}.`);
    }
    const wantedChannel = request?.channel?.trim();
    const channel = wantedChannel ? connection.channels.find((candidate) => candidate === wantedChannel)
      : connection.channels.length === 1 ? connection.channels[0] : undefined;
    if (!channel) {
      throw new OperationError(400, wantedChannel ? "board_channel_unknown" : "board_channel_required",
        wantedChannel ? `Connection ${connection.id} has no channel ${wantedChannel}.` : `Connection ${connection.id} has ${plural(connection.channels.length, "channel")}; name one.`,
        `Pass board.channel (--board-channel): ${connection.channels.join(", ") || "the connection has none"}.`);
    }
    return { connectionId: connection.id, channel, ...(connection.url ? { url: connection.url } : {}) };
  }

  /** The root post: a readable first line naming the call and its tally, then the body. */
  private boardPost(record: AgentsCallRecord, target: { connectionId: string; channel: string; url?: string }): AgentsCallBoard {
    const { matched, pending, skipped } = record.summary;
    const headline = `Scout call ${record.id}: ${plural(matched, "agent")} matched "${record.select}"; ${pending} called, ${skipped} skipped. Replies thread here for ${record.windowSeconds}s.`;
    return {
      connectionId: target.connectionId,
      channel: target.channel,
      ...(target.url ? { url: target.url } : {}),
      labels: {
        [VERCEL_BOARD_LABELS.call]: boardLabelValue(record.id),
        [VERCEL_BOARD_LABELS.select]: boardLabelValue(record.select),
      },
      text: `${headline}\n\n${record.body}`,
    };
  }

  /** Post the closing summary once per board call. */
  private async postCloseSummary(id: string): Promise<void> {
    const call = this.deps.db.query<CallRow>("SELECT * FROM agents_calls WHERE id = ?").get(id);
    const board = call ? this.boardOf(call) : undefined;
    if (!call || call.state !== "closed" || call.board_closed_at !== null || !board?.messageId || !this.deps.board) return;
    // Claimed before the await: a second reconcile never posts it again.
    this.deps.db.query("UPDATE agents_calls SET board_closed_at = ? WHERE id = ?").run(this.now(), id);
    const record = this.read(id)!;
    const { replied, silent, skipped } = record.summary;
    const silentNames = record.agents.filter((agent) => agent.state === "silent").map((agent) => agent.displayName || agent.agentId);
    const text = `Scout call ${id} closed: ${replied} replied, ${silent} silent, ${skipped} skipped.`
      + (silentNames.length ? ` Silent: ${silentNames.join(", ")}.` : "");
    await this.boardWrite(id, () => this.deps.board!.post({
      connectionId: board.connectionId,
      channel: board.channel,
      replyToMessageId: board.messageId,
      text,
      labels: { [VERCEL_BOARD_LABELS.call]: boardLabelValue(id) },
      idempotencyKey: `agents-call:${id}:closed`,
    }));
  }

  /** Run one board write; a failure is recorded on the call, never thrown. */
  private async boardWrite(id: string, write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.deps.db.query("UPDATE agents_calls SET board_error = ? WHERE id = ?").run(errorText(error), id);
    }
  }

  private track(write: Promise<void>): void {
    this.boardWrites.add(write);
    void write.finally(() => this.boardWrites.delete(write));
  }

  /** One timer, for the next open call to close. */
  private armTimer(): void {
    this.timer?.cancel();
    this.timer = undefined;
    const next = this.deps.db.query<{ closes_at: number | null }>("SELECT MIN(closes_at) AS closes_at FROM agents_calls WHERE state = 'open'").get();
    if (next?.closes_at == null) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, next.closes_at - this.now()) + 50);
    const schedule = this.deps.schedule ?? ((run: () => void, delayMs: number) => {
      const timer = setTimeout(run, delayMs);
      (timer as { unref?: () => void }).unref?.();
      return { cancel: () => clearTimeout(timer) };
    });
    this.timer = schedule(() => {
      this.timer = undefined;
      try {
        if (this.reconcile() === 0) this.armTimer();
      } catch {
        // The database closed under us (shutdown); the next read reconciles.
      }
    }, delay);
  }
}
