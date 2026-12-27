/**
 * Boards: the read a Kanban client draws from.
 *
 * A board is one work lifecycle. Its columns are the lifecycle's stations, in
 * order, and its cards are the work items placed on it, with the content a
 * card shows. The runtime produces the whole read from its own records, so a
 * client needs nothing but `GET /v1/boards` and `GET /v1/boards/:id`.
 *
 * Moves, reviews and claims stay at `/v1/work/*`. A card's `next` lists the
 * columns a move can name.
 */
import type {
  CollaborationAcceptanceState,
  CollaborationPriority,
  WorkItemState,
} from "./collaboration.js";
import type { FlightState } from "./invocations.js";
import type { BoardCardSwarmView } from "./board-swarm.js";
import type { WorkStationId } from "./work-lifecycle.js";

/** The `:id` that names the runtime's default lifecycle. */
export const DEFAULT_BOARD_ID = "default" as const;

/**
 * Active session / execution lifecycle horizon (24 hours).
 * A flight or session with no activity for longer than this has aged into
 * history and traces: it is no longer an active participant on boards or in
 * active planning, and cannot hold a card in the `blocked` state.
 */
export const ACTIVE_SESSION_LIFECYCLE_MS = 24 * 60 * 60 * 1000;

/** One board in `GET /v1/boards`. */
export interface BoardSummary {
  /** The lifecycle id. */
  id: string;
  name: string;
  version: number;
  /** The lifecycle the runtime uses for an item that names none. */
  isDefault: boolean;
}

export interface BoardListResponse {
  boards: BoardSummary[];
}

export interface BoardHeader {
  id: string;
  name: string;
  version: number;
  /** The lifecycle document's hash; it changes when the columns or moves change. */
  hash: string;
  description: string | null;
}

/** A lifecycle station. Columns come in the lifecycle's order. */
export interface BoardColumn {
  id: WorkStationId;
  name: string;
  /** The work item state an item takes in this column. */
  state: WorkItemState;
  purpose: string | null;
}

export interface BoardTransition {
  /** A column id, or "*" for any column. */
  from: WorkStationId | "*";
  to: WorkStationId;
  name: string | null;
}

/** Where the item lives in an external work system, from its `externalContext.source`. */
export interface BoardCardSource {
  adapterId: string;
  instanceId: string;
  workItemId: string;
  url: string | null;
}

/** The item's newest flight that has not ended. */
export interface BoardCardFlight {
  id: string;
  state: FlightState;
  /** From the flight's latest session. */
  harness: string | null;
  sessionId: string | null;
  startedAt: number | null;
}

export const BOARD_FILTERS = ["blocked", "ready", "claimed"] as const;
export type BoardFilter = typeof BOARD_FILTERS[number];

export interface BoardCard {
  /** A waiting item can also have a live lease. */
  filters?: BoardFilter[];
  waitingOn?: string;
  workId: string;
  /** The column the item sits in. */
  column: WorkStationId;
  /** The placement revision; a review names the revision it judged. */
  revision: number;
  /** Set while the column's judges have not settled the last move. */
  reviewPending: boolean;
  /** Columns a move from here can name. */
  next: WorkStationId[];
  title: string;
  summary: string | null;
  state: WorkItemState;
  acceptanceState: CollaborationAcceptanceState;
  priority: CollaborationPriority | null;
  ownerId: string | null;
  ownerName: string | null;
  /** The owner's harness, such as `claude` or `codex`. Null for a person or an unknown agent. */
  ownerHarness: string | null;
  nextMoveOwnerId: string | null;
  nextMoveOwnerName: string | null;
  conversationId: string | null;
  parentId: string | null;
  parentTitle: string | null;
  createdAt: number;
  updatedAt: number;
  /**
   * The newest of: the item's latest event, its latest flight (end or start),
   * and the record's own update. `lastMeaningfulSummary` is that one's text.
   */
  lastMeaningfulAt: number;
  lastMeaningfulSummary: string | null;
  source: BoardCardSource | null;
  activeFlight: BoardCardFlight | null;
  /** Null when no one holds the item. */
  claim: BoardCardClaim | null;
  /** Native swarm DAG, feedback-loop, progressive context, and epoch checkpoint metadata when present. */
  swarm?: BoardCardSwarmView | null;
}

/**
 * Who holds the item's lease. `expired` means the lease has run out and the
 * next claim will take it. Release, and a fresh claim, are at `/v1/work/claim`.
 */
export interface BoardCardClaim {
  claimantId: string;
  claimantName: string | null;
  /** The claimant's harness. Null for a person or an unknown agent. */
  claimantHarness: string | null;
  /** Echo this on renew and release. */
  leaseGeneration: number;
  leaseExpiresAt: number;
  status: "active" | "expired";
}

/** Whole-board counts and a continuation for each column with more cards. */
export interface BoardPage {
  totalCount: number;
  columnCounts: Record<string, number>;
  nextByColumn: Record<string, string>;
}

/** `GET /v1/boards/:id`. */
export interface BoardRead {
  filter?: BoardFilter;
  /** All matches before filtering or paging, including overlapping claims. */
  filterCounts?: Record<BoardFilter, number>;
  board: BoardHeader;
  columns: BoardColumn[];
  transitions: BoardTransition[];
  /** In the runtime's board order: most recently updated first. */
  cards: BoardCard[];
  page?: BoardPage;
}

export interface BoardReadQuery {
  filter?: BoardFilter;
  /** Show items closed at or after this time (ms). Defaults to the last seven days. */
  closedSince?: number;
  /** At most this many cards. Defaults to 100, at most 500, as on `/v1/work/board`. */
  limit?: number;
  /** Opt into independently paged columns, each ordered by update time and work ID. */
  perColumn?: number;
  column?: string;
  cursor?: string;
}
