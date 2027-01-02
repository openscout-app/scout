/**
 * Zero-inference state & RPC controller for the Scout Control Plane MCP App
 * (`ui://scout/artifacts.html`).
 *
 * Every tab switch, filter change, board switch, session peek, and refresh
 * runs directly against Scout's app-only (`visibility: ["app"]`) MCP tools
 * with zero LLM turns and zero token cost.
 *
 * Designed as a clean Architect/Designer seam: this store owns data shapes,
 * caching, monotonic request deduplication, error/runtime states, and RPC
 * calls; `artifacts-client.ts` + `control-plane-css.ts` own presentation.
 */
import type { CallToolParams, CallToolResult } from "./host-bridge.ts";
import { resultText, runtimeUnavailable } from "./card.ts";

export type ControlPlaneTab = "overview" | "board" | "radar" | "decisions" | "rooms";
export type BoardFilter = "ready" | "blocked" | "claimed";
export type RadarMode = "local" | "fleet" | "hosts";
export type RoomsView = "inbox" | "feed" | "chat";

export const CONTROL_PLANE_TABS: readonly ControlPlaneTab[] = [
  "overview",
  "board",
  "radar",
  "decisions",
  "rooms",
];

export interface ControlPlaneAttention {
  needsYou: number | null;
  working: number | null;
  decisions: number | null;
}

export interface ControlPlaneBoardSummary {
  boardId: string | null;
  boardName: string | null;
  boardCount: number;
  ready: number;
  blocked: number;
  claimed: number;
}

export interface ControlPlaneShow {
  id: string;
  title?: string;
  caption?: string;
  url?: string;
  createdAt?: number;
  author?: string;
}

export interface ControlPlaneFlight {
  id: string;
  workId?: string;
  phase?: string;
  terminal?: boolean;
  canCancel?: boolean;
  title?: string;
  prompt?: string;
  summary?: string;
  targetAgentId?: string;
  harness?: string;
  host?: string;
  project?: string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  workUrl?: string;
  followUrl?: string;
}

export interface OverviewPayload {
  generatedAt?: number;
  initialTab?: ControlPlaneTab;
  counts?: { shows?: number; flights?: number; activeFlights?: number };
  attention?: ControlPlaneAttention | null;
  boardSummary?: ControlPlaneBoardSummary | null;
  shows?: ControlPlaneShow[];
  flights?: ControlPlaneFlight[];
}

export interface BoardCardItem {
  workId: string;
  column?: string;
  title?: string;
  url?: string | null;
  waitingOn?: string | null;
  reviewPending?: boolean;
  summary?: string | null;
  ownerName?: string | null;
  ownerId?: string | null;
  activeFlight?: { state?: string; harness?: string } | null;
  claim?: { claimantName?: string | null; claimantId?: string | null; leaseExpiresAt?: number | null; status?: string } | null;
  swarm?: { unmetNeeds?: unknown[] } | null;
}

export interface BoardSnapshotPayload {
  filter?: BoardFilter;
  filterCounts?: Record<BoardFilter, number>;
  board?: { id?: string; name?: string };
  boards?: Array<{ id: string; name?: string; count?: number; openCount?: number }>;
  columns?: Array<{ id: string; name?: string; state?: string }>;
  cards?: BoardCardItem[];
}

export interface RadarSessionItem {
  identity?: { nodeId?: string; harness?: string; nativeSessionId?: string };
  host?: string;
  local?: boolean;
  title?: string | null;
  cwd?: string | null;
  repoName?: string | null;
  branch?: string | null;
  activity?: { state?: string; lastActivityAt?: number | null; ageSeconds?: number | null };
  headline?: string | null;
  goal?: string | null;
  approval?: string | null;
  blockers?: string[];
  hasBlocker?: boolean;
  agentNickname?: string | null;
}

export interface RadarMachineItem {
  host?: string;
  nodeName?: string | null;
  local?: boolean;
  reach?: "answering" | "no_answer";
  activity?: { agents?: number; working?: number; liveSessions?: number; runningWork?: number };
  projects?: { total?: number };
  error?: string;
  next?: string;
}

