import { redactSecrets, registeredSecretCount } from "@openscout/agent-sessions";

// Per field, in addition to the outer transcript read bound. Never return
// a partially scanned field to a preview or raw-slice clipper.
const MAX_LAYERS = 4;
const MAX_ENCODED_CHARS = 64 * 1024;
const MAX_ESCAPED_TOKENS = 2_048;
const REDACTED = "[redacted]";
// Start at an object or array, not a quoted phrase or [number] in a log
// header. A leading primitive in an array must have another element.
const JSON_START = /\{\s*"|\[\s*(?:["[{]|(?:[-+\d.eE]+|true|false|null)\s*,)/u;

/**
 * Tool arguments and results can carry more JSON inside a string. Decode
 * escaped string tokens (keys too), not whole objects: reserializing the
 * latter loses whitespace, number precision and duplicate keys. Also handle
 * a JSON fragment following an output header or a blocker prefix.
 */
export function redactSessionText(text: string): string {
  if (!registeredSecretCount()) return text;
  let remaining = MAX_ESCAPED_TOKENS;

  function scrub(value: string, depth: number): string {
    if (!value.includes("\\") || !value.includes('"')) return redactSecrets(value);
    const trimmed = value.trim();
    const offset = trimmed.startsWith('"') && trimmed.endsWith('"') ? 0 : value.search(JSON_START);
    if (offset < 0) return redactSecrets(value);
    if (depth >= MAX_LAYERS || value.length > MAX_ENCODED_CHARS) return REDACTED;

    // Sticky matching: never retry a malformed token from each escaped quote.
    const literal = /"(?:[^"\\]|\\[\s\S])*"/y;
    let clean = "";
    let copied = 0;
    let start = value.indexOf('"', offset);
    while (start >= 0) {
      literal.lastIndex = start;
      const token = literal.exec(value)?.[0];
      if (!token) return REDACTED;
      if (token.includes("\\")) {
        if (--remaining < 0) return REDACTED;
        let decoded: string;
        try {
          decoded = JSON.parse(token);
        } catch {
          return REDACTED;
        }
        const safe = scrub(decoded, depth + 1);
        if (safe !== decoded) {
          clean += value.slice(copied, start) + JSON.stringify(safe);
          copied = literal.lastIndex;
        }
      }
      start = value.indexOf('"', literal.lastIndex);
    }
    return redactSecrets(clean + value.slice(copied));
  }

  return scrub(text, 0);
}

/** Tail adapters can shorten summaries before projecting prompts or tools.
 * Sanitize their private input, never the source bytes used for raw links. */
export function redactPreviewRecord(json: string): string {
  if (!registeredSecretCount()) return json;
  let changed = false;
  const record = JSON.parse(json, (key, value) => {
    // Preserve native identity for result pairing and record lookup. Public
    // IDs are scrubbed (and unsafe links suppressed) at projection time.
    if (typeof value !== "string" || /(?:^id$|_id$|Id$)/u.test(key)) return value;
    const safe = redactSessionText(value);
    if (safe !== value) changed = true;
    return safe;
  });
  return changed ? JSON.stringify(record) : json;
}
