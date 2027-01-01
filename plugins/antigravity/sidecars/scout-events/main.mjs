#!/usr/bin/env node
/**
 * Antigravity Sidecar: Scout Events
 *
 * Streams live Scout broker events from `GET /v1/events/stream`, reconciles
 * missed recent events across reconnects via `GET /v1/events`, and wakes the
 * originating Antigravity conversation via `agentapi send-message`.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import {
  AgentApiDeliverer,
  DeliveredStateStore,
  SseParser,
  SubscriptionRegistry,
  flushPendingDeliveries,
  processControlEvent,
  resolveAgentApiCommand,
  serveAntigravityAppSocket,
} from "./bridge.mjs";

const BROKER_URL = (process.env.OPENSCOUT_BROKER_URL || "http://127.0.0.1:43110").replace(/\/+$/, "");
const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
  || join(homedir(), ".gemini", "antigravity", "sidecar_data", "scout", "scout-events", "data");
const DRY_RUN = process.env.SCOUT_EVENTS_DRY_RUN === "1";

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const RECONCILE_OVERLAP_MS = 5000;
const RECONCILE_LIMIT = 100;

function log(message) {
  process.stderr.write(`[scout-events] ${new Date().toISOString()} ${message}\n`);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Replays recent broker control events since `stateStore.lastEventTs` after a
 * reconnect so events emitted while disconnected are not dropped. On first boot
 * (`lastEventTs === 0`), advances the watermark to now without replaying history.
 */
async function reconcileMissedEvents(signal, deps) {
  const { stateStore } = deps;
  if (stateStore.lastEventTs === 0) {
    stateStore.advanceWatermark(Date.now());
    return;
  }
  const cutoffTs = Math.max(0, stateStore.lastEventTs - RECONCILE_OVERLAP_MS);
  try {
    const res = await fetch(`${BROKER_URL}/v1/events?limit=${RECONCILE_LIMIT}`, { signal });
    if (!res.ok) return;
    const raw = await res.json();
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.events) ? raw.events : []);
    const missed = list
      .filter((ev) => ev && typeof ev === "object" && typeof ev.ts === "number" && ev.ts >= cutoffTs)
      .sort((a, b) => a.ts - b.ts);
    for (const ev of missed) {
      if (signal.aborted) break;
      await processControlEvent(ev, deps);
    }
  } catch (error) {
    if (!signal.aborted) {
      log(`reconcile skipped (${error?.name || "error"})`);
    }
  }
}

async function streamLoop(signal, deps) {
  const streamUrl = `${BROKER_URL}/v1/events/stream`;
  let backoffMs = INITIAL_BACKOFF_MS;

  while (!signal.aborted) {
    try {
      log(`connecting to ${streamUrl}`);
      const response = await fetch(streamUrl, {
        headers: { accept: "text/event-stream" },
        signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }

      log("connected to Scout broker event stream");
      backoffMs = INITIAL_BACKOFF_MS;
      await flushPendingDeliveries(deps);
      await reconcileMissedEvents(signal, deps);

      const parser = new SseParser();
      const decoder = new TextDecoder();

      for await (const chunk of response.body) {
        if (signal.aborted) break;
        const text = typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });
        const frames = parser.feed(text);
        for (const frame of frames) {
          if (frame.event === "hello" || frame.event === "ping" || frame.event === "heartbeat") {
            continue;
          }
          let parsed;
          try {
            parsed = JSON.parse(frame.data);
          } catch {
            continue;
          }
          await processControlEvent(parsed, deps);
        }
      }
      if (!signal.aborted) {
        log("broker event stream ended; reconnecting");
      }
    } catch (error) {
      if (signal.aborted) break;
      log(`stream error (${error?.name || "error"}); retrying in ${backoffMs}ms`);
    }

    if (signal.aborted) break;
    const jitter = Math.floor(Math.random() * 400);
    await sleep(backoffMs + jitter, signal);
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
  }
}

async function main() {
  const controller = new AbortController();
  const shutdown = (sig) => {
    log(`received ${sig}; shutting down`);
    controller.abort();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  const stateStore = new DeliveredStateStore(join(DATA_DIR, "state.json"));
  const subscriptionRegistry = new SubscriptionRegistry(join(DATA_DIR, "subscriptions.json"));
  const agentapiCmd = resolveAgentApiCommand(process.env);
  const deliverer = new AgentApiDeliverer({
    bin: agentapiCmd.bin,
    prefixArgs: agentapiCmd.prefixArgs,
    dryRun: DRY_RUN,
    log,
  });

  let appSocket = null;
  try {
    appSocket = await serveAntigravityAppSocket({
      deliverer,
      env: process.env,
      log,
    });
  } catch (error) {
    log(`agy-app socket unavailable (${error?.message || error?.name || "error"})`);
  }

  log(`started (broker=${BROKER_URL}, dataDir=${DATA_DIR}, agentapi=${agentapiCmd.bin}, dryRun=${DRY_RUN})`);
  const deps = {
    stateStore,
    subscriptionRegistry,
    deliverer,
    log,
  };
  let flushing = false;
  const retryTimer = setInterval(() => {
    if (controller.signal.aborted || flushing || stateStore.pendingCount === 0) return;
    flushing = true;
    flushPendingDeliveries(deps)
      .catch(() => {})
      .finally(() => {
        flushing = false;
      });
  }, 5000);
  retryTimer.unref?.();
  try {
    await streamLoop(controller.signal, deps);
  } finally {
    clearInterval(retryTimer);
    await appSocket?.close().catch(() => {});
  }
}

main().catch((error) => {
  log(`fatal (${error?.name || "error"})`);
  process.exit(1);
});
