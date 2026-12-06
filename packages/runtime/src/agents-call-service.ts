import { randomBytes } from "node:crypto";
import type { AgentDefinition, AgentEndpoint, AgentState, NodeDefinition } from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import {
  deriveAgentLabelAliases,
  deriveAgentLabels,
  formatAgentLabels,
  LabelSelectorError,
  type LabelSelector,
  matchesSelector,
  parseLabelSelector,
} from "./agent-label-select.js";
import { OperationError } from "./operations/define-operation.js";
import type {
  AgentsCallAgentRecord,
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
}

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
  readonly now?: () => number;
  readonly createId?: () => string;
}

/** Endpoint states that cannot take a call. */
const UNREACHABLE_STATES: ReadonlySet<AgentState> = new Set(["offline", "unreachable", "failed", "stopped", "superseded"]);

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

type CallRow = {
  id: string; select_text: string; via: string; body: string; window_s: number; lim: number;
  created_by: string; created_at: number; updated_at: number; closes_at: number; closed_at: number | null; state: string;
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
 */
export class AgentsCallService {
  constructor(private readonly deps: AgentsCallServiceDeps) {
    deps.db.exec(`CREATE TABLE IF NOT EXISTS agents_calls (
      id TEXT PRIMARY KEY, select_text TEXT NOT NULL, via TEXT NOT NULL, body TEXT NOT NULL,
      window_s INTEGER NOT NULL, lim INTEGER NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, closes_at INTEGER NOT NULL, closed_at INTEGER, state TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS agents_calls_created ON agents_calls(created_at);
      CREATE INDEX IF NOT EXISTS agents_calls_open ON agents_calls(state, closes_at);
      CREATE TABLE IF NOT EXISTS agents_call_agents (
      call_id TEXT NOT NULL, agent_id TEXT NOT NULL, position INTEGER NOT NULL, display_name TEXT, host TEXT,
      harness TEXT, project TEXT, labels TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, delivered_at INTEGER,
      replied_at INTEGER, reply TEXT, follow_ups TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (call_id, agent_id));`);
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private createId(): string { return this.deps.createId?.() ?? `call-${randomBytes(4).toString("hex")}`; }

  async call(input: AgentsCallInput): Promise<AgentsCallOutput> {
    if (input.via !== "direct") {
      throw new OperationError(501, "via_not_available", `via "${input.via}" is not available yet.`, 'Use via "direct"; board and room delivery come later.');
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
    this.reconcile();

    const createdBy = input.from?.trim() || this.deps.operatorId;
    const registry = this.deps.registry();
    const byAgent = new Map<string, AgentEndpoint[]>();
    for (const endpoint of Object.values(registry.endpoints)) {
      const list = byAgent.get(endpoint.agentId);
      if (list) list.push(endpoint); else byAgent.set(endpoint.agentId, [endpoint]);
    }

    type Candidate = { agent: AgentDefinition; endpoint: AgentEndpoint; record: AgentsCallAgentRecord };
    const matched: Candidate[] = [];
    for (const agent of Object.values(registry.agents)) {
      if (agent.kind !== "agent") continue;
      const endpoint = bestEndpoint(byAgent.get(agent.id) ?? []);
      // An agent with no endpoint, or only superseded ones, is a retired record, not a callee.
      if (!endpoint || endpoint.state === "superseded") continue;
      const node = registry.nodes[endpoint.nodeId];
      const branch = metadataString(agent.metadata, "branch") ?? metadataString(endpoint.metadata, "branch");
      const projectRoot = endpoint.projectRoot ?? endpoint.cwd;
      const labels = deriveAgentLabels({
        labels: agent.labels,
        host: node?.name,
        hostId: endpoint.nodeId,
        harness: endpoint.harness,
        projectRoot,
        branch,
        state: endpoint.state,
      });
      if (!matchesSelector(selector, labels, deriveAgentLabelAliases({ hostId: endpoint.nodeId }))) continue;
      matched.push({
        agent,
        endpoint,
        record: {
          agentId: agent.id,
          ...(agent.displayName ? { displayName: agent.displayName } : {}),
          host: node?.name ?? endpoint.nodeId,
          harness: endpoint.harness,
          ...(basename(projectRoot) ? { project: basename(projectRoot) } : {}),
          labels: formatAgentLabels(labels),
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
    };
    if (input.dryRun) {
      record.summary = summarize(record.agents);
      return record;
    }

    const db = this.deps.db;
    db.query(`INSERT INTO agents_calls (id, select_text, via, body, window_s, lim, created_by, created_at, updated_at, closes_at, closed_at, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'open')`)
      .run(id, record.select, record.via, record.body, record.windowSeconds, record.limit, createdBy, at, at, record.closesAt);
    record.agents.forEach((agent, position) => {
      if (agent.state === "pending") agent.deliveredAt = at;
      db.query(`INSERT INTO agents_call_agents (call_id, agent_id, position, display_name, host, harness, project, labels, state, reason, delivered_at, follow_ups)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')`)
        .run(id, agent.agentId, position, agent.displayName ?? null, agent.host ?? null, agent.harness ?? null, agent.project ?? null,
          JSON.stringify(agent.labels), agent.state, agent.reason ?? null, agent.deliveredAt ?? null);
    });
    const replyWith = `agents_call_reply with id "${id}" and your answer as text, once, within ${record.windowSeconds}s`;
    for (const agent of record.agents) {
      if (agent.state !== "pending") continue;
      this.deps.emitCallReceived!({ callId: id, agentId: agent.agentId, select: record.select, body: record.body, replyWith, at });
    }
    if (record.agents.every((agent) => agent.state === "skipped")) {
      // Nobody to wait for: the call is final at once.
      db.query("UPDATE agents_calls SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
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
    if (row.state === "pending") {
      this.deps.db.query("UPDATE agents_call_agents SET state = 'replied', replied_at = ?, reply = ? WHERE call_id = ? AND agent_id = ?")
        .run(at, input.text, input.id, agentId);
    } else {
      const followUps = JSON.parse(row.follow_ups) as Array<{ text: string; at: number }>;
      followUps.push({ text: input.text, at });
      this.deps.db.query("UPDATE agents_call_agents SET follow_ups = ? WHERE call_id = ? AND agent_id = ?")
        .run(JSON.stringify(followUps.slice(-20)), input.id, agentId);
    }
    this.deps.db.query("UPDATE agents_calls SET updated_at = ? WHERE id = ?").run(at, input.id);
    return this.read(input.id)!;
  }

  /** Close calls past their window; unreplied agents become silent. */
  reconcile(): number {
    const at = this.now();
    const due = this.deps.db.query<{ id: string }>("SELECT id FROM agents_calls WHERE state = 'open' AND closes_at <= ?").all(at);
    for (const { id } of due) {
      this.deps.db.query("UPDATE agents_call_agents SET state = 'silent' WHERE call_id = ? AND state = 'pending'").run(id);
      this.deps.db.query("UPDATE agents_calls SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
    }
    return due.length;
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
    };
  }
}
