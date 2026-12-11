import { HARNESS_MARKS } from "./harness-logos";

/**
 * Small shared markup helpers for the Scout MCP App clients. Each client is
 * bundled on its own, so this module stays dependency-free and tiny.
 */

export function esc(text: unknown): string {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Stable hue (0–359) for an author or host label, so monograms stay consistent across renders. */
export function hueFor(label: string): number {
  let h = 0;
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) >>> 0;
  return h % 360;
}

/** Two-letter monogram from an agent id such as `codex.scout@mini` or `session-abc`. */
export function monogram(label: string): string {
  const base = String(label || "?").replace(/@.*$/, "");
  const parts = base.split(/[.\-_/\s]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return base.slice(0, 2).toUpperCase() || "?";
}

export function avatar(label: string, extraClass = ""): string {
  return `<span class="avatar ${extraClass}" style="--av-h:${hueFor(label)}" aria-hidden="true">${esc(monogram(label))}</span>`;
}

export function hostTag(host: string, local = false): string {
  if (!host) return "";
  return `<span class="host-tag${local ? " host-tag-local" : ""}" title="Host ${esc(host)}">${esc(host)}</span>`;
}

export function branchTag(branch?: string): string {
  if (!branch) return "";
  return `<span class="branch-tag" title="Branch ${esc(branch)}"><svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="5" cy="3.5" r="1.6" stroke="currentColor" stroke-width="1.3"/><circle cx="5" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.3"/><circle cx="11" cy="5.5" r="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M5 5.1v5.8M11 7.1c0 2.4-2.2 2.9-6 3.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg><span>${esc(branch)}</span></span>`;
}

/** Real Scout hexagonal geometric mark (matching ScoutMark.tsx). */
export function scoutMark(): string {
  return `<svg class="scout-mark" viewBox="0 0 18 18" fill="none" aria-hidden="true"><path d="M9 1 16 5v8l-7 4-7-4V5Z" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round"/><path d="M9 4.43 13 6.71v4.58L9 13.57 5 11.29V6.71Z" fill="currentColor"/></svg>`;
}

/** Harness ids as agents spell them, folded to the mark Scout ships. */
const HARNESS_ALIASES: Record<string, string> = {
  claude: "claude", "claude-code": "claude", claudecode: "claude", anthropic: "claude",
  codex: "codex", "codex-cli": "codex", openai: "codex",
  cursor: "cursor", "cursor-agent": "cursor",
  grok: "grok", xai: "grok",
  pi: "pi",
  antigravity: "antigravity", agy: "antigravity",
  gemini: "gemini",
  kimi: "kimi", moonshot: "kimi",
  devin: "devin",
  opencode: "opencode",
  amp: "amp",
  github: "github",
};
const HARNESS_NAMES: Record<string, string> = {
  claude: "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok", pi: "Pi", antigravity: "Antigravity",
  gemini: "Gemini", kimi: "Kimi", devin: "Devin", opencode: "OpenCode", amp: "Amp", github: "GitHub",
};

/** The canonical harness key for a raw id, or null when Scout has no mark for it. */
export function harnessKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return HARNESS_ALIASES[raw.trim().toLowerCase()] ?? null;
}

export function harnessName(key: string): string {
  return HARNESS_NAMES[key] ?? key;
}

export type HarnessCoinOptions = {
  /** `coin` is round, `plate` is a rounded square. */
  shape?: "coin" | "plate";
  /** sm 16px, md 20px, lg 24px, xl 32px. */
  size?: "sm" | "md" | "lg" | "xl";
  /** Adds the accent dot for an agent that is running now. */
  live?: boolean;
  /** Monogram source when the harness has no mark. */
  label?: string;
  extraClass?: string;
};

/**
 * Scout's harness coin: the harness's monochrome glyph on a machined plate.
 * Brand-coloured harnesses (Claude, Codex, Gemini, ...) tint the glyph;
 * black-and-white brands (Grok, Cursor, Pi) keep the ink, so the coin reads
 * the same way in light and dark. A harness with no mark gets a monogram.
 */
export function harnessCoin(harness: string | null | undefined, opts: HarnessCoinOptions = {}): string {
  const { shape = "plate", size = "lg", live = false, label, extraClass } = opts;
  const key = harnessKey(harness);
  const mark = key ? HARNESS_MARKS[key] : undefined;
  const cls = ["hcoin", live ? "hcoin-live" : "", extraClass ?? ""].filter(Boolean).join(" ");
  const attrs = `class="${cls}" data-shape="${shape}" data-size="${size}"`;
  if (mark && key) {
    const tint = mark.tint ? ` style="--hcoin-tint:${mark.tint}"` : "";
    return `<span ${attrs}${tint} title="${esc(harnessName(key))}">${mark.svg}</span>`;
  }
  const text = label || harness || "?";
  return `<span ${attrs} data-mono style="--av-h:${hueFor(text)}" aria-hidden="true">${esc(monogram(text))}</span>`;
}

/** Monochrome harness badge (opus, claude, codex, antigravity, kimi, pi). */
export function harnessTag(harness?: string): string {
  if (!harness) return "";
  const clean = harness.trim().toLowerCase();
  if (!clean) return "";
  return `<span class="harness-tag" title="Harness ${esc(clean)}">${esc(clean)}</span>`;
}

/** Safe inline formatter turning backticks into inline code spans. */
export function inlineCode(text: string): string {
  const escaped = esc(text);
  return escaped.replace(/`([^`\n]{1,120})`/g, '<code class="cp-code">$1</code>');
}

/** Status dot; `live` adds the soft pulse ring used for working sessions. */
export function dot(tone: string, live = false): string {
  return `<span class="dot dot-${tone}${live ? " dot-live" : ""}"></span>`;
}

export function refreshButton(loading: boolean, extraClass = ""): string {
  return `<button class="btn btn-ghost btn-icon-only ${extraClass} ${loading ? "btn-refresh-busy" : ""}" id="btn-refresh" type="button" title="Refresh" aria-label="Refresh"${loading ? ' aria-busy="true"' : ""}>
    <svg class="btn-icon ${loading ? "btn-spin" : ""}" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.25 8a5.25 5.25 0 1 1-1.35-3.52M13.25 2.75v2.75H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>`;
}

/** Underline segmented rail used in card heads instead of a row of boxed pills. */
export function segRail(items: Array<{ key: string; label: string; active: boolean; count?: number | string; attr: string }>): string {
  return `<div class="seg" role="tablist">${items
    .map(
      (it) =>
        `<button class="seg-btn${it.active ? " seg-active" : ""}" ${it.attr}="${esc(it.key)}" role="tab" aria-selected="${it.active}" type="button">${esc(it.label)}${
          it.count !== undefined && it.count !== "" && it.count !== 0 ? `<span class="seg-num">${esc(it.count)}</span>` : ""
        }</button>`,
    )
    .join("")}</div>`;
}
