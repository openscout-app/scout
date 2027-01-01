import type { ClassifiedPrompt } from "@openscout/agent-sessions";
import type { ObservedSessionSource } from "@openscout/protocol";

/**
 * Launch attribution for a tailed transcript. The runtime/harness name shown
 * to users is carried by `source` ("claude", "codex", "quad", ...).
 */
export type TailAttribution = "scout-managed" | "hudson-managed" | "unattributed";

/** @deprecated Use TailAttribution for the `harness` field. */
export type TailHarness = TailAttribution;

export type TailDiscoveryScope = "hot" | "shallow" | "deep" | "all";

export type TailDiscoveryOptions = {
  /** Background readers that publish a new baseline must join a pending scan. */
  joinRefresh?: boolean;
  force?: boolean;
  scope?: TailDiscoveryScope;
  limit?: number;
};

export type TailEventKind =
  | "user"
  | "assistant"
  | "tool"
  | "tool-result"
  | "system"
  | "other";

export type TailEvent = {
  id: string;
  ts: number;
  /** Runtime harness/source name, e.g. "claude", "codex", "quad". */
  source: string;
  sessionId: string;
  pid: number;
  parentPid: number | null;
  project: string;
  cwd: string;
  /** Launch attribution; retained as `harness` for wire compatibility. */
  harness: TailHarness;
  kind: TailEventKind;
  summary: string;
  /** A user turn split by its harness's adapter into the operator's words and
   *  the harness's own markup. Present when the source's adapter classifies
   *  prompts; render from this rather than parsing `summary`. */
  prompt?: ClassifiedPrompt;
  /** Structured Codex automation heartbeat metadata when an assistant turn
   *  unwrapped a `<heartbeat>` envelope, preserving `DONT_NOTIFY` quietness. */
  heartbeat?: { automationId: string; quiet: boolean };
  /** The model the session runs, from what its transcript records (e.g.
   *  "claude-opus-5-5", "gpt-6.1-sol"). The latest one seen for the session
   *  when this line names none. Absent when the harness never records one. */
  model?: string;
  raw?: unknown;
};

export type DiscoveredProcess = {
  /** When supplied, only a proven native session can be associated with this process. */
  nativeSessionId?: string | null;
  /** When one host process (e.g. Antigravity's language_server) holds multiple live session locks. */
  nativeSessionIds?: readonly string[] | null;
  pid: number;
  ppid: number;
  command: string;
  etime: string;
  /**
   * `ps -o pcpu` at discovery time: percent of one core, so a busy
   * multi-threaded process can exceed 100. On macOS this is a decaying average
   * over roughly the last minute, not an instantaneous reading. Absent when ps
   * did not report it (for example an older scoutd).
   */
  cpuPct?: number;
  /** `ps -o rss` at discovery time: resident set size in KiB. Absent when not reported. */
  rssKb?: number;
  cwd: string | null;
  /** Launch attribution; retained as `harness` for wire compatibility. */
  harness: TailHarness;
  /**
   * Up to ten ancestors, nearest first. Empty in a `/v1/tail/discover` reply
   * that asked for `parentChain=0`; the full chain is still used server-side.
   */
  parentChain: { pid: number; command: string }[];
  /** Runtime harness/source name, e.g. "claude", "codex", "quad". */
  source: string;
};

/**
 * The tool call a waiting session asks about, as its own prompt shows it:
 * a heading ("Bash command", "Edit file") and the command, path or address.
 * Observed from the transcript; it is context, not an answer path.
 */
export type TailPendingToolCall = {
  toolUseId: string;
  tool: string;
  title: string;
  subject: string | null;
  detail: string | null;
  subjectKind: "command" | "path" | "url" | "query" | "arguments" | null;
  at: number | null;
  alsoPending: number;
};

export type DiscoveredTranscript = {
  /** Harness-native title (custom title > agent name > AI title; newest of each wins). */
  title?: string | null;
  /**
   * Claude only: the parts `title` is merged from, so a client can pass over a
   * generated custom title and use Claude's own. Each is the newest value of its
   * kind in the bounded head and tail read, trimmed; null when there is none.
   */
  customTitle?: string | null;
  agentName?: string | null;
  aiTitle?: string | null;
  /**
   * Set by the runtime's tail read, never by a source. `sessionName` is the
   * operator's name for the session, or the title of the work it is doing now
   * (`sessionNameSource` says which); when present it is also `title`, and the
   * harness's own title stays in `harnessTitle`.
   */
  sessionName?: string | null;
  sessionNameSource?: "operator" | "work" | null;
  harnessTitle?: string | null;
  /** Claude registry values, without inferred busy/idle semantics. */
  status?: "busy" | "idle" | "shell" | "waiting" | null;
  statusUpdatedAt?: number | null;
  waitingFor?: string | null;
  attention?: {
    kind: "ask";
    source: "herdr" | "registry";
    reason?: string | null;
    since?: number | null;
    /** The call the session waits on, read from its transcript (a tool_use with no tool_result). */
    pending?: TailPendingToolCall | null;
  } | null;
  /** Claude workflow run containing this child transcript. */
  workflowRunId?: string | null;

  source: string;
  transcriptPath: string;
  sessionId: string | null;
  /** The harness session which spawned this transcript, when it is a child worker. */
  parentSessionId?: string | null;
  /** Harness-owned child worker id (for example Claude's `agent-*.jsonl` id). */
  subagentId?: string | null;
  /** Observed harness-assigned child nickname, when available. */
  agentNickname?: string | null;
  cwd: string | null;
  project: string;
  /** Launch attribution; retained as `harness` for wire compatibility. */
  harness: TailHarness;
  /** Timestamp of the latest parseable event in the transcript, when available. */
  lastEventAt?: number | null;
  /** The latest model the session's transcript has named, once Scout has read one. */
  model?: string;
  /** True when an active OS process/presence lock currently holds this session open. */
  isOpen?: boolean;
  /** Concrete Antigravity/harness surface store owning the session on disk, when distinct. */
  surface?: "desktop" | "cli" | "ide" | null;
  /** True when the session's transcript file has not flushed yet (DB/lock-only early stage). */
  transcriptPending?: boolean;
  mtimeMs: number;
  size: number;
};

