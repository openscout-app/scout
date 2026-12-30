import { redactSecrets as redactRegisteredSecrets } from "@openscout/agent-sessions/secret-redaction";
import { safeActionUrl } from "@openscout/protocol";
import { redactSecrets as redactSecretPatterns } from "./continuation/redact.js";

const URL_RE = /\bhttps?:\/\/[^\s<>"'`\\|{}]+/gi;
/** A host label or path segment that names a sign-in page. */
const SIGN_IN_RE = /(?:^|[^a-z0-9])(?:log-?(?:in|on)|sign-?(?:in|on)|device(?:-?(?:login|auth))?|activate|auth(?:n|enticate|orize)?|oauth2?|sso)(?![a-z0-9])/i;
const DEVICE_CODE_RE = /\b(?:(?:device|user|one-time|verification) code|enter (?:the |this )?code)\b/i;

/** Removes the secrets Scout knows and the shapes it recognizes. For text that leaves the harness prompt. */
export function redactPromptText(text: string): string {
  return redactSecretPatterns(redactRegisteredSecrets(text));
}

/** Checks each part alone, because a parameter name such as `session_id` is not itself a secret. */
function holdsSecret(url: string): boolean {
  if (redactRegisteredSecrets(url) !== url) return true;
  const parsed = new URL(url);
  return [parsed.pathname, parsed.hash, ...parsed.searchParams.values()]
    .some((part) => redactSecretPatterns(part) !== part);
}

/** A terminal breaks a long URL across lines, and half a sign-in URL does not work. */
function wrapped(text: string, start: number, end: number): boolean {
  if (text[end] !== "\n" && !text.startsWith("\r\n", end)) return false;
  const next = text.slice(end).split("\n")[1]?.trim() ?? "";
  return end - text.lastIndexOf("\n", start) > 60 && /^[\w%&=+.~/-]+$/.test(next);
}

/**
 * The first URL in a prompt or a login command's output that opens a sign-in
 * page and is safe to hand to the operator. It is copied, never built or
 * repaired: a cut-off URL, an OAuth callback, or one that carries a secret is
 * left out.
 */
export function findSignInUrl(text: string | undefined): string | undefined {
  if (!text) return undefined;
  for (const match of text.matchAll(URL_RE)) {
    const raw = match[0].replace(/[.,;:!?)\]]+$/, "");
    const end = match.index + match[0].length;
    if (/[…]|\.{3}$/.test(match[0]) || wrapped(text, match.index, end)) continue;
    const url = safeActionUrl(raw);
    if (!url || holdsSecret(url)) continue;
    const { hostname, pathname } = new URL(url);
    if (SIGN_IN_RE.test(`${hostname}${pathname}`) && !/callback/i.test(pathname)) return url;
  }
  return undefined;
}

/** Output that shows a code to type at a sign-in page, as device logins do. */
export function showsDeviceLogin(text: string | undefined): boolean {
  return Boolean(text && DEVICE_CODE_RE.test(text) && findSignInUrl(text));
}
