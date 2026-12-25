import { basename } from "node:path";
import {
  hasLiveActivityPushTokens,
  sameLiveActivityContent,
  sendLiveActivityPush,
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

export type LiveActivitySummaryInput = {
  /** Fleet asks; only those still working count. */
  runs: readonly Pick<WebFleetAsk, "status" | "agentId" | "task" | "harness" | "startedAt" | "updatedAt">[];
  /** Open inbox items; only asks count. */
  inbox: readonly MobileInboxItem[];
  hostName: string;
  /** Project name for an agent, as the phone shows it. */
  projectForAgent?: (agentId: string) => string | null | undefined;
  readAt: number;
};

/**
 * The same read the phone derives for its Live Activity: working runs and
 * open asks, with the top ask (decisions first, then newest) or else the
 * newest run as the headline. Null when there is nothing to show.
 */
export function computeLiveActivityState(input: LiveActivitySummaryInput): ScoutWorkActivityState | null {
  const runs = input.runs
    .filter((run) => run.status === "working")
    .sort((left, right) => (right.startedAt ?? right.updatedAt) - (left.startedAt ?? left.updatedAt));
  const asks = input.inbox
    .filter((item) => ASK_KINDS.has(item.kind))
    .sort((left, right) => {
      const decision = Number(isDecision(right)) - Number(isDecision(left));
      return decision !== 0 ? decision : right.createdAt - left.createdAt;
    });
  if (runs.length === 0 && asks.length === 0) return null;

  const since = runs.length > 0
    ? Math.min(...runs.map((run) => run.startedAt ?? run.updatedAt))
    : null;
  const detail = (parts: Array<string | null | undefined>) =>
    parts.map((part) => part?.trim() ?? "").filter(Boolean).join(" · ");

  const ask = asks[0];
  if (ask) {
    return {
      working: runs.length,
      asking: asks.length,
      headline: ask.title.trim() ? ask.title : ask.description,
      detail: detail([ask.sessionName, input.hostName]),
      harness: ask.adapterType.trim() ? ask.adapterType : null,
      since,
      readAt: input.readAt,
    };
  }
  const run = runs[0]!;
  return {
    working: runs.length,
    asking: 0,
    headline: run.task,
    detail: detail([input.projectForAgent?.(run.agentId), input.hostName]),
    harness: run.harness,
    since,
    readAt: input.readAt,
  };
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
  /** Reads the current summary; null when nothing is working or asking. */
  read: () => Promise<ScoutWorkActivityState | null>;
  send?: (state: ScoutWorkActivityState | null, priority: 5 | 10) => Promise<MobilePushBroadcastResult>;
  /** Registered Live Activity tokens; with none, nothing is read or sent. */
  targetCount?: () => number;
  /** Coalesces bursts of events into one read at most this often. */
  debounceMs?: number;
  /** Catches changes no event announced (a run finishing, an ask answered elsewhere). */
  /**
   * Listens for changes that may move the summary and calls `poke` on each;
   * returns the unsubscribe. Held only while a device has a token, so a host
   * nobody watches from a Live Activity keeps no subscription.
   */
  subscribe?: (poke: () => void) => () => void;
  pollMs?: number;
  onResult?: (result: MobilePushBroadcastResult, state: ScoutWorkActivityState | null) => void;
  onError?: (error: unknown) => void;
};

export type LiveActivityWatcher = {
  /** Something may have changed; read soon. */
  poke: () => void;
  /** Read and push now if the summary changed. Resolves when done. */
  flush: () => Promise<void>;
  stop: () => void;
};

/**
 * Pushes the host's Live Activity summary to the paired phones whenever what
 * it shows changes. A rise in asks goes at high priority so the phone shows
 * it at once; everything else goes at the routine priority APNs budgets for.
 */
export function createLiveActivityWatcher(options: LiveActivityWatcherOptions): LiveActivityWatcher {
  const send = options.send ?? ((state, priority) => sendLiveActivityPush(state, { priority }));
  const targetCount = options.targetCount ?? (() => Number(hasLiveActivityPushTokens()));
  const debounceMs = options.debounceMs ?? 1_500;
  const pollMs = options.pollMs ?? 60_000;

  // `undefined` = nothing sent yet, so the first read always goes out.
  let lastSent: ScoutWorkActivityState | null | undefined;
  let lastTokenCount = 0;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let registration = 0;
  let sentRegistration = 0;
  const unsubscribe = onLiveActivityTokenRegistered(() => {
    registration++;
    void flush();
  });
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
    const tokenCount = listTokenCount();
    holdSubscription(tokenCount > 0);
    if (tokenCount === 0) {
      lastSent = undefined;
      lastTokenCount = 0;
      return;
    }
    // A newly registered activity has not seen the summary yet.
    const generation = registration;
    const newTarget = generation !== sentRegistration || tokenCount > lastTokenCount;
    const state = await options.read();
    if (stopped) return;
    if (!newTarget && lastSent !== undefined && sameLiveActivityContent(lastSent, state)) return;
    const urgent = state !== null && state.asking > (lastSent?.asking ?? 0);
    const result = await send(state, urgent ? 10 : 5);
    if (!result.rateLimited) {
      lastSent = state;
      lastTokenCount = tokenCount;
      sentRegistration = generation;
    }
    options.onResult?.(result, state);
  }

  function listTokenCount(): number {
    try {
      return targetCount();
    } catch {
      return 0;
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
