export type OpenCodeGreeting = { kind: "greeting"; raw: string };

const GREETING = "<greeting-message />";

/** Only a standalone control line at the very start of an OpenCode reply.
 * Keep indented code, inline mentions, examples later in the reply, and
 * similarly named elements. A partial first line can still become prose. */
export function projectOpenCodeGreeting(text: string, streaming: boolean): { text: string; hostMetadata: OpenCodeGreeting[] } {
  const blankLines = /^(?:[ \t]*\r?\n)+/u;
  const start = text.replace(blankLines, "");
  if (streaming && GREETING.startsWith(start)) return { text: "", hostMetadata: [] };
  if (start.startsWith(GREETING)) {
    const rest = start.slice(GREETING.length);
    if (!rest.trim() || blankLines.test(rest)) {
      return { text: rest.trim() ? rest.replace(blankLines, "") : "", hostMetadata: [{ kind: "greeting", raw: GREETING }] };
    }
  }
  return { text, hostMetadata: [] };
}