export interface RadarSnapshotPayload {
  mode?: RadarMode;
  scope?: string;
  generatedAt?: number;
  /** One machine's rows (`mode: "local"`). */
  sessions?: RadarSessionItem[];
  nodeId?: string;
  availability?: string;
  totalMatched?: number;
  /** The fleet read (`mode: "fleet"`) groups its rows and names what it could not see. */
  waitingOnOperator?: RadarSessionItem[];
  workingNow?: RadarSessionItem[];
  recentlyFinished?: Array<{ session?: RadarSessionItem | null }>;
  cantSee?: Array<{ host?: string; why?: string }>;
  machines?: RadarMachineItem[];
}

export interface SessionBriefItem {
  identity?: { nodeId?: string; harness?: string; nativeSessionId?: string };
  title?: string | null;
  cwd?: string | null;
  activity?: { state?: string; lastActivityAt?: number | null; ageSeconds?: number | null };
  workspace?: { repoName?: string | null; branch?: string | null; changedCount?: number; dirtyFiles?: string[] };
  goal?: string | null;
  latestIntent?: string | null;
  recentActions?: unknown[];
  blockers?: string[];
}

/** `scout_session_peek` answers with the brief itself; a wrapped `brief` is read too. */
export interface SessionPeekPayload extends SessionBriefItem {
  ref?: string;
  host?: string | null;
  brief?: SessionBriefItem;
}

export interface DecisionOptionItem {
  key?: string;
  label?: string;
  result?: string;
}

export interface DecisionItem {
  id: string;
  askedBy?: string;
  createdAt?: number;
  state?: "open" | "needs_material" | "answered" | "defaulted" | "closed";
  plain?: { question?: string; options?: string[]; because?: string; defaultAction?: string };
  card?: {
    kind?: "decision" | "permission";
    question?: string;
    options?: DecisionOptionItem[];
    action?: {
      summary?: string;
      tool?: string;
      command?: string;
      target?: string;
      fields?: Array<{ key: string; value: string }>;
    };
    where?: string | { project?: string; session?: string; harness?: string; host?: string };
    scope?: string;
    reason?: string;
    answers?: Array<{ kind?: string; label?: string; grants?: string[] }>;
  };
  answer?: { answer?: string; text?: string; at?: number; by?: "operator" | "default" };
}

export interface DecisionsSnapshotPayload {
  decisions?: DecisionItem[];
  decision?: DecisionItem;
}

export interface RoomsSnapshotPayload {
  view?: RoomsView;
  senderId?: string;
  agentId?: string;
  channel?: string;
  messages?: Array<Record<string, unknown>>;
  items?: Array<Record<string, unknown>>;
  subscriptions?: Array<Record<string, unknown>>;
  rooms?: Array<Record<string, unknown>>;
}

export interface TabLoadError {
  text: string;
  down: boolean;
}

export interface TabSlice<T> {
  data: T | null;
  loading: boolean;
  error: TabLoadError | null;
  updatedAt: number | null;
}

export interface ControlPlaneState {
  activeTab: ControlPlaneTab;
  overview: TabSlice<OverviewPayload> & {
    selectedFlightId: string | null;
    tail: TabSlice<{ events?: Array<{ timestamp?: number; label?: string; detail?: string; kind?: string; text?: string }>; flight?: Record<string, unknown> }> & { flightId: string | null };
  };
  board: TabSlice<BoardSnapshotPayload> & {
    filter: BoardFilter;
    boardId: string | null;
    selectedWorkId: string | null;
  };
  radar: TabSlice<RadarSnapshotPayload> & {
    mode: RadarMode;
    selectedRef: string | null;
    peek: TabSlice<SessionPeekPayload> & { ref: string | null; host: string | null };
  };
  decisions: TabSlice<DecisionsSnapshotPayload> & {
    selectedId: string | null;
  };
  rooms: TabSlice<RoomsSnapshotPayload> & {
    view: RoomsView;
  };
}

export interface ControlPlaneTransport {
  canTools: () => boolean;
  callTool: (params: CallToolParams) => Promise<CallToolResult>;
  onChange: () => void;
  now?: () => number;
}

/** A cached read older than this draws at once and refreshes behind itself. */
const STALE_MS = 60_000;

type SliceName = ControlPlaneTab | "peek" | "tail";

function emptySlice<T>(): TabSlice<T> {
  return { data: null, loading: false, error: null, updatedAt: null };
}

