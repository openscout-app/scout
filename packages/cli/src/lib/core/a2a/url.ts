function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

/**
 * Return true when a target string is a remote A2A HTTPS URL (or loopback HTTP URL for local testing).
 */
export function isRemoteA2AUrl(value: string | null | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function parseRemoteA2AUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Invalid remote A2A URL.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Remote A2A URLs must not contain embedded credentials.");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))) {
    throw new Error(`Remote A2A URL must use https:// (got '${parsed.protocol}').`);
  }
  if (parsed.search || /(?:osa2a_|ai_)[A-Za-z0-9_-]{16,}/.test(decodeURIComponent(parsed.pathname))) {
    throw new Error("Use a credential-free remote A2A URL without query parameters.");
  }
  if (parsed.hash) {
    parsed.hash = "";
  }
  return parsed;
}
