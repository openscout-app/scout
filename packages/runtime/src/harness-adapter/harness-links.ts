/**
 * Verified harness deep-link, app-focus, and idle-wake descriptors.
 *
 * Each entry models how a local host surface opens an existing harness session,
 * launches a pre-filled new conversation (without silent prompt truncation),
 * or reports whether idle sessions can wake without human intervention.
 */

export const DEFAULT_HARNESS_LINK_MAX_CHARS = 4_000;
export const MIN_HARNESS_LINK_MAX_CHARS = 500;
export const MAX_HARNESS_LINK_MAX_CHARS = 100_000;

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FORBIDDEN_LINK_SCHEMES = new Set([
  "http",
  "https",
  "file",
  "mailto",
  "ssh",
  "tel",
  "ftp",
  "data",
  "blob",
  "javascript",
  "vbscript",
  "about",
  "openscout",
  "scout",
]);

export interface HarnessNewSessionLink {
  readonly id: string;
  readonly title: string;
  /** Custom app URI template containing `${text}` once as a query value. */
  readonly urlTemplate: string;
  /** Maximum prompt character count accepted by the target URI handler. */
  readonly maxChars: number;
}

export interface HarnessSessionLinkProfile {
  readonly harness: string;
  readonly title: string;
  /** Custom app URI template containing `${session}` once, when per-session deep links exist. */
  readonly openSessionUrlTemplate?: string;
  /** macOS bundle identifier (`open -b`) when the app supports focus without per-session deep links. */
  readonly darwinBundleId?: string;
  /** Pre-filled new-conversation deep links offered when starting fresh work from a web surface. */
  readonly newSessionLinks: readonly HarnessNewSessionLink[];
  /**
   * Whether an idle session of this harness can wake automatically on this host
   * (e.g. `codex queue`, Antigravity `agentapi send-message`, live channel/daemon).
   * `false` means messages wait until the operator's next turn (`Honest silence`).
   */
  readonly wakesIdle: boolean;
  /** Human-readable wake mechanism or honest limitation. */
  readonly wakeMechanism: string;
}

export const HARNESS_SESSION_LINK_PROFILES: Readonly<Record<string, HarnessSessionLinkProfile>> = Object.freeze({
  codex: {
    harness: "codex",
    title: "Codex",
    openSessionUrlTemplate: "codex://threads/${session}",
    darwinBundleId: "com.openai.codex",
    newSessionLinks: [
      {
        id: "desktop",
        title: "Codex",
        urlTemplate: "codex://new?prompt=${text}",
        maxChars: 4_000,
      },
    ],
    wakesIdle: true,
    wakeMechanism: "codex queue / app-server",
  },
  claude: {
    harness: "claude",
    title: "Claude Code",
    openSessionUrlTemplate: "claude://resume?session=${session}",
    darwinBundleId: "com.anthropic.claudefordesktop",
    newSessionLinks: [
      {
        id: "desktop",
        title: "Claude Desktop",
        urlTemplate: "claude://code/new?q=${text}",
        maxChars: 14_000,
      },
      {
        id: "terminal",
        title: "Claude Code (terminal)",
        urlTemplate: "claude-cli://open?q=${text}",
        maxChars: 5_000,
      },
    ],
    wakesIdle: false,
    wakeMechanism: "Scout channel when attached; otherwise waits for next turn",
  },
  antigravity: {
    harness: "antigravity",
    title: "Antigravity",
    darwinBundleId: "com.google.antigravity",
    newSessionLinks: [],
    wakesIdle: true,
    wakeMechanism: "agentapi send-message / ACP",
  },
  cursor: {
    harness: "cursor",
    title: "Cursor",
    darwinBundleId: "com.todesktop.230313mzl4w4u92",
    newSessionLinks: [],
    wakesIdle: false,
    wakeMechanism: "sessionStart / postToolUse / stop hooks on next turn",
  },
  copilot: {
    harness: "copilot",
    title: "GitHub Copilot",
    newSessionLinks: [],
    wakesIdle: false,
    wakeMechanism: "userPromptTransformed / postToolUse / agentStop hooks on next turn",
  },
  opencode: {
    harness: "opencode",
    title: "OpenCode",
    newSessionLinks: [],
    wakesIdle: false,
    wakeMechanism: "MCP / next turn unless desktop adapter attached",
  },
  hermes: {
    harness: "hermes",
    title: "Hermes",
    newSessionLinks: [],
    wakesIdle: true,
    wakeMechanism: "Hermes gateway session turn",
  },
  t3: {
    harness: "t3",
    title: "T3 Code",
    newSessionLinks: [],
    wakesIdle: true,
    wakeMechanism: "t3 thread send",
  },
  kimi: {
    harness: "kimi",
    title: "Kimi",
    newSessionLinks: [],
    wakesIdle: false,
    wakeMechanism: "SessionStart / UserPromptSubmit / Stop (single continuation) hooks",
  },
  grok: {
    harness: "grok",
    title: "Grok",
    newSessionLinks: [],
    wakesIdle: false,
    wakeMechanism: "PostToolUse / Stop (end_turn) hooks on next turn",
  },
  gemini: {
    harness: "gemini",
    title: "Gemini",
    darwinBundleId: "com.google.GeminiMacOS",
    newSessionLinks: [],
    wakesIdle: false,
    wakeMechanism: "Manual check in Gemini chat (no background wake)",
  },
});

const HARNESS_ALIASES: Readonly<Record<string, string>> = {
  "claude-code": "claude",
  "claude-desktop": "claude",
  "codex-app-server": "codex",
  "codex-exec": "codex",
  "codex_exec": "codex",
  agy: "antigravity",
  "antigravity-acp": "antigravity",
  "antigravity_acp": "antigravity",
  "t3-code": "t3",
  "kimi-code": "kimi",
  "grok-build": "grok",
};