function extractError(result: CallToolResult, fallback: string): TabLoadError {
  const detail = result.structuredContent?.detail;
  return {
    text: (typeof detail === "string" && detail.trim().slice(0, 240)) || resultText(result, 240) || fallback,
    down: runtimeUnavailable(result),
  };
}

export function isControlPlaneTab(value: unknown): value is ControlPlaneTab {
  return typeof value === "string" && (CONTROL_PLANE_TABS as readonly string[]).includes(value);
}

/** Radar rows from either read: one machine's list, or the fleet's three groups. */
export function radarSessions(data: RadarSnapshotPayload): RadarSessionItem[] {
  if (Array.isArray(data.sessions)) return data.sessions;
  const finished = (data.recentlyFinished ?? []).map((entry) => entry.session);
  return [...(data.waitingOnOperator ?? []), ...(data.workingNow ?? []), ...finished]
    .filter((session): session is RadarSessionItem => Boolean(session));
}

/** The exact ref peek takes (`<nodeId>/<harness>/<nativeSessionId>`), or the bare id when that is all there is. */
export function sessionRef(session: RadarSessionItem, nodeId?: string): string | null {
  const id = session.identity;
  if (!id?.nativeSessionId) return null;
  const node = id.nodeId ?? nodeId;
  return node && id.harness ? `${node}/${id.harness}/${id.nativeSessionId}` : id.nativeSessionId;
}

/**
 * Pure controller for the zero-inference Scout Control Plane.
 * Guards every async fetch with a per-slice monotonic sequence number so
 * fast tab switches or filter clicks never overwrite newer state.
 */
export class ControlPlaneStore {
  readonly state: ControlPlaneState;
  private readonly seq: Record<SliceName, number> = { overview: 0, board: 0, radar: 0, peek: 0, decisions: 0, rooms: 0, tail: 0 };
  /** The last good answer to each distinct read, so going back to a filter, mode or session draws at once. */
  private readonly seen = new Map<string, { data: unknown; updatedAt: number | null }>();
  private readonly now: () => number;

  constructor(private readonly transport: ControlPlaneTransport) {
    this.now = transport.now ?? (() => Date.now());
    this.state = {
      activeTab: "overview",
      overview: { ...emptySlice(), selectedFlightId: null, tail: { ...emptySlice(), flightId: null } },
      board: { ...emptySlice(), filter: "ready", boardId: null, selectedWorkId: null },
      radar: { ...emptySlice(), mode: "local", selectedRef: null, peek: { ...emptySlice(), ref: null, host: null } },
      decisions: { ...emptySlice(), selectedId: null },
      rooms: { ...emptySlice(), view: "inbox" },
    };
  }

  /** Hydrate initial overview result delivered by `ontoolresult` for `artifact_view`. */
  hydrateInitialResult(result: CallToolResult): void {
    this.seq.overview += 1;
    const slice = this.state.overview;
    slice.loading = false;
    if (result.isError) {
      slice.error = extractError(result, "Scout did not answer.");
      this.transport.onChange();
      return;
    }
    const payload = (result.structuredContent ?? {}) as OverviewPayload;
    this.adopt("overview", payload);
    slice.error = null;
    if (payload.boardSummary?.boardId && !this.state.board.boardId) {
      this.state.board.boardId = payload.boardSummary.boardId;
    }
    const tab = isControlPlaneTab(payload.initialTab) ? payload.initialTab : "overview";
    this.state.activeTab = tab;
    this.transport.onChange();
    // A reopened chat replays the result it was saved with, so an old one is read again.
    void this.ensureTabLoaded(tab, false);
  }

  /** Switch to any tab at zero LLM cost; renders cached data immediately and refreshes if needed. */
  async selectTab(tab: ControlPlaneTab, options: { forceRefresh?: boolean } = {}): Promise<void> {
    if (!isControlPlaneTab(tab)) return;
    const changed = this.state.activeTab !== tab;
    this.state.activeTab = tab;
    if (changed) this.transport.onChange();
    await this.ensureTabLoaded(tab, Boolean(options.forceRefresh));
  }

  /** Refresh whichever tab is currently visible, and the open session brief with it. */
  async refreshActiveTab(): Promise<void> {
    const { activeTab, radar } = this.state;
    await Promise.all([
      this.ensureTabLoaded(activeTab, true),
      activeTab === "radar" && radar.selectedRef ? this.load("peek") : null,
    ]);
  }

