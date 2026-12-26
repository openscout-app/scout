import type {
  BudgetBillingMode, BudgetUsageTotals, WorkPlanResolvedWorker, WorkRunUsage,
  WorkUsageParticipant, WorkUsageTotals,
} from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase as Db } from "./sqlite-adapter.js";

const MAX_ROWS = 4096;
type Link = Pick<WorkUsageParticipant, "workId" | "flightId" | "invocationId">;
type Receipt = Link & {
  mode: BudgetBillingMode; scope: string; source: string;
  input: number; output: number; reasoning: number; cached: number; written: number; tokens: number;
  estimated: number | null; billed: number | null;
};

function empty(): BudgetUsageTotals {
  return { eventCount: 0, unpricedEventCount: 0, inputTokens: 0, outputTokens: 0,
    reasoningOutputTokens: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, estimatedUsd: null, billedUsd: null };
}

function totals(): WorkUsageTotals {
  return { ...empty(), missingBilledEventCount: 0,
    byBillingMode: { api: empty(), subscription: empty(), unknown: empty() } };
}

function add(target: WorkUsageTotals, row: Receipt) {
  const mode = row.mode === "subscription" || row.mode === "api" ? row.mode : "unknown";
  const billed = mode === "subscription" ? 0 : row.billed;
  if (billed == null) target.missingBilledEventCount++;
  for (const t of [target, target.byBillingMode[mode]]) {
    t.eventCount++;
    t.inputTokens += row.input ?? 0;
    t.outputTokens += row.output ?? 0;
    t.reasoningOutputTokens += row.reasoning ?? 0;
    t.cacheRead += row.cached ?? 0;
    t.cacheWrite += row.written ?? 0;
    t.totalTokens += row.tokens ?? 0;
    if (row.estimated == null) t.unpricedEventCount++;
    else t.estimatedUsd = (t.estimatedUsd ?? 0) + row.estimated;
    if (billed != null) t.billedUsd = (t.billedUsd ?? 0) + billed;
  }
}

