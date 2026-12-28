import { basename } from "node:path";
import {
  hasLiveActivityPushTokens,
  liveActivityPushTargets,
  sameLiveActivityContent,
  sendLiveActivityPush,
  type LiveActivityPushToken,
  type LiveActivityTrackedItem,
  type MobilePushBroadcastResult,
  type ScoutWorkActivityState,
} from "@openscout/runtime/mobile-push";

import type { WebFleetAsk } from "../../../../shared/api/web.ts";
import type { MobileInboxItem } from "./router.ts";

/** Inbox kinds the phone counts as an open ask on its Live Activity. */
const ASK_KINDS = new Set<MobileInboxItem["kind"]>(["permission", "approval", "question", "ask"]);

function isDecision(item: Pick<MobileInboxItem, "kind">): boolean {
  return item.kind === "permission" || item.kind === "approval";
}

export type LiveActivityRun =
  & Pick<WebFleetAsk, "status" | "agentId" | "task" | "harness" | "startedAt" | "updatedAt">
  & Partial<Pick<WebFleetAsk, "flightId" | "conversationId">>
  & { sessionId?: string | null };

/** A tracked harness session no run or ask accounts for, as the runtime reads it. */
export type LiveActivitySession = {
  sessionId: string;
  harness: string | null;
  title: string | null;
  project: string | null;
  /** "unknown" is a read that failed: it says nothing about the session. */
  state: "working" | "waiting" | "idle" | "unknown";
  /** What a waiting session is waiting for. */
  waitingFor: string | null;
  lastActivityAt: number | null;
};

export type LiveActivitySummaryInput = {
  /** Fleet asks; only those still working count, plus queued ones the phone tracks. */
  runs: readonly LiveActivityRun[];
  /** Open inbox items; only asks count. */
  inbox: readonly MobileInboxItem[];
  /** Tracked harness sessions Scout holds no run for. */
  sessions?: readonly LiveActivitySession[];
  /** What the phone tracks. Null or omitted is the whole host. */
  tracked?: readonly LiveActivityTrackedItem[] | null;
  hostName: string;
  /** Project name for an agent, as the phone shows it. */
  projectForAgent?: (agentId: string) => string | null | undefined;
  readAt: number;
};

function trackedThreadIds(item: LiveActivityTrackedItem): string[] {
  return [item.conversationId, item.sessionId].filter((id): id is string => Boolean(id));
}

function tracksRun(item: LiveActivityTrackedItem, run: LiveActivityRun): boolean {
  if (item.flightId && item.flightId === run.flightId) return true;
  return trackedThreadIds(item).some((id) => id === run.conversationId || id === run.sessionId);
}

/** A declared ask carries its conversation as `sessionId`, so either id may match. */
export function tracksAsk(
  item: LiveActivityTrackedItem,
  ask: Pick<MobileInboxItem, "sessionId" | "conversationId">,
): boolean {
  return trackedThreadIds(item).some((id) => id === ask.conversationId || id === ask.sessionId);
}

function selectLiveWork(input: LiveActivitySummaryInput) {
  const tracked = input.tracked ?? null;
  const asks = input.inbox.filter((item) =>
    ASK_KINDS.has(item.kind) && (!tracked || tracked.some((entry) => tracksAsk(entry, item))));
  if (!tracked) return { runs: input.runs.filter((run) => run.status === "working"), asks, sessions: [] };
  return {
    // The operator just sent a queued run from the phone: it is already work.
    runs: input.runs.filter((run) =>
      (run.status === "working" || run.status === "queued") && tracked.some((entry) => tracksRun(entry, run))),
    asks,
    sessions: (input.sessions ?? []).filter((session) => tracked.some((entry) => entry.sessionId === session.sessionId)),
  };
}

/** For each tracked item, whether something is running or asking for it now. */
export function trackedItemActivity(input: LiveActivitySummaryInput): boolean[] {
  const { runs, asks, sessions } = selectLiveWork(input);
  return (input.tracked ?? []).map((item) =>
    runs.some((run) => tracksRun(item, run))
    || asks.some((ask) => tracksAsk(item, ask))
    // An unread session keeps its item: the phone drops items that settled.
    || sessions.some((session) => session.sessionId === item.sessionId && session.state !== "idle"));
}

/** Tracked harness sessions that no run or ask on this host accounts for. */
export function unaccountedSessions(
  tracked: readonly LiveActivityTrackedItem[],
  runs: readonly LiveActivityRun[],
  inbox: readonly MobileInboxItem[],
): Array<{ sessionId: string; harness: string | null }> {
  const found = new Map<string, string | null>();
  for (const item of tracked) {
    if (!item.sessionId || found.has(item.sessionId)) continue;
    const { runs: ownRuns, asks } = selectLiveWork({ runs, inbox, tracked: [item], hostName: "", readAt: 0 });
    if (!ownRuns.length && !asks.length) found.set(item.sessionId, item.harness ?? null);
  }
  return [...found].map(([sessionId, harness]) => ({ sessionId, harness }));
}

