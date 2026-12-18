/**
 * Session failure causes: deterministic detectors that name why a session
 * stopped and the one step that fixes it.
 *
 * A failed turn or a session in error is already attention. Most failures need
 * a person to read the error. Some have a known cause with a fix the operator
 * can run from anywhere, such as a harness login that expired while nobody was
 * at the desk. For those, the attention item says the cause and the fix, and
 * the notification rings instead of waiting silently in the inbox.
 *
 * A cause never retries, signs in, or changes anything. It reads the error
 * text the harness reported and nothing else.
 */

export type SessionFailureCauseId = "auth_expired";

export type SessionFailureCause = {
  id: SessionFailureCauseId;
  /** One plain line naming what happened, e.g. "Claude login expired". */
  title: string;
  /** The step that fixes it, in the harness's own commands. */
  fix: string;
};

const AUTH_FAILURE_PATTERNS: readonly RegExp[] = [
  /\bfailed to authenticate\b/i,
  /\bAPI Error:\s*401\b/i,
  /\b401\b[^\n]{0,40}\b(unauthori[sz]ed|invalid (bearer|api key|x-api-key|access token)|token)/i,
  /\bauthentication_(error|failed)\b/i,
  /\bOAuth (access )?token (has expired|is invalid|expired)\b/i,
  /\bnot logged in\b/i,
  /\bplease run \/login\b/i,
  /\b(re-?authenticate|log in again|login (has )?expired)\b/i,
];

type HarnessAuth = { name: string; fix: string };

const HARNESS_AUTH: Record<string, HarnessAuth> = {
  "claude-code": {
    name: "Claude",
    fix: "Run `claude /login` on this host. For sessions that run unattended, `claude setup-token` makes a long-lived token.",
  },
  codex: { name: "Codex", fix: "Run `codex login` on this host." },
};

function harnessAuth(adapterType: string): HarnessAuth {
  const key = adapterType.trim().toLowerCase();
  if (key in HARNESS_AUTH) return HARNESS_AUTH[key]!;
  if (key.startsWith("claude")) return HARNESS_AUTH["claude-code"]!;
  if (key.startsWith("codex")) return HARNESS_AUTH.codex!;
  return { name: "The harness", fix: "Sign the harness in again on this host, then resend the work." };
}

/**
 * The known cause behind an error message, or null when there is none.
 * Unknown errors stay ordinary failures for a person to read.
 */
export function classifySessionFailure(
  message: string | null | undefined,
  adapterType: string,
  host?: unknown,
): SessionFailureCause | null {
  const text = message?.trim();
  if (!text) return null;
  if (AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(text))) {
    const auth = harnessAuth(adapterType);
    const fix = typeof host === "string" && /^[a-z0-9][a-z0-9._-]*$/i.test(host) && (auth.name === "Claude" || auth.name === "Codex")
      ? `Run \`scout providers login ${auth.name.toLowerCase()} --on ${host}\`.`
      : auth.fix;
    return { id: "auth_expired", title: `${auth.name} login expired`, fix };
  }
  return null;
}
