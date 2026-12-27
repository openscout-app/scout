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
  sessions?: RadarSessionItem[];
  machines?: RadarMachineItem[];
  hosts?: RadarMachineItem[];
  total?: number;
  gaps?: string[];
}

export interface SessionPeekPayload {
  ref?: string;
  host?: string | null;
  brief?: {
    identity?: { nodeId?: string; harness?: string; nativeSessionId?: string };
    title?: string | null;
    cwd?: string | null;
    activity?: { state?: string; lastActivityAt?: number | null; ageSeconds?: number | null };
    workspace?: { repoName?: string | null; branch?: string | null; changedCount?: number; dirtyFiles?: string[] };
    goal?: string | null;
    latestIntent?: string | null;
    recentActions?: unknown[];
    blockers?: string[];
  };
  title?: string | null;
  goal?: string | null;
  latestIntent?: string | null;
  recentActions?: unknown[];
  blockers?: string[];
  workspace?: { repoName?: string | null; branch?: string | null; changedCount?: number; dirtyFiles?: string[] };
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
    action?: { summary?: string };
    where?: string;
    reason?: string;
    answers?: Array<{ kind?: string; label?: string }>;
  };
  answer?: { answer?: string; text?: string; at?: number; by?: "operator" | "default" };
}

export interface DecisionsSnapshotPayload {
  decisions?: DecisionItem[];
  decision?: DecisionItem;
}

export interface RoomsSnapshotPayload {
  view?: RoomsView;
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
  overview: TabSlice<OverviewPayload>;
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

function emptySlice<T>(): TabSlice<T> {
  return { data: null, loading: false, error: null, updatedAt: null };
}

function extractError(result: CallToolResult, fallback: string): TabLoadError {
  return {
    text: resultText(result, 240) || fallback,
    down: runtimeUnavailable(result),
  };
}

export function isControlPlaneTab(value: unknown): value is ControlPlaneTab {
  return typeof value === "string" && (CONTROL_PLANE_TABS as readonly string[]).includes(value);
}

/**
 * Pure controller for the zero-inference Scout Control Plane.
 * Guards every async fetch with a per-slice monotonic sequence number so
 * fast tab switches or filter clicks never overwrite newer state.
 */
export class ControlPlaneStore {
  readonly state: ControlPlaneState;
  private readonly seq = {
    overview: 0,
    board: 0,
    radar: 0,
    peek: 0,
    decisions: 0,
    rooms: 0,
  };
  private readonly now: () => number;

  constructor(private readonly transport: ControlPlaneTransport) {
    this.now = transport.now ?? (() => Date.now());
    this.state = {
      activeTab: "overview",
      overview: emptySlice<OverviewPayload>(),
      board: {
        ...emptySlice<BoardSnapshotPayload>(),
        filter: "ready",
        boardId: null,
        selectedWorkId: null,
      },
      radar: {
        ...emptySlice<RadarSnapshotPayload>(),
        mode: "local",
        selectedRef: null,
        peek: {
          ...emptySlice<SessionPeekPayload>(),
          ref: null,
          host: null,
        },
      },
      decisions: {
        ...emptySlice<DecisionsSnapshotPayload>(),
        selectedId: null,
      },
      rooms: {
        ...emptySlice<RoomsSnapshotPayload>(),
        view: "inbox",
      },
    };
  }

  /** Hydrate initial overview result delivered by `ontoolresult` for `artifact_view`. */
  hydrateInitialResult(result: CallToolResult): void {
    this.seq.overview += 1;
    if (result.isError) {
      this.state.overview = {
        data: this.state.overview.data,
        loading: false,
        error: extractError(result, "Scout did not answer."),
        updatedAt: this.state.overview.updatedAt,
      };
      this.transport.onChange();
      return;
    }
    const payload = (result.structuredContent ?? {}) as OverviewPayload;
    this.state.overview = {
      data: payload,
      loading: false,
      error: null,
      updatedAt: payload.generatedAt ?? this.now(),
    };
    if (payload.boardSummary?.boardId && !this.state.board.boardId) {
      this.state.board.boardId = payload.boardSummary.boardId;
    }
    const requestedTab = isControlPlaneTab(payload.initialTab) ? payload.initialTab : null;
    if (requestedTab && requestedTab !== "overview") {
      this.state.activeTab = requestedTab;
      this.transport.onChange();
      void this.ensureTabLoaded(requestedTab, false);
      return;
    }
    this.transport.onChange();
  }

  /** Switch to any tab at zero LLM cost; renders cached data immediately and refreshes if needed. */
  async selectTab(tab: ControlPlaneTab, options: { forceRefresh?: boolean } = {}): Promise<void> {
    if (!isControlPlaneTab(tab)) return;
    const changed = this.state.activeTab !== tab;
    this.state.activeTab = tab;
    if (changed) this.transport.onChange();
    await this.ensureTabLoaded(tab, Boolean(options.forceRefresh));
  }

  /** Refresh whichever tab is currently visible using its zero-token backing tool. */
  async refreshActiveTab(): Promise<void> {
    await this.ensureTabLoaded(this.state.activeTab, true);
  }

