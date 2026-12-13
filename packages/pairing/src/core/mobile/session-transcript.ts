import type { ObserveEvent } from "../../shared/api/observe.ts";
import { canonicalSessionHarness, formatSessionRouteRef, parseSessionRouteRef } from "../../shared/session-route-ref.ts";

/** A provider id is not globally unique. Keep named reads on their harness,
 * even if the requested session has not appeared in discovery yet. */
export function mobileTranscriptRefs(sessionId: string, harness?: string | null): string[] {
  const raw = sessionId.trim();
  const parsed = parseSessionRouteRef(raw);
  if (!parsed) return [];
  const requested = canonicalSessionHarness(harness);
  if (requested && parsed.harness && requested !== parsed.harness) return [];
  const formatted = formatSessionRouteRef(harness, raw);
  if (parsed.qualified || requested) return formatted ? [formatted] : [];
  // Older, unqualified references can carry a presentation prefix.
  const bare = raw.includes(":") ? raw.split(":").at(-1)?.trim() : undefined;
  return [...new Set([formatted, raw, bare].filter((ref): ref is string => Boolean(ref)))];
}

export function mobileTranscriptEvents(events: ObserveEvent[], limit: number) {
  return events.slice(-limit).map(ev => ({
    id: ev.id,
    kind: ev.kind,
    // The wire carries epoch milliseconds. The observe timeline's t is
    // seconds since the start of the window, not a timestamp.
    at: ev.at,
    text: ev.text,
    tool: ev.tool,
    arg: ev.arg,
    detail: ev.detail,
    live: ev.live,
  }));
}
