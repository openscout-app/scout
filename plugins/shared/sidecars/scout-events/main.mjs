#!/usr/bin/env node
/**
 * Antigravity Sidecar: Scout Events
 *
 * Streams live Scout broker events from `GET /v1/events/stream` and wakes the
 * originating Antigravity conversation via `agentapi send-message`.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import {
  AgentApiDeliverer,
  DeliveredStateStore,
  SseParser,
  SubscriptionRegistry,
  processControlEvent,
  resolveAgentApiBin,
} from "./bridge.mjs";

const BROKER_URL = (process.env.OPENSCOUT_BROKER_URL || "http://127.0.0.1:43110").replace(/\/+$/, "");
const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
  || join(homedir(), ".gemini", "antigravity", "sidecar_data", "scout-antigravity", "scout-events", "data");
const DRY_RUN = process.env.SCOUT_EVENTS_DRY_RUN === "1";

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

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
        throw new Error(`HTTP ${response.status} from ${streamUrl}`);
      }

      log("connected to Scout broker event stream");
      backoffMs = INITIAL_BACKOFF_MS;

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
      log(`stream error (${error?.message || String(error)}); retrying in ${backoffMs}ms`);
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
  const agentapiBin = resolveAgentApiBin(process.env);
  const deliverer = new AgentApiDeliverer({
    bin: agentapiBin,
    dryRun: DRY_RUN,
    log,
  });

  log(`started (broker=${BROKER_URL}, dataDir=${DATA_DIR}, agentapi=${agentapiBin}, dryRun=${DRY_RUN})`);
  await streamLoop(controller.signal, {
    stateStore,
    subscriptionRegistry,
    deliverer,
    log,
  });
}

main().catch((error) => {
  log(`fatal: ${error?.stack || String(error)}`);
  process.exit(1);
});
