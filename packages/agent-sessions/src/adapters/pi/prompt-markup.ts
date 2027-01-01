import { classifiedPrompt } from "../../protocol/prompt-parts.js";

/** A window host prepends two complete blocks before the actual Pi request.
 * Both and the explicit boundary are required; a partial preview is ambiguous. */
export function classifyPiPrompt(text: string) {
  const raw = text.trim();
  if (!raw.startsWith("<lattices_instructions>")) return null;
  const end = "</lattices_instructions>";
  const at = raw.indexOf(end);
  if (at < 0) return null;
  const state = raw.slice(at + end.length).trimStart();
  const close = "</lattices_state>";
  const last = state.indexOf(close);
  if (!state.startsWith("<lattices_state>") || last < 0) return null;
  const request = state.slice(last + close.length).trimStart();
  const match = /^User request:[ \t]*\r?\n/iu.exec(request);
  if (!match) return null;
  const words = request.slice(match[0].length).trim();
  if (!words) return null;
  return classifiedPrompt([
    { kind: "context", name: "lattices_state", label: "Window context" },
    { kind: "words", text: words },
  ]);
}
