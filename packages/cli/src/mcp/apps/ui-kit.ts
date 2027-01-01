/**
 * Small shared helpers for the Scout MCP App cards. Each card is bundled on
 * its own, so this module stays dependency-free and tiny.
 */

export function str(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

export function esc(text: unknown): string {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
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
