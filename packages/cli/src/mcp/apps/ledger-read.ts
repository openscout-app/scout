/** Builds the rows of the Work card: one chat's active and recent tasks. */
import { flightPermissionRequest, supersedingFlightId, type InvocationRequest, type OperatorCardView, type WorkRunSummary } from "@openscout/protocol";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import { metadataStringValue } from "../target-text.ts";
import { extractFlightRuntimeMetadata } from "./flight-metadata.ts";
import type { LedgerCards } from "./ledger-cards.ts";
import type { LedgerQuestion, LedgerRow, WorkLedger } from "./ledger-row.ts";
import {
  LEDGER_ROW_CAP, compactTarget, inferTargetHarness, isDone, isFiller, ledgerTitle, phaseOf, stepText, summarySentence, toLedgerRow,
  type LedgerPart, type LedgerPhase, type LedgerStep,
} from "./ledger.ts";

/** The runtime reads the card needs. Each one is bounded. */
export type LedgerSource = {
  flight(flightId: string): Promise<ScoutFlightRecord | null>;
  invocation(invocationId: string): Promise<InvocationRequest | null>;
  /** One requester's asks, newest first. */
  asksFrom(requesterId: string, limit: number): Promise<InvocationRequest[]>;
  latestFlight(invocationId: string): Promise<ScoutFlightRecord | null>;
  workTitle(workId: string, conversationId: string | null): Promise<string | null>;
  openQuestions(): Promise<OperatorCardView[]>;
  run(rootWorkId: string): Promise<WorkRunSummary | null>;
  /** The harness's own session id for an endpoint. Transcripts are filed under it. */
  nativeSession(endpointId: string): Promise<string | null>;
  steps(input: { sessionId: string; nodeId: string | null }): Promise<LedgerStep[]>;
  links(input: { flight: ScoutFlightRecord; workId: string | null; conversationId: string | null }): { workUrl: string | null; followUrl: string | null };
};

export type LedgerRequest = {
  flightId: string;
  card: { at?: number; idle?: boolean; pinned?: boolean; expanded?: boolean };
};

const MAX_SUPERSEDED_HOPS = 5;

/** Follow `supersededByFlightId` so a placeholder flight resolves to the flight that actually ran. */
async function resolveFlight(source: Pick<LedgerSource, "flight">, initial: ScoutFlightRecord): Promise<ScoutFlightRecord> {
  let current = initial;
  const seen = new Set<string>([initial.id]);
  for (let hop = 0; hop < MAX_SUPERSEDED_HOPS; hop += 1) {
    const nextId = supersedingFlightId(current);
    if (!nextId || seen.has(nextId)) break;
    seen.add(nextId);
    const next = await source.flight(nextId).catch(() => null);
    if (!next) break;
    current = next;
  }
  return current;
}

const ASKS_READ = 24;
/** Finished tasks stay listed for half an hour, unfinished ones for a day. */
const RECENT_MS = 30 * 60_000;
const ACTIVE_MS = 24 * 60 * 60_000;

type Ask = {
  id: string;
  sentAt: number;
  flight: ScoutFlightRecord;
  invocation: InvocationRequest | null;
  meta: ReturnType<typeof extractFlightRuntimeMetadata>;
  phase: LedgerPhase;
  runRoot: string | null;
};
/** One row: a single ask, or every member of one `work_start` run. */
type Stream = { key: string; asks: Ask[]; runRoot: string | null; sentAt: number };

/**
 * The chat an ask came from. One requester id covers every chat in a project,
 * so without a session there is no chat to stack.
 */
export function chatKeyOf(invocation: InvocationRequest | null): string | null {
  return metadataStringValue(invocation?.metadata, "requesterSessionId")
    ?? metadataStringValue(invocation?.metadata, "replyToSessionId")
    ?? (invocation?.origin?.sessionAddress?.trim() || null);
}

function askOf(flight: ScoutFlightRecord, invocation: InvocationRequest | null): Ask {
  const meta = extractFlightRuntimeMetadata(flight);
  return {
    id: invocation?.id ?? flight.invocationId,
    sentAt: invocation?.createdAt || flight.startedAt || 0,
    flight,
    invocation,
    meta,
    phase: phaseOf(flight.state),
    runRoot: metadataStringValue(invocation?.metadata, "workPlanRootWorkId"),
  };
}