export type TailDiscoveryIssueKind = "transcript_path_collision";

export type TailDiscoveryIssue = {
  kind: TailDiscoveryIssueKind;
  sessionKey: string;
  message: string;
  transcriptPaths: string[];
};

export type DiscoverySnapshot = {
  /** Availability belongs to the cached pass, not the time of this read. */
  readStatus?: { initialized: boolean; scope: TailDiscoveryScope | null; sources: ObservedSessionSource[] };
  generatedAt: number;
  processes: DiscoveredProcess[];
  transcripts: DiscoveredTranscript[];
  issues?: TailDiscoveryIssue[];
  totals: {
    total: number;
    scoutManaged: number;
    hudsonManaged: number;
    unattributed: number;
    transcripts: number;
  };
};

export type TailContext = {
  process: DiscoveredProcess;
  transcript: DiscoveredTranscript;
  transcriptPath: string;
  lineOffset: number;
  /**
   * Per-transcript parser scratch space. Sources that need to correlate adjacent
   * records, such as tool calls and later tool results, can store lightweight
   * derived state here without changing the wire event shape.
   */
  state?: Record<string, unknown>;
  /**
   * Told by a source that an event uses what `state` kept from an earlier
   * line, by that line's `lineOffset`. A replay parses the event again once
   * that line is no longer part of what it reads.
   */
  usesLine?(lineOffset: number): void;
};

/** A native transcript line can carry text and several parallel tool calls. */
export type ParsedTailEvents = TailEvent | TailEvent[] | null;

export function parsedEventsToArray(events: ParsedTailEvents): TailEvent[] {
  if (!events) return [];
  return Array.isArray(events) ? events : [events];
}

export type AnyTranscriptSource = TranscriptSource<ParsedTailEvents>;

/**
 * The change fingerprint of one session that lives in a store shared by many
 * sessions (OpenCode's SQLite database) instead of a file of its own.
 */
export type TranscriptStoreState = {
  /** Records the session holds; not bytes. */
  size: number;
  /** The session's newest write. */
  mtimeMs: number;
  /** A file whose writes signal a change to the store, such as its SQLite WAL. */
  watchPath?: string | null;
};

export interface TranscriptSource<LineEvents extends ParsedTailEvents = TailEvent | null> {
  readonly name: string;
  /** Override the status of a completed scan. Throw for an unreadable source; an empty result is otherwise covered. */
  discoveryAvailability?: () => "available" | "unavailable" | "unknown";
  discoverProcesses(): Promise<DiscoveredProcess[]> | DiscoveredProcess[];
  discoverTranscripts(
    processes: DiscoveredProcess[],
    scope?: TailDiscoveryScope,
  ): Promise<DiscoveredTranscript[]> | DiscoveredTranscript[];
  parseLine(line: string, ctx: TailContext): LineEvents;
  /**
   * An event this source parsed from one line, as `parseLine` would give it
   * for the same line at `lineOffset`. A source that defines this promises
   * that a line yields at most one event, which depends only on the line, the
   * context, and earlier lines it reports through `ctx.usesLine`. A replay of
   * a growing transcript then parses only the lines it gained.
   */
  atLineOffset?(event: TailEvent, lineOffset: number, ctx: TailContext): TailEvent;
  parseFile?(text: string, ctx: TailContext): TailEvent | TailEvent[] | null;
  /** Locate one exact session outside the discovery activity window. */
  findTranscript?(sessionRef: string): DiscoveredTranscript | null;
  /**
   * For a transcript whose path is a store shared by many sessions. Return
   * undefined for an ordinary transcript file, and null when the store cannot
   * be read right now (locked or busy), which skips that read. The tail uses
   * this state in place of the file's size and mtime, and calls `parseFile`
   * with empty text: the source reads the session's own rows.
   */
  readStoreState?(transcript: DiscoveredTranscript): TranscriptStoreState | null | undefined
    | Promise<TranscriptStoreState | null | undefined>;
  /** Store-backed replay may need to wait for a dedicated database reader. */
  parseStore?(ctx: TailContext): Promise<ParsedTailEvents>;
}
