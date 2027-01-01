/**
 * Small shared helpers for the Scout MCP App cards. Each card is bundled on
 * its own, so this module stays dependency-free and tiny.
 */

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
const CANONICAL = new Set(["claude", "codex", "cursor", "grok", "pi", "antigravity", "gemini", "kimi", "devin", "opencode", "amp", "github"]);
const ALIAS: Record<string, string> = {
  "claude-code": "claude", claudecode: "claude", anthropic: "claude", "claude-desktop": "claude",
  "codex-cli": "codex", "codex-app-server": "codex", "codex-exec": "codex", openai: "codex",
  "cursor-agent": "cursor", xai: "grok", "x-ai": "grok", "grok-build": "grok", "grok-cli": "grok",
  agy: "antigravity", moonshot: "kimi", "kimi-code": "kimi", oc: "opencode",
};
const NAMES: Record<string, string> = { claude: "Claude Code", opencode: "OpenCode", github: "GitHub" };

/** The canonical harness key for a raw id, or null when Scout has no mark for it. */
export function harnessKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const k = raw.trim().toLowerCase().replaceAll("_", "-").split("/")[0]?.replace(/-acp$/, "") ?? "";
  return CANONICAL.has(k) ? k : Object.hasOwn(ALIAS, k) ? ALIAS[k]! : null;
}

export function harnessName(key: string): string {
  return Object.hasOwn(NAMES, key) ? NAMES[key]! : CANONICAL.has(key) ? key[0]!.toUpperCase() + key.slice(1) : key;
}
