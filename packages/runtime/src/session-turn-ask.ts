/**
 * Read what a finished agent turn left for the operator from the turn's final
 * reply: an explicit `Blocker:` line, a choice between listed options, or a
 * direct question. Deterministic text rules only; nothing here asks a model.
 *
 * Callers pass only the reply that ended a turn. A reply followed by a tool
 * call or a new operator message is not an end-of-turn ask.
 */

export type EndOfTurnAsk =
  | { kind: "stated_blocker"; text: string; blockers: string[] }
  | { kind: "choice"; text: string; options: string[] }
  | { kind: "question"; text: string };

const MAX_SCAN_CHARS = 8_000;
const MAX_STATED_BLOCKERS = 3;
const MAX_OPTIONS = 6;
const TAIL_LINES = 14;

const FENCE_RE = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu;
const INLINE_CODE_RE = /`[^`\n]*`/gu;
const BLOCKER_LINE_RE = /^\s*(?:[-*•]\s+)?(?:#{1,6}\s*)?(?:\*\*|__)?\s*(?:blockers?|blocked(?:\s+on)?)\s*(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(.+?)\s*$/iu;
const EMPTY_BLOCKER_RE = /^(?:none|n\/?a|nothing|no(?:\s+blockers?(?:\s+(?:remaining|left))?)?|not\s+blocked|-+|—|\.)[.!]?$/iu;
const ENUMERATED_RE = /^\s*(?:\(?(\d{1,2}|[a-hA-H])[.)]|option\s+(\d{1,2}|[a-hA-H])\s*[:.)-])\s+(.+?)\s*$/iu;
const BULLET_RE = /^\s*[-*•]\s+(.+?)\s*$/u;
const CHOICE_CUE_RE = /\b(?:which|either|prefer|choose|pick|option|options|or)\b/iu;

function stripMarkdown(line: string): string {
  return line
    .replace(/^\s*>+\s?/u, "")
    .replace(/^\s*#{1,6}\s+/u, "")
    .replace(/(\*\*|__)/gu, "")
    .replace(/[_*]+$/u, "")
    .replace(/^[_*]+/u, "")
    .trim();
}

function endsWithQuestion(text: string): boolean {
  return /\?\s*[)"'”’]*\s*$/u.test(text);
}

function lastQuestionSentence(paragraph: string): string | null {
  const flat = paragraph.replace(/\s+/gu, " ").trim();
  // A trailing contingency ("Otherwise I will stop here") still leaves
  // the decision open. A subsequent answer or explanation does not.
  const prompt = flat.replace(/(\?["')”’]*)\s+otherwise\b[^?]*$/iu, "$1");
  if (!endsWithQuestion(prompt)) return null;
  return prompt.match(/[^.!?]+\?+["')”’]*$/u)?.[0].trim() || null;
}

function prepare(reply: string): string[] {
  const clipped = reply.length > MAX_SCAN_CHARS ? reply.slice(-MAX_SCAN_CHARS) : reply;
  return clipped
    .replace(FENCE_RE, "\n")
    .replace(INLINE_CODE_RE, "code")
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+$/u, ""));
}

function statedBlockers(lines: readonly string[]): string[] {
  const found: string[] = [];
  for (const line of lines) {
    const match = BLOCKER_LINE_RE.exec(line);
    const detail = match?.[1] ? stripMarkdown(match[1]) : "";
    if (!detail || EMPTY_BLOCKER_RE.test(detail)) continue;
    if (!found.includes(detail)) found.push(detail);
    if (found.length >= MAX_STATED_BLOCKERS) break;
  }
  return found;
}

function choiceFromTail(tail: readonly string[]): { text: string; options: string[] } | null {
  let questionIndex = -1;
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    if (endsWithQuestion(stripMarkdown(tail[index]!))) {
      questionIndex = index;
      break;
    }
  }
  if (questionIndex < 0) return null;
  const question = stripMarkdown(tail[questionIndex]!);

  const collect = (from: number, step: 1 | -1, allowBullets: boolean): string[] => {
    const options: string[] = [];
    for (let index = from; index >= 0 && index < tail.length; index += step) {
      const line = tail[index]!;
      if (!line.trim()) {
        if (options.length > 0) break;
        continue;
      }
      const enumerated = ENUMERATED_RE.exec(line);
      const bullet = allowBullets ? BULLET_RE.exec(line) : null;
      const text = enumerated?.[3] ?? bullet?.[1];
      if (!text) break;
      options.push(stripMarkdown(text));
    }
    return step === -1 ? options.reverse() : options;
  };

  // Options listed after the question, or the list the question closes.
  const cue = CHOICE_CUE_RE.test(question);
  let options = collect(questionIndex + 1, 1, cue);
  if (options.length < 2) options = collect(questionIndex - 1, -1, cue);
  if (options.length < 2) return null;
  return { text: question, options: options.filter(Boolean).slice(0, MAX_OPTIONS) };
}

/**
 * Classify the final reply of a finished turn. Returns null when the reply
 * leaves nothing for the operator.
 */
export function detectEndOfTurnAsk(reply: string | null | undefined): EndOfTurnAsk | null {
  if (typeof reply !== "string" || !reply.trim()) return null;
  const lines = prepare(reply);

  const blockers = statedBlockers(lines);
  if (blockers.length > 0) {
    return { kind: "stated_blocker", text: blockers[0]!, blockers };
  }

  const nonEmpty = lines.filter((line) => line.trim());
  const tail = nonEmpty.slice(-TAIL_LINES);
  const choice = choiceFromTail(lines.slice(-Math.max(TAIL_LINES, 24)));
  if (choice) return { kind: "choice", ...choice };

  // The final paragraph asks a direct question.
  const lastParagraph: string[] = [];
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.trim()) {
      if (lastParagraph.length > 0) break;
      continue;
    }
    lastParagraph.unshift(stripMarkdown(line));
  }
  if (lastParagraph.length === 0 || tail.length === 0) return null;
  const question = lastQuestionSentence(lastParagraph.join(" "));
  if (question) return { kind: "question", text: question };
  return null;
}

/** One-line blocker text for an end-of-turn ask, as the brief's `blockers` carries it. */
export function formatEndOfTurnAsk(ask: EndOfTurnAsk): string[] {
  switch (ask.kind) {
    case "stated_blocker":
      return ask.blockers.map((text) => `Blocker: ${text}`);
    case "choice":
      return [`Awaiting choice: ${ask.text} (${ask.options.join(" | ")})`];
    case "question":
      return [`Awaiting answer: ${ask.text}`];
  }
}
