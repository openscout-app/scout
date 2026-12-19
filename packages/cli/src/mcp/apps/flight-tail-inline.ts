import type { DisplayMode } from "./host-bridge.ts";
import type { Tone } from "./card.ts";

export type InlinePhase = "queued" | "waking" | "running" | "waiting" | "completed" | "failed" | "cancelled";

export type InlineEvent = {
  ts?: number;
  kind?: string;
  source?: string;
  summary?: string;
};

export type InlineWorkSnapshot = {
  phase: InlinePhase;
  answer: string | null;
  error: string | null;
  waitingOn: string | null;
  events: readonly InlineEvent[];
};

const STEER_ACK_RE = /^(?:alias\s+\S+\s*(?:→|->)\s*)?session-[a-z0-9-]+(?:\s*\([^)]*\))?\s*acknowledged(?:\s+via\s+\w+)?\.?$/i;

export function isConciseInlineMode(expanded: boolean, displayMode: DisplayMode): boolean {
  return displayMode !== "fullscreen" && !expanded;
}

export function cleanInlineStatus(raw: string | null | undefined, phase: InlinePhase): string | null {
  const text = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  if (STEER_ACK_RE.test(text)) {
    return phase === "queued" ? "Queued for session" : "Delivered to session";
  }
  return text;
}

export function phaseTone(phase: InlinePhase): Tone {
  if (phase === "waiting") return "need";
  if (phase === "failed") return "bad";
  if (phase === "completed") return "done";
  if (phase === "cancelled") return "off";
  if (phase === "running" || phase === "waking") return "work";
  return "idle";
}

export function pickConciseStatus(work: InlineWorkSnapshot): {
  tone: Tone;
  summary: string | null;
  detail: string | null;
  latestTs: number | undefined;
} {
  const tone = phaseTone(work.phase);
  const latest = work.events[work.events.length - 1];

  if (work.phase === "waiting" && work.waitingOn) {
    return { tone: "need", summary: "Waiting on input", detail: work.waitingOn, latestTs: latest?.ts };
  }

  if (work.phase === "failed") {
    const err = cleanInlineStatus(work.error ?? work.answer, work.phase);
    return { tone: "bad", summary: err ?? "Ask failed", detail: null, latestTs: latest?.ts };
  }

  if (work.phase === "completed" || work.phase === "cancelled") {
    const out = cleanInlineStatus(work.answer ?? work.error, work.phase);
    return {
      tone,
      summary: out ?? (work.phase === "cancelled" ? "Cancelled" : "Completed"),
      detail: null,
      latestTs: latest?.ts,
    };
  }

  // Prefer the newest non-boilerplate tail event while active.
  for (let i = work.events.length - 1; i >= 0; i -= 1) {
    const ev = work.events[i]!;
    const raw = (ev.summary ?? "").replace(/\s+/g, " ").trim();
    if (!raw || STEER_ACK_RE.test(raw)) continue;
    return { tone, summary: raw, detail: null, latestTs: ev.ts };
  }

  const fallback = cleanInlineStatus(work.answer, work.phase);
  if (fallback) {
    return { tone, summary: fallback, detail: null, latestTs: latest?.ts };
  }

  const label = work.phase === "queued" ? "Queued" : work.phase === "waking" ? "Waking session" : "Working";
  return { tone, summary: label, detail: null, latestTs: latest?.ts };
}