  async ensureTabLoaded(tab: ControlPlaneTab, force: boolean): Promise<void> {
    const { data, loading, updatedAt } = this.state[tab];
    const fresh = loading || (data && this.now() - (updatedAt ?? 0) < STALE_MS);
    if (force || !fresh) await this.load(tab);
  }

  async setBoardFilter(filter: BoardFilter): Promise<void> {
    const { board } = this.state;
    board.filter = filter;
    board.selectedWorkId = null;
    // The board's name, list and counts stay on screen while the new cards load.
    this.recall("board", board.data && { ...board.data, filter, cards: undefined });
    await this.load("board");
  }

  async setBoardId(boardId: string | null): Promise<void> {
    const { board } = this.state;
    if (boardId === board.boardId && board.data) return;
    board.boardId = boardId;
    board.selectedWorkId = null;
    this.recall("board", board.data && { boards: board.data.boards });
    await this.load("board");
  }

  selectBoardWork(workId: string | null): void {
    this.state.board.selectedWorkId = this.state.board.selectedWorkId === workId ? null : workId;
    this.transport.onChange();
  }

  async setRadarMode(mode: RadarMode): Promise<void> {
    this.state.radar.mode = mode;
    this.clearPeek(false);
    this.recall("radar");
    await this.load("radar");
  }

  /** Opens a session's brief in place; the same session again closes it. */
  async peekSession(ref: string, host?: string | null): Promise<void> {
    if (!ref.trim()) return;
    if (this.state.radar.selectedRef === ref) {
      this.clearPeek();
      return;
    }
    this.clearPeek(false);
    this.state.radar.selectedRef = ref;
    Object.assign(this.state.radar.peek, { ref, host: host ?? null });
    this.recall("peek");
    if (!this.transport.canTools()) this.transport.onChange();
    await this.load("peek");
  }

  clearPeek(notify = true): void {
    this.seq.peek += 1;
    this.state.radar.selectedRef = null;
    this.state.radar.peek = { ...emptySlice<SessionPeekPayload>(), ref: null, host: null };
    if (notify) this.transport.onChange();
  }

  selectDecision(id: string | null): void {
    this.state.decisions.selectedId = this.state.decisions.selectedId === id ? null : id;
    this.transport.onChange();
  }

  async selectFlight(flightId: string | null): Promise<void> {
    const next = this.state.overview.selectedFlightId === flightId ? null : flightId;
    this.state.overview.selectedFlightId = next;
    this.state.overview.tail = { ...emptySlice(), flightId: next };
    if (!next) {
      this.seq.tail += 1;
      this.transport.onChange();
      return;
    }
    this.recall("tail");
    if (!this.transport.canTools()) this.transport.onChange();
    await this.load("tail");
  }

  hasActiveWork(): boolean {
    const ov = this.state.overview.data;
    if ((ov?.attention?.working ?? 0) > 0 || (ov?.attention?.needsYou ?? 0) > 0 || (ov?.attention?.decisions ?? 0) > 0) return true;
    if (ov?.flights?.some((f) => !f.terminal)) return true;
    const decs = this.state.decisions.data;
    if (decs && (decs.decisions ?? (decs.decision ? [decs.decision] : [])).some(isOpenDecision)) return true;
    const rad = this.state.radar.data;
    if (rad && radarSessions(rad).some((s) => s.activity?.state === "working" || s.activity?.state === "waiting_for_approval" || Boolean(s.approval))) return true;
    return false;
  }

  async setRoomsView(view: RoomsView): Promise<void> {
    this.state.rooms.view = view;
    this.recall("rooms");
    await this.load("rooms");
  }

  /** Reads one slice through its app-only tool. A newer read of the same slice wins. */
  async load(name: SliceName, options?: { silent?: boolean }): Promise<void> {
    if (!this.transport.canTools()) return;
    const silent = options?.silent === true;
    const token = ++this.seq[name];
    const slice = this.slice(name);
    const failed = `Could not read ${name === "peek" ? "this session" : name === "tail" ? "this ask" : name}.`;
    let error: TabLoadError | null = null;
    if (!silent) {
      slice.loading = true;
      this.transport.onChange();
    }
    try {
      const result = await this.transport.callTool(this.request(name));
      if (token !== this.seq[name]) return;
      const payload = result.structuredContent ?? {};
      if (result.isError || payload.ok === false) error = extractError(result, failed);
      else this.adopt(name, payload);
    } catch (cause) {
      if (token !== this.seq[name]) return;
      error = { text: cause instanceof Error ? cause.message : failed, down: false };
    }
    slice.error = error;
    slice.loading = false;
    this.transport.onChange();
  }