function streamsOf(asks: Ask[]): Stream[] {
  const streams = new Map<string, Stream>();
  for (const ask of asks) {
    const key = ask.runRoot ?? ask.id;
    const stream = streams.get(key);
    if (stream) {
      stream.asks.push(ask);
      stream.sentAt = Math.min(stream.sentAt, ask.sentAt);
    } else {
      streams.set(key, { key, asks: [ask], runRoot: ask.runRoot, sentAt: ask.sentAt });
    }
  }
  return [...streams.values()];
}

const isActive = (stream: Stream) => stream.asks.some((ask) => !isDone(ask.phase));

function isListed(stream: Stream, now: number): boolean {
  if (isActive(stream)) return now - stream.sentAt < ACTIVE_MS;
  return stream.asks.some((ask) => now - (ask.flight.completedAt ?? 0) < RECENT_MS);
}

/** A row's phase from its parts: any work outranks waiting, and waiting outranks a finish. */
function phaseOfAll(phases: readonly LedgerPhase[]): LedgerPhase {
  const order = ["running", "waiting", "waking", "queued", "failed", "completed"] as const;
  return order.find((phase) => phases.includes(phase)) ?? "cancelled";
}

/** The run's own finish is final. Until then its members say how it stands. */
function phaseOfRun(run: WorkRunSummary): LedgerPhase {
  if (run.state === "partial") return "failed";
  const state = phaseOf(run.state);
  return isDone(state) ? state : phaseOfAll(membersOf(run).map((worker) => phaseOf(worker.state)));
}

const membersOf = (run: WorkRunSummary) => [...run.workers, ...(run.synthesizer ? [run.synthesizer] : [])];

function invocationHarness(invocation: InvocationRequest | null): string | null {
  const raw = metadataStringValue(invocation?.metadata, "harness")
    ?? metadataStringValue(invocation?.metadata, "targetHarness")
    ?? metadataStringValue(invocation?.metadata, "requestedHarness");
  if (raw) return raw;
  const runtime = metadataStringValue(invocation?.metadata, "runtime");
  return runtime ? runtime.split("/")[0]?.trim() || null : null;
}

function invocationModel(invocation: InvocationRequest | null): string | null {
  const raw = metadataStringValue(invocation?.metadata, "model")
    ?? metadataStringValue(invocation?.metadata, "requestedModel");
  if (raw) return raw;
  const runtime = metadataStringValue(invocation?.metadata, "runtime");
  return runtime ? runtime.split("/")[1]?.trim() || null : null;
}

function rowHarness(asks: readonly Ask[], fallback: Ask): string | null {
  const values = [...new Set(asks.map((ask) => ask.meta.harness ?? invocationHarness(ask.invocation) ?? inferTargetHarness(ask.flight.targetAgentId)).filter(Boolean))];
  return values.length === 1 ? values[0]! : (asks.length === 1 ? fallback.meta.harness ?? invocationHarness(fallback.invocation) ?? inferTargetHarness(fallback.flight.targetAgentId) : null);
}
function hostOf(ask: Ask): string | null {
  const target = ask.flight.targetAgentId ?? "";
  const node = ask.meta.nodeId ?? ask.invocation?.targetNodeId ?? (target.includes(".") ? target.slice(target.lastIndexOf(".") + 1) : null);
  return node ? node.replace(/-openscout$/, "") : null;
}

const questionText = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 280);

function questionOf(view: OperatorCardView): LedgerQuestion {
  const card = view.card;
  const options = card?.kind === "decision" ? card.options.map((option) => option.label)
    : card?.kind === "permission" ? card.answers.map((answer) => answer.label) : view.plain.options;
  return {
    id: view.id,
    ...(view.origin === "permission" || card?.kind === "permission" ? { permission: true } : {}),
    text: questionText(card?.question || view.plain.question),
    options: options.filter(Boolean).slice(0, 4).map((option) => option.slice(0, 80)),
    since: view.createdAt,
  };
}