export type LiveActivityView = {
  /** Null when nothing is working or asking. */
  state: ScoutWorkActivityState | null;
  /** What to show once this work is done; null when there is no work. */
  settled: ScoutWorkActivityState | null;
  /** A tracked session could not be read, so a null state is not "done". */
  unknown: boolean;
};

/**
 * What the phone's Live Activity shows for one phone: the runs and asks it
 * tracks, or all of this host's for an app that sent no list. The top ask is
 * the headline (decisions first, then newest), or else the newest run.
 */
export function computeLiveActivityView(input: LiveActivitySummaryInput): LiveActivityView {
  const selected = selectLiveWork(input);
  const working = [
    ...selected.runs.map((run) => ({
      task: run.task,
      project: input.projectForAgent?.(run.agentId),
      harness: run.harness,
      since: run.startedAt ?? run.updatedAt,
      at: run.startedAt ?? run.updatedAt,
    })),
    ...selected.sessions.filter((session) => session.state === "working").map((session) => ({
      task: session.title ?? "Session",
      project: session.project,
      harness: session.harness,
      // The runtime knows when the session last moved, not when the turn began.
      since: null,
      at: session.lastActivityAt ?? 0,
    })),
  ].sort((left, right) => right.at - left.at);
  const asks = [
    ...selected.asks.map((item) => ({
      decision: isDecision(item),
      at: item.createdAt,
      headline: item.title.trim() ? item.title : item.description,
      source: item.sessionName,
      harness: item.adapterType.trim() ? item.adapterType : null,
    })),
    ...selected.sessions.filter((session) => session.state === "waiting").map((session) => ({
      decision: true,
      at: session.lastActivityAt ?? 0,
      headline: session.waitingFor ?? "Waiting for approval",
      source: session.title ?? session.project ?? "",
      harness: session.harness,
    })),
  ].sort((left, right) => Number(right.decision) - Number(left.decision) || right.at - left.at);
  const unknown = selected.sessions.some((session) => session.state === "unknown");
  if (working.length === 0 && asks.length === 0) return { state: null, settled: null, unknown };

  const detail = (parts: Array<string | null | undefined>) =>
    parts.map((part) => part?.trim() ?? "").filter(Boolean).join(" · ");
  const starts = working.flatMap((run) => run.since ?? []);
  const run = working[0];
  const ask = asks[0];
  const runLine = run && { headline: run.task, detail: detail([run.project, input.hostName]), harness: run.harness };
  const askLine = ask && { headline: ask.headline, detail: detail([ask.source, input.hostName]), harness: ask.harness };
  return {
    state: {
      working: working.length,
      asking: asks.length,
      ...(askLine ?? runLine)!,
      since: starts.length > 0 ? Math.min(...starts) : null,
      readAt: input.readAt,
    },
    // An answered ask is not what finished; the run is, when there is one.
    settled: { working: 0, asking: 0, ...(runLine ?? askLine)!, since: null, readAt: input.readAt },
    unknown,
  };
}

/** The state alone; null when there is nothing to show. */
export function computeLiveActivityState(input: LiveActivitySummaryInput): ScoutWorkActivityState | null {
  return computeLiveActivityView(input).state;
}

export function projectNameFromWorkspaceRoot(root: string | null | undefined): string | null {
  const trimmed = root?.trim();
  return trimmed ? basename(trimmed) || trimmed : null;
}

const registrationListeners = new Set<() => void>();

/** A phone registered a Live Activity token: send it the summary now. */
export function liveActivityTokenRegistered(): void {
  for (const listener of registrationListeners) listener();
}

export function onLiveActivityTokenRegistered(listener: () => void): () => void {
  registrationListeners.add(listener);
  return () => registrationListeners.delete(listener);
}

export type LiveActivityWatcherOptions = {
  /**
   * Reads the host once for every token in `targets`, then answers for each
   * phone from what it tracks.
   */
  read: (
    targets: readonly LiveActivityPushToken[],
  ) => Promise<(tracked: LiveActivityPushToken["tracked"]) => LiveActivityView>;
  send?: (
    state: ScoutWorkActivityState | null,
    options: { priority: 5 | 10; token: LiveActivityPushToken },
  ) => Promise<MobilePushBroadcastResult>;
  /** One registered Live Activity token per phone; with none, nothing is read or sent. */
  targets?: () => LiveActivityPushToken[];
  /** Coalesces bursts of events into one read at most this often. */
  debounceMs?: number;
  /**
   * Listens for changes that may move the summary and calls `poke` on each;
   * returns the unsubscribe. Held only while a device has a token, so a host
   * nobody watches from a Live Activity keeps no subscription.
   */
  subscribe?: (poke: () => void) => () => void;
  /** Catches changes no event announced (a run finishing, an ask answered elsewhere). */
  pollMs?: number;
  onResult?: (result: MobilePushBroadcastResult, state: ScoutWorkActivityState | null) => void;
  onError?: (error: unknown) => void;
  now?: () => number;
};