  async ensureTabLoaded(tab: ControlPlaneTab, force: boolean): Promise<void> {
    if (!this.transport.canTools()) return;
    switch (tab) {
      case "overview":
        if (force || !this.state.overview.data) await this.loadOverview();
        return;
      case "board":
        if (force || !this.state.board.data) await this.loadBoard();
        return;
      case "radar":
        if (force || !this.state.radar.data) await this.loadRadar();
        return;
      case "decisions":
        if (force || !this.state.decisions.data) await this.loadDecisions();
        return;
      case "rooms":
        if (force || !this.state.rooms.data) await this.loadRooms();
        return;
    }
  }

  async loadOverview(): Promise<void> {
    if (!this.transport.canTools()) return;
    const token = ++this.seq.overview;
    this.state.overview.loading = true;
    this.transport.onChange();
    try {
      const result = await this.transport.callTool({ name: "artifact_view", arguments: {} });
      if (token !== this.seq.overview) return;
      if (result.isError) {
        this.state.overview.error = extractError(result, "Could not refresh overview.");
      } else {
        const payload = (result.structuredContent ?? {}) as OverviewPayload;
        this.state.overview.data = payload;
        this.state.overview.error = null;
        this.state.overview.updatedAt = payload.generatedAt ?? this.now();
      }
    } catch (error) {
      if (token !== this.seq.overview) return;
      this.state.overview.error = { text: error instanceof Error ? error.message : "Could not refresh overview.", down: false };
    }
    this.state.overview.loading = false;
    this.transport.onChange();
  }

  async setBoardFilter(filter: BoardFilter): Promise<void> {
    this.state.board.filter = filter;
    this.state.board.selectedWorkId = null;
    this.transport.onChange();
    await this.loadBoard();
  }

  async setBoardId(boardId: string | null): Promise<void> {
    if (boardId === this.state.board.boardId && this.state.board.data) return;
    this.state.board.boardId = boardId;
    this.state.board.selectedWorkId = null;
    this.transport.onChange();
    await this.loadBoard();
  }

  selectBoardWork(workId: string | null): void {
    this.state.board.selectedWorkId = this.state.board.selectedWorkId === workId ? null : workId;
    this.transport.onChange();
  }

  async loadBoard(): Promise<void> {
    if (!this.transport.canTools()) return;
    const token = ++this.seq.board;
    this.state.board.loading = true;
    this.transport.onChange();
    const { filter, boardId } = this.state.board;
    try {
      const result = await this.transport.callTool({
        name: "scout_board_snapshot",
        arguments: {
          filter,
          perColumn: 12,
          ...(boardId ? { boardId } : {}),
        },
      });
      if (token !== this.seq.board) return;
      if (result.isError) {
        this.state.board.error = extractError(result, "Could not read Scout Board.");
      } else {
        const sc = (result.structuredContent ?? {}) as BoardSnapshotPayload;
        this.state.board.data = sc;
        this.state.board.error = null;
        this.state.board.updatedAt = this.now();
        if (sc.board?.id) this.state.board.boardId = sc.board.id;
        // Keep Overview's board badge counts fresh when we read the default board.
        if (sc.filterCounts && this.state.overview.data) {
          this.state.overview.data = {
            ...this.state.overview.data,
            boardSummary: {
              boardId: sc.board?.id ?? this.state.overview.data.boardSummary?.boardId ?? null,
              boardName: sc.board?.name ?? this.state.overview.data.boardSummary?.boardName ?? null,
              boardCount: Array.isArray(sc.boards) ? sc.boards.length : (this.state.overview.data.boardSummary?.boardCount ?? 1),
              ready: Number(sc.filterCounts.ready) || 0,
              blocked: Number(sc.filterCounts.blocked) || 0,
              claimed: Number(sc.filterCounts.claimed) || 0,
            },
          };
        }
      }
    } catch (error) {
      if (token !== this.seq.board) return;
      this.state.board.error = { text: error instanceof Error ? error.message : "Could not read Scout Board.", down: false };
    }
    this.state.board.loading = false;
    this.transport.onChange();
  }

  async setRadarMode(mode: RadarMode): Promise<void> {
    this.state.radar.mode = mode;
    this.state.radar.selectedRef = null;
    this.clearPeek(false);
    this.transport.onChange();
    await this.loadRadar();
  }

  async loadRadar(): Promise<void> {
    if (!this.transport.canTools()) return;
    const token = ++this.seq.radar;
    this.state.radar.loading = true;
    this.transport.onChange();
    try {
      const result = await this.transport.callTool({
        name: "scout_radar_snapshot",
        arguments: { mode: this.state.radar.mode, limit: 25 },
      });
      if (token !== this.seq.radar) return;
      if (result.isError) {
        this.state.radar.error = extractError(result, "Could not read Radar.");
      } else {
        const sc = (result.structuredContent ?? {}) as RadarSnapshotPayload;
        this.state.radar.data = sc;
        this.state.radar.error = null;
        this.state.radar.updatedAt = sc.generatedAt ?? this.now();
      }
    } catch (error) {
      if (token !== this.seq.radar) return;
      this.state.radar.error = { text: error instanceof Error ? error.message : "Could not read Radar.", down: false };
    }
    this.state.radar.loading = false;
    this.transport.onChange();
  }