  private slice(name: SliceName): TabSlice<unknown> {
    if (name === "peek") return this.state.radar.peek;
    if (name === "tail") return this.state.overview.tail;
    return this.state[name];
  }

  private request(name: SliceName): CallToolParams {
    const { overview, board, radar, rooms } = this.state;
    switch (name) {
      case "overview":
        return { name: "artifact_view", arguments: {} };
      case "tail":
        return { name: "scout_flight_tail", arguments: { flightId: overview.tail.flightId, limit: 8 } };
      case "board":
        return {
          name: "scout_board_snapshot",
          arguments: { filter: board.filter, perColumn: 12, ...(board.boardId ? { boardId: board.boardId } : {}) },
        };
      case "radar":
        return { name: "scout_radar_snapshot", arguments: { mode: radar.mode, limit: 25 } };
      case "peek":
        return {
          name: "scout_session_peek",
          arguments: { ref: radar.peek.ref, ...(radar.peek.host ? { on: radar.peek.host } : {}) },
        };
      case "decisions":
        return { name: "scout_decisions_snapshot", arguments: { all: true } };
      case "rooms":
        return { name: "scout_rooms_snapshot", arguments: { view: rooms.view, limit: 25 } };
    }
  }

  private adopt(name: SliceName, payload: OverviewPayload & BoardSnapshotPayload): void {
    const slice = this.slice(name);
    slice.data = payload;
    slice.updatedAt = payload.generatedAt ?? this.now();
    if (name === "board") {
      const { overview, board } = this.state;
      const summary = overview.data?.boardSummary;
      const counts = payload.filterCounts;
      if (payload.board?.id) board.boardId = payload.board.id;
      // The Overview tile and the tab badge follow the board on screen.
      if (counts && overview.data) {
        overview.data = {
          ...overview.data,
          boardSummary: {
            boardId: payload.board?.id ?? summary?.boardId ?? null,
            boardName: payload.board?.name ?? summary?.boardName ?? null,
            boardCount: payload.boards?.length ?? summary?.boardCount ?? 1,
            ready: Number(counts.ready) || 0,
            blocked: Number(counts.blocked) || 0,
            claimed: Number(counts.claimed) || 0,
          },
        };
      }
    }
    // Keyed after adoption: the first board read learns its board id from the answer.
    this.seen.set(JSON.stringify(this.request(name)), { data: payload, updatedAt: slice.updatedAt });
  }

  /** Points a slice at the cached answer to its current read, or at `rest` until one arrives. */
  private recall(name: SliceName, rest: object | null = null): void {
    const hit = this.seen.get(JSON.stringify(this.request(name)));
    Object.assign(this.slice(name), { data: hit?.data ?? rest, updatedAt: hit?.updatedAt ?? null, error: null });
  }

  /** Badge counts rendered on top-level tabs without waiting for every tab to open. */
  tabBadges(): Partial<Record<ControlPlaneTab, { count: number; attention?: boolean }>> {
    const badges: Partial<Record<ControlPlaneTab, { count: number; attention?: boolean }>> = {};
    const { overview, board, decisions } = this.state;
    const attention = overview.data?.attention;
    /** The first count above zero wins; the leading one asks for attention. */
    const badge = (tab: ControlPlaneTab, urgent: unknown, calm?: unknown) => {
      if (Number(urgent) > 0) badges[tab] = { count: Number(urgent), attention: true };
      else if (Number(calm) > 0) badges[tab] = { count: Number(calm) };
    };
    const counts = board.data?.filterCounts ?? overview.data?.boardSummary;
    badge("board", counts?.blocked, counts?.ready);
    badge("radar", attention?.needsYou, attention?.working);
    const read = decisions.data;
    const all = read?.decisions ?? (read?.decision ? [read.decision] : []);
    badge("decisions", read ? all.filter(isOpenDecision).length : attention?.decisions);
    return badges;
  }
}

export function isOpenDecision(decision: DecisionItem): boolean {
  return decision.state === "open" || decision.state === "needs_material";
}
