/**
 * Event-driven live sync controller for Scout MCP Apps (`artifacts.html`,
 * `view.html`, `decision.html`).
 *
 * Parks one zero-token `scout_events_wait({ afterSeq, timeoutMs })` call
 * against the MCP server's shared broker SSE stream so cards wake in <60ms
 * on real lifecycle changes with zero idle polling. Falls back gracefully to
 * a visibility-aware timer when SSE is unavailable.
 */
import type { Card } from "./card.ts";

export type LiveSyncSlice = "overview" | "board" | "radar" | "decisions" | "rooms";

export interface LiveSyncController {
  start(): void;
  pause(): void;
}

export function createLiveSync(
  card: Card,
  options: {
    shouldPause?: () => boolean;
    fallbackDelayMs: () => number;
    onDirty: (dirty: LiveSyncSlice[]) => Promise<void> | void;
    onFallbackTick: () => Promise<void> | void;
  },
): LiveSyncController {
  let active = false;
  let running = false;
  let afterSeq: number | undefined;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  function clearFallback(): void {
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
  }

  function scheduleFallback(): void {
    clearFallback();
    if (!active || document.hidden || !card.can("tools") || options.shouldPause?.()) return;
    fallbackTimer = setTimeout(async () => {
      fallbackTimer = null;
      if (!active || document.hidden || !card.can("tools") || options.shouldPause?.()) return;
      await options.onFallbackTick();
      void loop();
    }, options.fallbackDelayMs());
  }

  async function loop(): Promise<void> {
    if (running || !active || document.hidden || !card.can("tools") || options.shouldPause?.()) return;
    running = true;
    clearFallback();
    try {
      while (active && !document.hidden && card.can("tools") && !options.shouldPause?.()) {
        const res = await card.call({
          name: "scout_events_wait",
          arguments: { ...(afterSeq !== undefined ? { afterSeq } : {}), timeoutMs: 20_000 },
        });
        const sc = (res.structuredContent ?? {}) as { seq?: unknown; dirty?: unknown; live?: unknown; timedOut?: unknown };
        if (typeof sc.seq === "number" && Number.isFinite(sc.seq)) afterSeq = sc.seq;
        if (res.isError || sc.live === false) {
          scheduleFallback();
          return;
        }
        const dirty = Array.isArray(sc.dirty)
          ? sc.dirty.filter((s): s is LiveSyncSlice => typeof s === "string")
          : [];
        if (dirty.length > 0 && active && !document.hidden) {
          await options.onDirty(dirty);
        }
      }
    } catch {
      scheduleFallback();
    } finally {
      running = false;
    }
  }

  return {
    start() {
      active = true;
      void loop();
    },
    pause() {
      active = false;
      clearFallback();
    },
  };
}