  async peekSession(ref: string, host?: string | null): Promise<void> {
    if (!ref.trim()) return;
    if (this.state.radar.selectedRef === ref && this.state.radar.peek.data && !this.state.radar.peek.loading) {
      this.clearPeek(true);
      return;
    }
    this.state.radar.selectedRef = ref;
    this.state.radar.peek.ref = ref;
    this.state.radar.peek.host = host ?? null;
    if (!this.transport.canTools()) {
      this.transport.onChange();
      return;
    }
    const token = ++this.seq.peek;
    this.state.radar.peek.loading = true;
    this.state.radar.peek.error = null;
    this.transport.onChange();
    try {
      const result = await this.transport.callTool({
        name: "scout_session_peek",
        arguments: { ref, ...(host ? { on: host } : {}) },
      });
      if (token !== this.seq.peek) return;
      if (result.isError) {
        this.state.radar.peek.error = extractError(result, "Could not peek session.");
      } else {
        this.state.radar.peek.data = (result.structuredContent ?? {}) as SessionPeekPayload;
        this.state.radar.peek.error = null;
        this.state.radar.peek.updatedAt = this.now();
      }
    } catch (error) {
      if (token !== this.seq.peek) return;
      this.state.radar.peek.error = { text: error instanceof Error ? error.message : "Could not peek session.", down: false };
    }
    this.state.radar.peek.loading = false;
    this.transport.onChange();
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

  async loadDecisions(): Promise<void> {
    if (!this.transport.canTools()) return;
    const token = ++this.seq.decisions;
    this.state.decisions.loading = true;
    this.transport.onChange();
    try {
      const result = await this.transport.callTool({
        name: "scout_decisions_snapshot",
        arguments: { all: true },
      });
      if (token !== this.seq.decisions) return;
      if (result.isError) {
        this.state.decisions.error = extractError(result, "Could not read decisions.");
      } else {
        const sc = (result.structuredContent ?? {}) as DecisionsSnapshotPayload;
        this.state.decisions.data = sc;
        this.state.decisions.error = null;
        this.state.decisions.updatedAt = this.now();
      }
    } catch (error) {
      if (token !== this.seq.decisions) return;
      this.state.decisions.error = { text: error instanceof Error ? error.message : "Could not read decisions.", down: false };
    }
    this.state.decisions.loading = false;
    this.transport.onChange();
  }

  async setRoomsView(view: RoomsView): Promise<void> {
    this.state.rooms.view = view;
    this.transport.onChange();
    await this.loadRooms();
  }

  async loadRooms(): Promise<void> {
    if (!this.transport.canTools()) return;
    const token = ++this.seq.rooms;
    this.state.rooms.loading = true;
    this.transport.onChange();
    try {
      const result = await this.transport.callTool({
        name: "scout_rooms_snapshot",
        arguments: { view: this.state.rooms.view, limit: 25 },
      });
      if (token !== this.seq.rooms) return;
      if (result.isError) {
        this.state.rooms.error = extractError(result, "Could not read messages.");
      } else {
        const sc = (result.structuredContent ?? {}) as RoomsSnapshotPayload;
        this.state.rooms.data = sc;
        this.state.rooms.error = null;
        this.state.rooms.updatedAt = this.now();
      }
    } catch (error) {
      if (token !== this.seq.rooms) return;
      this.state.rooms.error = { text: error instanceof Error ? error.message : "Could not read messages.", down: false };
    }
    this.state.rooms.loading = false;
    this.transport.onChange();
  }

  /** Badge counts rendered on top-level tabs without waiting for every tab to open. */
  tabBadges(): Partial<Record<ControlPlaneTab, { count: number; attention?: boolean }>> {
    const badges: Partial<Record<ControlPlaneTab, { count: number; attention?: boolean }>> = {};
    const ov = this.state.overview.data;
    const boardCounts = this.state.board.data?.filterCounts ?? ov?.boardSummary;
    if (boardCounts) {
      const blocked = Number(boardCounts.blocked) || 0;
      const ready = Number(boardCounts.ready) || 0;
      if (blocked > 0) badges.board = { count: blocked, attention: true };
      else if (ready > 0) badges.board = { count: ready };
    }
    const needsYou = ov?.attention?.needsYou ?? null;
    const working = ov?.attention?.working ?? null;
    if (typeof needsYou === "number" && needsYou > 0) {
      badges.radar = { count: needsYou, attention: true };
    } else if (typeof working === "number" && working > 0) {
      badges.radar = { count: working };
    }
    const openDecisions = this.state.decisions.data
      ? (this.state.decisions.data.decisions ?? (this.state.decisions.data.decision ? [this.state.decisions.data.decision] : []))
          .filter((d) => d.state === "open" || d.state === "needs_material").length
      : ov?.attention?.decisions ?? 0;
    if (typeof openDecisions === "number" && openDecisions > 0) {
      badges.decisions = { count: openDecisions, attention: true };
    }
    return badges;
  }
}