/** Cold, explicit read. Never reconcile (or dispatch) a run to inspect its costs. */
export function readWorkRunUsage(db: Db, id: string, spine?: Db): WorkRunUsage | null {
  const runs = db.query<{ id: string; root_work_id: string; params_json: string }>(
    "SELECT id, root_work_id, params_json FROM work_runs WHERE id = ?1 OR root_work_id = ?1 LIMIT 2",
  ).all(id);
  const run = runs.find(r => r.id === id) ?? (runs.length === 1 ? runs[0] : undefined);
  if (!run) return null;
  const params = JSON.parse(run.params_json);
  if (params.kind !== "work_plan" || !Array.isArray(params.workers)) return null;

  const result: WorkRunUsage = { runId: run.id, workId: run.root_work_id, participants: [], totals: totals(), truncated: false };
  const flights = new Map<string, WorkUsageParticipant>();
  const asks = new Map<string, WorkUsageParticipant>();
  const works = new Map<string, WorkUsageParticipant>();
  const remote = new Set<WorkUsageParticipant>();
  function register(input: Omit<WorkUsageParticipant, "totals">) {
    const p = { ...input, totals: totals() };
    result.participants.push(p);
    if (p.flightId) flights.set(p.flightId, p);
    if (p.invocationId && !asks.has(p.invocationId)) asks.set(p.invocationId, p);
    if (p.workId && !works.has(p.workId)) works.set(p.workId, p);
    return p;
  }
  function member(w: WorkPlanResolvedWorker) {
    if (w.stageRole === "page") return;
    const participant = register({ role: w.stageRole, label: w.label, index: w.index, attempt: "current",
      workId: w.workId ?? undefined, flightId: w.flightId ?? undefined, invocationId: w.invocationId ?? undefined,
      coverage: w.state === "planned" ? "not_started" : !w.host && (w.flightId || w.invocationId) ? "missing" : "unknown" });
    if (w.host) remote.add(participant);
    const prior = w.reassignedFrom;
    if (prior?.flightId && !flights.has(prior.flightId)) {
      register({ role: w.stageRole, label: prior.label, index: w.index, attempt: "retired",
        flightId: prior.flightId, workId: prior.workId ?? undefined, coverage: "missing" });
    }
  }
  params.workers.forEach(member);
  if (params.synthesizer) member(params.synthesizer);
  for (const flightId of params.retiredFlightIds ?? []) {
    if (!flights.has(flightId)) register({ role: "retired", label: flightId, flightId,
      workId: params.retiredWorkByFlight?.[flightId], attempt: "retired", coverage: "missing" });
  }
  // Only root-linked work counts for the lead. Never charge the requester's
  // whole session (which may be directing several unrelated plans).
  register({ role: "lead", label: params.lead || params.requesterId || "lead",
    workId: run.root_work_id, attempt: "current", coverage: "unknown" });

  function resolve(link: Link) {
    const exact = link.flightId && flights.get(link.flightId);
    const ask = link.invocationId && asks.get(link.invocationId);
    const owner = exact || ask || (link.workId && works.get(link.workId));
    if (!owner) return;
    if (!exact && ((link.flightId && owner.flightId && link.flightId !== owner.flightId)
      || (link.invocationId && owner.invocationId && link.invocationId !== owner.invocationId))) {
      const additional = register({ role: owner.role, label: owner.label, index: owner.index, workId: owner.workId,
        flightId: link.flightId ?? undefined, invocationId: link.invocationId ?? undefined,
        attempt: "additional", coverage: "missing" });
      if (remote.has(owner)) remote.add(additional);
      return additional;
    }
    if (link.workId && !owner.workId) {
      owner.workId = link.workId;
      if (!works.has(link.workId)) works.set(link.workId, owner);
    }
    if (link.flightId && !owner.flightId) {
      owner.flightId = link.flightId;
      flights.set(link.flightId, owner);
    }
    if (link.invocationId && !owner.invocationId) {
      owner.invocationId = link.invocationId;
      asks.set(link.invocationId, owner);
    }
    return owner;
  }

  // A retry on the same child work need not replace the plan's original
  // flight. Include even attempts with no receipts, after a cold restart.
  const ids = (map: Map<string, WorkUsageParticipant>) => JSON.stringify([...map.keys()]);
  const attempts = spine?.query<Link & { remote: number }>(`SELECT i.work_id AS workId, i.id AS invocationId, f.id AS flightId,
      i.target_node_id <> i.requester_node_id AS remote
    FROM invocation AS i LEFT JOIN flight AS f ON f.invocation_id = i.id
    WHERE i.work_id IN (SELECT value FROM json_each(?1)) LIMIT ?2`).all(ids(works), MAX_ROWS + 1) ?? [];
  if (attempts.length > MAX_ROWS) result.truncated = true;
  for (const attempt of attempts.slice(0, MAX_ROWS)) {
    const p = resolve(attempt);
    if (p && attempt.remote) remote.add(p);
  }

  // OR, not UNION ALL: a receipt matching all three identities counts once.
  // Filter scope after the cap so SQLite cannot choose a ledger-wide scope scan.
  const receipts = db.query<Receipt>(`SELECT scope, source, work_id AS workId, invocation_id AS invocationId, flight_id AS flightId,
      json_extract(metadata_json, '$.billingMode') AS mode, input_tokens AS input, output_tokens AS output,
      reasoning_output_tokens AS reasoning, cache_read_input_tokens AS cached, cache_creation_input_tokens AS written,
      total_tokens AS tokens, estimated_usd AS estimated, billed_usd AS billed
    FROM budget_usage_events
    WHERE (work_id IN (SELECT value FROM json_each(?1)) OR invocation_id IN (SELECT value FROM json_each(?2))
      OR flight_id IN (SELECT value FROM json_each(?3)))
    LIMIT ?4`).all(ids(works), ids(asks), ids(flights), MAX_ROWS + 1);
  if (receipts.length > MAX_ROWS) result.truncated = true;
  for (const receipt of receipts.slice(0, MAX_ROWS)) {
    if (receipt.scope !== "harness_execution" || receipt.source === "observed_transcript"
      || receipt.source === "provider_session_snapshot") continue;
    const participant = resolve(receipt);
    if (!participant) continue;
    participant.coverage = "observed";
    add(participant.totals, receipt);
    add(result.totals, receipt);
  }
  for (const p of result.participants) {
    if (p.coverage === "missing" && (result.truncated || p.role === "lead" || remote.has(p))) {
      p.coverage = "unknown";
    }
  }
  return result;
}
