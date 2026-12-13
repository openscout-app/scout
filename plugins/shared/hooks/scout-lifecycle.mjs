#!/usr/bin/env node
/**
 * Cross-ADE lifecycle hook for Scout task coordination (Antigravity & Claude Code).
 * - SessionStart: surfaces active local Scout flights (if any) without noise when idle.
 * - Stop: guards against exiting while an active Scout flight owned by this conversation
 *   is still running (respects continuation/stop-hook guards so it never loops).
 * Always fails open with `{}` when the local Scout broker is unreachable.
 */

import { readFileSync } from "node:fs";

const ACTIVE_STATES = new Set(["queued", "waking", "starting", "running", "active", "waiting", "blocked"]);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function fetchActiveFlightsPayload(brokerUrl) {
  const fixturePath = process.env.OPENSCOUT_HOOK_SNAPSHOT_FILE;
  if (fixturePath) {
    try {
      return JSON.parse(readFileSync(fixturePath, "utf8"));
    } catch {
      return null;
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(`${brokerUrl.replace(/\/$/, "")}/v1/flights?active=1`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function activeFlightsFrom(payload) {
  const rawFlights = payload?.flights;
  const flights = Array.isArray(rawFlights)
    ? rawFlights
    : rawFlights && typeof rawFlights === "object"
      ? Object.values(rawFlights)
      : [];
  return flights.filter((f) => f && ACTIVE_STATES.has(String(f.state ?? "").toLowerCase()));
}

function ownedByConversation(flight, conversationId) {
  if (!conversationId) return false;
  const meta = flight?.metadata ?? {};
  return (
    meta.replyToSessionId === conversationId ||
    meta.antigravityConversationId === conversationId ||
    meta.claudeSessionId === conversationId ||
    meta.requesterSessionId === conversationId
  );
}

async function main() {
  const input = await readStdin();
  const isClaude = typeof input.hook_event_name === "string" && typeof input.hookEventName !== "string";
  const event = String(input.hookEventName ?? input.hook_event_name ?? "");
  const conversationId = typeof input.conversationId === "string"
    ? input.conversationId
    : (typeof input.session_id === "string" ? input.session_id : "");
  const brokerUrl = process.env.OPENSCOUT_BROKER_URL || "http://127.0.0.1:65535";

  if (event === "SessionStart") {
    const payload = await fetchActiveFlightsPayload(brokerUrl);
    if (!payload) {
      process.stdout.write("{}\n");
      return;
    }
    const active = activeFlightsFrom(payload);
    if (active.length === 0) {
      process.stdout.write("{}\n");
      return;
    }
    const summary = active
      .slice(0, 5)
      .map((f) => `${f.id} (${f.state} -> ${f.targetAgentId ?? "agent"})`)
      .join(", ");
    const msg = `Scout broker active (${active.length} live flight${active.length === 1 ? "" : "s"}: ${summary}). Use \`scout_artifacts\` to open the Scout side pane or \`invocations_get\` to inspect a flight.`;
    if (isClaude) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: msg } }) + "\n");
      return;
    }
    process.stdout.write(
      JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: msg } }],
      }) + "\n",
    );
    return;
  }

  if (event === "Stop") {
    if (isClaude) {
      if (input.stop_hook_active === true) {
        process.stdout.write("{}\n");
        return;
      }
    } else if (input.continuationActive === true || input.terminationReason !== "NO_TOOL_CALL") {
      process.stdout.write("{}\n");
      return;
    }
    const payload = await fetchActiveFlightsPayload(brokerUrl);
    if (!payload) {
      process.stdout.write("{}\n");
      return;
    }
    const ownedActive = activeFlightsFrom(payload).filter((f) => ownedByConversation(f, conversationId));
    if (ownedActive.length === 0) {
      process.stdout.write("{}\n");
      return;
    }
    const ids = ownedActive.map((f) => `${f.id} (${f.state})`).join(", ");
    const reason = `Scout flight(s) started by this session are still active: ${ids}. Check \`invocations_get\` or \`invocations_wait\` so you don't drop their result.`;
    process.stdout.write(
      JSON.stringify({
        decision: isClaude ? "block" : "continue",
        reason,
      }) + "\n",
    );
    return;
  }

  process.stdout.write("{}\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
