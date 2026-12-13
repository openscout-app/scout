import type { ObserveEvent } from "../../shared/api/observe.ts";
import { canonicalSessionHarness, formatSessionRouteRef, parseSessionRouteRef } from "../../shared/session-route-ref.ts";

/** Preserve file headers before clipping the middle of a Codex tool call.
 * Ordinary code-mode source and stored intermediate snippets aren't paths. */
export function mobilePatchPaths(name: string, input: string): string[] {
  if (name !== "apply_patch" && !(name === "exec" && input.includes("apply_patch("))) return [];
  const paths = new Set<string>();
  for (const match of input.matchAll(/^\*\*\* (?:Update|Add|Delete) File: ([^\r\n]+)$/gm)) {
    const path = match[1]!.trim();
    if (path && path.length <= 512) paths.add(path);
    if (paths.size === 8) break;
  }
  return [...paths];
}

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
