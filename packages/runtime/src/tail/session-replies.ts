import { isTailNoiseEvent } from "./display.js";
import { compareRecentEvents } from "./recent-filter.js";
import { latestTailSessionModel } from "./session-model.js";
import { sessionSummary, TAIL_PAGE_LIMIT } from "./session-summary.js";
import type { TailEvent } from "./types.js";

// Same upper bound as the existing local display page. Keep one reply per
// session so a single busy writer cannot evict all the other sessions.
export const REPLY_LIMIT = TAIL_PAGE_LIMIT;

function tailEventMessageRole(event: TailEvent): string | null {
  if (!event.raw || typeof event.raw !== "object" || Array.isArray(event.raw)) return null;
  const payload = (event.raw as Record<string, unknown>).payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const role = (payload as Record<string, unknown>).role;
  return typeof role === "string" ? role.trim().toLowerCase() : null;
}

function isApprovalReviewerDecision(summary: string): boolean {
  const trimmed = summary.trim();
  if (!trimmed.startsWith("{")) return false;
  if (
    trimmed.startsWith('{"risk_level":')
    && trimmed.includes('"user_authorization":')
    && trimmed.includes('"outcome":')
    && trimmed.includes('"rationale":')
  ) {
    return true;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return typeof parsed.risk_level === "string"
      && typeof parsed.user_authorization === "string"
      && typeof parsed.outcome === "string"
      && typeof parsed.rationale === "string";
  } catch {
    return false;
  }
}

/** Keep only user-facing harness output for the Projects control-plane inbox. */
function isAssistantReply(event: TailEvent): boolean {
  if (event.kind !== "assistant") return false;
  const summary = event.summary.trim();
  if (!summary || /^\[(?:assistant|message)\]$/iu.test(summary)) return false;
  const role = tailEventMessageRole(event);
  if (role && role !== "assistant") return false;
  return !isApprovalReviewerDecision(summary);
}

function assistantReplySessionKey(event: TailEvent): string {
  const source = event.source.trim().toLowerCase();
  const sessionId = event.sessionId.trim();
  return source && sessionId ? `${source}\u0000${sessionId}` : `event\u0000${event.id}`;
}

/** Collapse streaming fragments/history to the latest reply per harness session. */
export function latestAssistantReplies(events: Iterable<TailEvent>): TailEvent[] {
  const latestBySession = new Map<string, TailEvent>();
  for (const event of events) {
    if (!isAssistantReply(event)) continue;
    const key = assistantReplySessionKey(event);
    const current = latestBySession.get(key);
    if (
      !current
      || event.ts > current.ts
      || (event.ts === current.ts && event.id.localeCompare(current.id) > 0)
    ) {
      latestBySession.set(key, event);
    }
  }
  // A reply line seldom names its model (Codex records it per turn), so take
  // the latest one seen for the session.
  return [...latestBySession.values()].map((event) => {
    if (event.model) return event;
    const model = latestTailSessionModel(event.source, event.sessionId);
    return model ? { ...event, model } : event;
  });
}

export const replyWindow = {
  accepts: (event: TailEvent) => isAssistantReply(event) && !isTailNoiseEvent(event),
  // Validate the envelope before removing provider data. Preserve the actual
  // reply text and the same usage and model fields as the session summaries.
  summarize: (event: TailEvent): TailEvent => ({ ...sessionSummary(event), summary: event.summary }),
  merge(current: TailEvent[], incoming: TailEvent[]) {
    const ordered = latestAssistantReplies([...current, ...incoming]).sort(compareRecentEvents).slice(-REPLY_LIMIT);
    if (ordered.length === current.length && ordered.every((row, i) => row === current[i])) return current;
    return ordered;
  },
};