/** A permission needs an exact task. Other questions can follow the asker's latest task. */
export function assignQuestions(
  views: readonly OperatorCardView[],
  asks: readonly { id: string; sentAt: number; active: boolean; targetAgentId: string }[],
): Map<string, LedgerQuestion[]> {
  const out = new Map<string, LedgerQuestion[]>();
  for (const view of views) {
    if (view.state !== "open" && view.state !== "needs_material") continue;
    const question = questionOf(view);
    // Never guess a permission's owner from an agent name or a timestamp.
    const owner = asks.find((ask) => ask.active && ask.id === view.taskId)
      ?? (question.permission ? undefined : asks.filter((ask) => ask.active && ask.targetAgentId === view.askedBy && ask.sentAt <= view.createdAt)
        .sort((a, b) => b.sentAt - a.sentAt)[0]);
    if (!owner) continue;
    out.set(owner.id, [...(out.get(owner.id) ?? []), question]);
  }
  return out;
}

function partsOf(run: WorkRunSummary | null, asks: Ask[], questions: Map<string, LedgerQuestion[]>): LedgerPart[] {
  if (asks.length < 2 && !run) return [];
  const byFlight = new Map(asks.map((ask) => [ask.flight.id, ask]));
  const waitOf = (ask: Ask | undefined, phase: LedgerPhase): Pick<LedgerPart, "phase" | "waitingOn" | "since"> => {
    const asked = ask ? questions.get(ask.id)?.[0] : undefined;
    if (asked) return { phase: "waiting", waitingOn: "you", since: asked.since };
    if (phase !== "waiting") return { phase, waitingOn: null, since: null };
    return { phase, waitingOn: ask?.meta.waitingOnLabel ?? null, since: ask?.meta.waitingOnSince ?? null };
  };
  if (!run) {
    return asks.map((ask) => ({
      label: compactTarget(ask.flight.targetAgentId, metadataStringValue(ask.flight.metadata, "targetDisplayName")) ?? ask.meta.harness ?? "Worker",
      ...waitOf(ask, ask.phase),
    }));
  }
  return membersOf(run).map((worker) => ({
    // Pool members are labelled "<harness/model> #2: <item>"; the item is what sets them apart.
    label: (worker.item?.trim() || worker.label.replace(/^\S+ #\d+: /, "")).replace(/\s+/g, " ").slice(0, 80),
    ...waitOf(worker.flightId ? byFlight.get(worker.flightId) : undefined, phaseOf(worker.state)),
  }));
}

async function stepsFor(source: LedgerSource, ask: Ask): Promise<LedgerStep[]> {
  const milestones: LedgerStep[] = [{ ts: ask.sentAt, kind: "lifecycle", source: "scout", summary: "Sent" }];
  if (ask.meta.acknowledgedAt) milestones.push({ ts: ask.meta.acknowledgedAt, kind: "session", source: "scout", summary: "Picked up" });
  if (isDone(ask.phase) || !ask.meta.sessionId) return milestones;
  const native = ask.meta.endpointId ? await source.nativeSession(ask.meta.endpointId).catch(() => null) : null;
  // One session takes many asks, so what it did before this one is not this task's progress.
  const events = (await source.steps({ sessionId: native ?? ask.meta.sessionId, nodeId: ask.meta.nodeId }).catch(() => []))
    .filter((event) => (event.ts ?? ask.sentAt) >= ask.sentAt && stepText(event));
  // What the agent said reads better than the commands it ran. Commands fill in when it says little.
  const said = events.filter((event) => event.kind !== "tool").slice(-3);
  const room = 3 - said.length;
  const ran = room ? events.filter((event) => event.kind === "tool").slice(-room) : [];
  return [...milestones, ...said, ...ran].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
}

async function rowOf(source: LedgerSource, stream: Stream, questions: Map<string, LedgerQuestion[]>): Promise<LedgerRow> {
  const lead = stream.asks.find((ask) => !isDone(ask.phase)) ?? stream.asks.at(-1)!;
  const { flight, meta, invocation } = lead;
  const conversationId = invocation?.conversationId ?? meta.conversationId;
  const workId = stream.runRoot ?? meta.workId;
  const [run, workTitle, steps] = await Promise.all([
    stream.runRoot ? source.run(stream.runRoot).catch(() => null) : null,
    meta.workId && !stream.runRoot ? source.workTitle(meta.workId, conversationId).catch(() => null) : null,
    stepsFor(source, lead),
  ]);
  const operator = flight.targetAgentId === "operator";
  const name = stream.runRoot ? null : compactTarget(flight.targetAgentId, metadataStringValue(flight.metadata, "targetDisplayName"));
  const phase = run ? phaseOfRun(run) : phaseOfAll(stream.asks.map((ask) => ask.phase));
  const parts = partsOf(run, stream.asks, questions);
  const output = [flight.output, flight.summary].find((text) => text?.trim() && !isFiller(text)) ?? null;
  return toLedgerRow({
    key: stream.key,
    flightId: flight.id,
    title: ledgerTitle(
      stream.runRoot ? run?.title ?? metadataStringValue(invocation?.metadata, "workPlanTitle") : workTitle,
      metadataStringValue(flight.metadata, "title"), name, rowHarness(stream.asks, lead),
    ),
    name,
    model: meta.model ?? invocationModel(invocation),
    harness: rowHarness(stream.asks, lead),
    host: operator ? null : hostOf(lead),
    phase,
    canCancel: !stream.runRoot && !operator && (phase === "queued" || phase === "waking"),
    startedAt: stream.sentAt || null,
    completedAt: isDone(phase) ? Math.max(0, ...stream.asks.map((ask) => ask.flight.completedAt ?? 0)) || null : null,
    operator: operator && !isDone(phase),
    wait: isDone(phase) || !meta.waitingOnLabel ? null
      : { kind: meta.waitingOnKind, text: meta.waitingOnLabel, since: meta.waitingOnSince },
    output,
    error: flight.error ?? flight.summary ?? null,
    parts,
    questions: stream.asks.flatMap((ask) => questions.get(ask.id) ?? []).slice(0, 3),
    steps,
    ...source.links({ flight, workId, conversationId }),
  });
}

/** The rows one card shows, or that it should fold away. Null when the task is unknown. */
export async function readWorkLedger(
  source: LedgerSource,
  cards: LedgerCards,
  { flightId, card }: LedgerRequest,
  now = Date.now(),
): Promise<WorkLedger | null> {
  // A finished card asks only whether it is still the newest: no runtime reads (unless expanding).
  if (card.idle && card.at && !card.expanded) {
    const known = cards.placeKnown({ flightId, at: card.at }, now);
    if (known) return { superseded: known === "superseded" && !card.pinned, rows: null, more: 0 };
  }

  const noteAnchor = flightId.startsWith("note:") ? cards.note(flightId, now) : null;
  let anchor: Ask | null = null;
  let chat: string | null = null;
  let requesterId: string | null = null;
  let anchorAt = card.at ?? now;

  if (noteAnchor) {
    chat = noteAnchor.chat;
    requesterId = noteAnchor.requesterId;
    anchorAt = card.at ?? noteAnchor.at;
  } else {
    const initialFlight = await source.flight(flightId);
    if (!initialFlight) return null;
    const flight = await resolveFlight(source, initialFlight);
    const invocation = await source.invocation(flight.invocationId).catch(() => null);
    anchor = askOf(flight, invocation);
    chat = chatKeyOf(invocation);
    requesterId = flight.requesterId;
    anchorAt = card.at ?? anchor.sentAt;
  }

  const ref = { flightId, at: anchorAt };
  const place = chat ? cards.place(chat, ref, now) : "solo";
  if (place === "superseded" && !card.pinned) return { superseded: true, rows: null, more: 0 };

  let asks: Ask[] = anchor ? [anchor] : [];
  if (chat && requesterId && ((place === "newest" && !card.pinned) || anchor?.runRoot)) {
    const sent = (await source.asksFrom(requesterId, ASKS_READ).catch(() => []))
      .filter((ask) => (!anchor || ask.id !== anchor.id) && chatKeyOf(ask) === chat && now - ask.createdAt < ACTIVE_MS)
      .filter((ask) => place === "newest" || metadataStringValue(ask.metadata, "workPlanRootWorkId") === anchor?.runRoot);
    const flights = await Promise.all(sent.map(async (ask) => {
      const latest = await source.latestFlight(ask.id).catch(() => null);
      return latest ? resolveFlight(source, latest) : null;
    }));
    const seenFlights = new Set<string>(anchor ? [anchor.flight.id] : []);
    asks = [...asks, ...sent.flatMap((ask, index) => {
      const resolved = flights[index];
      if (!resolved || seenFlights.has(resolved.id)) return [];
      seenFlights.add(resolved.id);
      return [askOf(resolved, ask)];
    })].sort((a, b) => a.sentAt - b.sentAt);
  }

  const streams = streamsOf(asks);
  const ownStreamPred = (stream: Stream) => Boolean(anchor && stream.asks.includes(anchor));
  const listed = streams.filter((stream) => ownStreamPred(stream) || isListed(stream, now));
  const streamPhase = (stream: Stream) => phaseOfAll(stream.asks.map((ask) => ask.phase));
  const streamRank = (stream: Stream) => {
    const phase = streamPhase(stream);
    if (phase === "waiting") return 0;
    if (!isDone(phase)) return 1;
    if (phase === "failed") return 2;
    return 3;
  };
  const streamAt = (stream: Stream) => {
    const phase = streamPhase(stream);
    if (phase === "waiting") return Math.min(...stream.asks.map((ask) => ask.meta.waitingOnSince ?? ask.sentAt));
    if (!isDone(phase)) return Math.max(...stream.asks.map((ask) => ask.sentAt));
    return Math.max(...stream.asks.map((ask) => ask.flight.completedAt ?? ask.sentAt));
  };

  const chatNotes = chat && place === "newest" && !card.pinned
    ? cards.notesForChat(chat, now)
    : noteAnchor ? [noteAnchor] : [];

  type Item =
    | { kind: "stream"; stream: Stream; rank: number; at: number; own: boolean }
    | { kind: "note"; note: typeof chatNotes[number]; rank: number; at: number; own: boolean };

  const items: Item[] = [
    ...listed.map((stream) => ({
      kind: "stream" as const,
      stream,
      rank: streamRank(stream),
      at: streamAt(stream),
      own: ownStreamPred(stream),
    })),
    ...chatNotes.map((note) => ({
      kind: "note" as const,
      note,
      rank: 3,
      at: note.at,
      own: Boolean(noteAnchor && note.key === noteAnchor.key),
    })),
  ].sort((a, b) => {
    const rankDiff = a.rank - b.rank;
    if (rankDiff) return rankDiff;
    return a.rank === 0 ? a.at - b.at : b.at - a.at;
  });

  const cap = card.expanded ? items.length : LEDGER_ROW_CAP;
  let kept = items.slice(0, cap);
  // Keep the card's own task or note visible when not expanded if it fell past the cap.
  if (!card.expanded && !kept.some((item) => item.own)) {
    const ownItem = items.find((item) => item.own);
    if (ownItem) kept = [...kept.slice(0, Math.max(0, cap - 1)), ownItem];
  }

  const keptStreams = kept.flatMap((item) => (item.kind === "stream" ? [item.stream] : []));
  const shown = keptStreams.flatMap((stream) => stream.asks);
  const views = shown.some((ask) => !isDone(ask.phase)) ? await source.openQuestions().catch(() => []) : [];
  const questions = assignQuestions(views, shown.map((ask) => ({
    id: ask.id, sentAt: ask.sentAt, active: !isDone(ask.phase), targetAgentId: ask.flight.targetAgentId,
  })));
  // The request can reach the flight before the operator's card is available.
  for (const ask of shown) {
    const pending = flightPermissionRequest(ask.flight);
    if (!pending) continue;
    const assigned = questions.get(ask.id) ?? [];
    if (assigned.some(q => q.id === pending.requestId)) continue;
    questions.set(ask.id, [{
      id: pending.requestId, permission: true,
      text: questionText(pending.summary || ask.meta.waitingOnLabel || "Approval needed"),
      options: [], since: ask.meta.waitingOnSince,
    }, ...assigned]);
  }
  const streamRows = new Map<Stream, LedgerRow>(
    await Promise.all(keptStreams.map(async (stream) => [stream, await rowOf(source, stream, questions)] as const)),
  );
  const rows = kept.map((item) => (item.kind === "stream" ? streamRows.get(item.stream)! : item.note.row));

  // Register original + resolved flight IDs and note keys so older cards in the chat fold cleanly.
  const listedIds = new Set<string>([
    flightId,
    ...items.flatMap((item) => (item.kind === "stream" ? item.stream.asks.map((ask) => ask.flight.id) : [item.note.key])),
  ]);
  if (chat && place === "newest") cards.lists(chat, ref, listedIds);
  const more = Math.max(0, items.length - kept.length);
  return { superseded: false, rows, more, summary: summarySentence(rows, more) };
}
