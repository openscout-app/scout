import { classifiedPrompt } from "../../protocol/prompt-parts.js";

/** Voice turns mix operator speech with the voice assistant's responses.
 * Only interpret the complete, timestamped transcript shape. */
export function classifyAntigravityPrompt(text: string) {
  const raw = text.trim();
  const start = "<talker_agent_context>";
  const end = "</talker_agent_context>";
  if (!raw.endsWith(end)) return null;
  let transcript = raw;
  if (raw.startsWith("<voice_instructions>")) {
    const close = "</voice_instructions>";
    const at = raw.indexOf(close);
    if (at < 0) return null;
    transcript = raw.slice(at + close.length).trimStart();
  }
  if (!transcript.startsWith(start) || transcript.indexOf(end) !== transcript.length - end.length) return null;
  const body = transcript.slice(start.length, -end.length);
  if (!/^\[\d{4}-\d\d-\d\dT[\d.:+-]+Z?\] talker: "/mu.test(body)) return null;
  const spoken = Array.from(body.matchAll(/^(?:\[\d{4}-\d\d-\d\dT[\d.:+-]+Z?\] )?user: "(.*)"[ \t]*\r?$/gmu), ([, words]) => words!.trim()).filter(Boolean);
  if (!spoken.length) return null;
  return classifiedPrompt([
    { kind: "context", name: "talker_agent_context", label: "Voice transcript" },
    { kind: "words", text: spoken.join("\n\n") },
  ]);
}
