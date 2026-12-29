// Internal tail event surface for @openscout/runtime.
//
// The tail firehose runs as a single in-process watcher that polls harness
// transcripts (Claude, Codex, …) and fans the parsed events out to any
// registered subscriber. Hosts wire the transport layer; this module is pure
// logic owned by runtime.

export {
  getTailDiscovery,
  getCachedTailDiscovery,
  ingestLiveTailEvent,
  nudgeTailWatcher,
  refreshTailDiscovery,
  readRecentLiveEvents,
  readRecentTranscriptEvents,
  readTailEventsForSession,
  readTailSessionUsage,
  scanReadOnlyTailDiscovery,
  snapshotRecentEvents,
  subscribeTail,
} from "./service.js";

export * from "./lifecycle-policy.js";

export { filterTailEventsForDisplay, isPlainTailEvent, isTailNoiseEvent } from "./display.js";

export type {
  DiscoveredProcess,
  DiscoveredTranscript,
  DiscoverySnapshot,
  TailContext,
  TailDiscoveryIssue,
  TailDiscoveryOptions,
  TailDiscoveryScope,
  TailEvent,
  TailEventKind,
  TailAttribution,
  TailHarness,
  TranscriptSource,
} from "./types.js";

export type {
  TailSessionLastTurn,
  TailSessionTokenTotals,
  TailSessionUsage,
  TailSessionUsageReply,
} from "./session-usage.js";