export type LiveActivityWatcher = {
  /** Something may have changed; read soon. */
  poke: () => void;
  /** Read and push now if the summary changed. Resolves when done. */
  flush: () => Promise<void>;
  stop: () => void;
};

/**
 * How long a phone's new registration waits for its work to show up. A prompt
 * sent into a terminal session takes a moment to read as working, and ending
 * the activity in between would drop it for good.
 */
const REGISTRATION_GRACE_MS = 2 * 60_000;

type SentLiveActivity = {
  pushToken: string;
  registeredAt: number;
  state: ScoutWorkActivityState | null;
  settled: ScoutWorkActivityState | null;
};

/**
 * Pushes each phone its Live Activity summary whenever what it shows changes.
 * A rise in asks goes at high priority so the phone shows it at once;
 * everything else goes at the routine priority APNs budgets for. When a
 * phone's tracked work is done, its last push says so and ends the activity.
 */
export function createLiveActivityWatcher(options: LiveActivityWatcherOptions): LiveActivityWatcher {
  const send = options.send ?? ((state, { priority, token }) => sendLiveActivityPush(state, { priority, tokens: [token] }));
  const targets = options.targets ?? (() => (hasLiveActivityPushTokens() ? liveActivityPushTargets() : []));
  const debounceMs = options.debounceMs ?? 1_500;
  const pollMs = options.pollMs ?? 60_000;
  const now = options.now ?? Date.now;

  // By token id. A phone that is not here has been sent nothing yet, so its
  // first read always goes out.
  const lastSent = new Map<string, SentLiveActivity>();
  let debounce: ReturnType<typeof setTimeout> | null = null;
  const unsubscribe = onLiveActivityTokenRegistered(() => void flush());
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;
  let detach: (() => void) | null = null;

  function holdSubscription(wanted: boolean): void {
    if (!options.subscribe) return;
    if (wanted && !detach && !stopped) {
      detach = options.subscribe(poke);
    } else if (!wanted && detach) {
      detach();
      detach = null;
    }
  }

  async function runOnce(): Promise<void> {
    const tokens = listTargets();
    holdSubscription(tokens.length > 0);
    const ids = new Set(tokens.map((token) => token.id));
    for (const id of lastSent.keys()) if (!ids.has(id)) lastSent.delete(id);
    if (tokens.length === 0) return;
    const viewFor = await options.read(tokens);
    for (const token of tokens) {
      if (stopped) return;
      const view = viewFor(token.tracked);
      // A failed read is not finished work: never end an activity on it.
      if (!view.state && view.unknown) continue;
      const previous = lastSent.get(token.id);
      const sent = previous?.pushToken === token.pushToken ? previous : undefined;
      const current = sent?.registeredAt === token.updatedAt;
      if (!view.state && token.tracked && !current && now() - token.updatedAt < REGISTRATION_GRACE_MS) continue;
      const settled = view.settled ?? sent?.settled ?? null;
      // An app that predates tracking can't draw the settled state.
      const next = view.state ?? (token.tracked ? settled : null);
      // A phone that registers again may be showing something else by now.
      if (sent && current && sameLiveActivityContent(sent.state, next)) continue;
      const urgent = next !== null && next.asking > (sent?.state?.asking ?? 0);
      const result = await send(next, { priority: urgent ? 10 : 5, token });
      options.onResult?.(result, next);
      if (result.rateLimited) return;
      lastSent.set(token.id, { pushToken: token.pushToken, registeredAt: token.updatedAt, state: next, settled });
    }
  }

  function listTargets(): LiveActivityPushToken[] {
    try {
      return targets();
    } catch {
      return [];
    }
  }

  function flush(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await runOnce();
        } catch (error) {
          options.onError?.(error);
        }
      } while (again && !stopped);
    })().finally(() => {
      running = null;
    });
    return running;
  }

  // A pending read absorbs later pokes, so a session streaming events still
  // gets read every `debounceMs` instead of never.
  function poke(): void {
    if (stopped || debounce) return;
    debounce = setTimeout(() => {
      debounce = null;
      void flush();
    }, debounceMs);
  }

  const poll = setInterval(() => void flush(), pollMs);
  (poll as { unref?: () => void }).unref?.();

  return {
    poke,
    flush,
    stop() {
      stopped = true;
      unsubscribe();
      holdSubscription(false);
      clearInterval(poll);
      if (debounce) clearTimeout(debounce);
    },
  };
}