export function normalizeHarnessLinkKey(harness: string | null | undefined): string | null {
  const raw = harness?.trim().toLowerCase();
  if (!raw) return null;
  return HARNESS_ALIASES[raw] ?? raw;
}

export function getHarnessSessionLinkProfile(
  harness: string | null | undefined,
): HarnessSessionLinkProfile | null {
  const key = normalizeHarnessLinkKey(harness);
  if (!key) return null;
  return HARNESS_SESSION_LINK_PROFILES[key] ?? null;
}

export function extractCustomLinkScheme(urlOrTemplate: string): string | null {
  const match = /^([a-z][a-z0-9+.-]{0,31}):\/\//i.exec(urlOrTemplate.trim());
  if (!match) return null;
  const scheme = match[1]!.toLowerCase();
  if (FORBIDDEN_LINK_SCHEMES.has(scheme)) return null;
  return scheme;
}

export function isValidHarnessLinkSessionId(sessionId: string | null | undefined): sessionId is string {
  return typeof sessionId === "string" && SAFE_SESSION_ID_RE.test(sessionId.trim());
}

/**
 * Builds a validated per-session deep link (e.g. `codex://threads/<id>`,
 * `claude://resume?session=<id>`). Returns `null` when the harness has no
 * per-session URI scheme or `sessionId` fails validation.
 */
export function buildHarnessOpenSessionUrl(
  harness: string | null | undefined,
  sessionId: string | null | undefined,
): string | null {
  const profile = getHarnessSessionLinkProfile(harness);
  if (!profile?.openSessionUrlTemplate) return null;
  if (!isValidHarnessLinkSessionId(sessionId)) return null;
  const template = profile.openSessionUrlTemplate;
  if (!extractCustomLinkScheme(template)) return null;
  const occurrences = template.split("${session}").length - 1;
  if (occurrences !== 1) return null;
  return template.replace("${session}", () => encodeURIComponent(sessionId.trim()));
}

export type BuildHarnessNewSessionLinkResult =
  | {
      readonly ok: true;
      readonly url: string;
      readonly link: HarnessNewSessionLink;
      readonly scheme: string;
    }
  | {
      readonly ok: false;
      readonly code: "unsupported_harness" | "link_not_found" | "empty_prompt" | "too_large" | "invalid_scheme";
      readonly maxChars?: number;
    };

/**
 * Normalizes a pre-filled prompt so it never starts with `/` (which some app
 * URI handlers reject as a slash command) or control characters, and checks
 * `maxChars` without silently truncating user text.
 */
export function formatHarnessLinkPrompt(
  prompt: string,
  leadContext?: string | null,
): string {
  const cleanBody = prompt.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (!cleanBody) return "";
  const cleanLead = leadContext
    ?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim()
    .slice(0, 140);
  if (cleanLead) {
    return `${cleanLead}\n\n${cleanBody}`;
  }
  if (cleanBody.startsWith("/")) {
    return `Scout · ${cleanBody}`;
  }
  return cleanBody;
}

export function buildHarnessNewSessionLink(input: {
  harness: string | null | undefined;
  prompt: string;
  leadContext?: string | null;
  linkId?: string;
}): BuildHarnessNewSessionLinkResult {
  const profile = getHarnessSessionLinkProfile(input.harness);
  if (!profile || profile.newSessionLinks.length === 0) {
    return { ok: false, code: "unsupported_harness" };
  }
  const link = input.linkId
    ? profile.newSessionLinks.find((item) => item.id === input.linkId)
    : profile.newSessionLinks[0];
  if (!link) {
    return { ok: false, code: "link_not_found" };
  }
  const scheme = extractCustomLinkScheme(link.urlTemplate);
  if (!scheme || link.urlTemplate.split("${text}").length - 1 !== 1) {
    return { ok: false, code: "invalid_scheme" };
  }
  const formatted = formatHarnessLinkPrompt(input.prompt, input.leadContext);
  if (!formatted) {
    return { ok: false, code: "empty_prompt" };
  }
  const maxChars = Math.min(
    MAX_HARNESS_LINK_MAX_CHARS,
    Math.max(MIN_HARNESS_LINK_MAX_CHARS, link.maxChars || DEFAULT_HARNESS_LINK_MAX_CHARS),
  );
  const charCount = Array.from(formatted).length;
  if (charCount > maxChars) {
    return { ok: false, code: "too_large", maxChars };
  }
  const url = link.urlTemplate.replace("${text}", () => encodeURIComponent(formatted));
  return { ok: true, url, link, scheme };
}

/**
 * Reports whether an idle session of `harness` can wake automatically on this
 * host, taking optional live channel attachment into account.
 */
export function harnessWakesIdle(
  harness: string | null | undefined,
  options: { hasLiveChannel?: boolean; hasSidecarBridge?: boolean } = {},
): { wakesIdle: boolean; reason: string } {
  const key = normalizeHarnessLinkKey(harness);
  if (!key) {
    return { wakesIdle: false, reason: "Unknown harness; feedback waits until the next turn." };
  }
  if (key === "claude" && options.hasLiveChannel) {
    return { wakesIdle: true, reason: "Live Scout channel attached." };
  }
  if (key === "antigravity" && options.hasSidecarBridge === false) {
    return { wakesIdle: false, reason: "Antigravity Scout sidecar is offline; feedback waits for next turn." };
  }
  const profile = HARNESS_SESSION_LINK_PROFILES[key];
  if (!profile) {
    return { wakesIdle: false, reason: `${key} has no background wake adapter.` };
  }
  return { wakesIdle: profile.wakesIdle, reason: profile.wakeMechanism };
}
