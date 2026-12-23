/**
 * For Claude Code's own records only. Another harness that runs a Claude model
 * makes its own choice about thinking, so this rule says nothing about it.
 *
 * The note a Claude model writes the reader between tool calls: what it just
 * found, what it does next. Newer models send it as a `thinking` block, right
 * before the tool call it introduces; older ones as `text`. Nothing on the
 * block says which it is. What does: these models leave the text of private
 * reasoning empty unless the client asks for reasoning summaries, and Claude
 * Code asks for the notes alone. So a block of theirs that has text is a note.
 *
 * With reasoning summaries turned on, the two cannot be told apart, and a
 * summary reads as a note too.
 */
export function writesProgressNotes(model: string | null | undefined): boolean {
  const match = /claude-(opus|sonnet|fable|mythos)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/u.exec(model ?? "");
  if (!match) return false;
  const major = Number(match[2]);
  const minor = Number(match[3] ?? 0);
  if (match[1] === "fable" || match[1] === "mythos") return major >= 5;
  return major > 5 || (major === 5 && minor >= 5);
}

export function isProgressNote(model: string | null | undefined, thinking: unknown): thinking is string {
  return typeof thinking === "string" && thinking.trim() !== "" && writesProgressNotes(model);
}
