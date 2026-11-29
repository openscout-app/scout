/**
 * The permission menu an Antigravity session shows, read from its terminal screen.
 *
 * Antigravity's PreToolUse hook carries no menu, so its options exist only where
 * Antigravity draws them. This reads that drawing as it is: the question, what it
 * asks about, and each numbered option with Antigravity's own label. Nothing here
 * builds, renames or guesses an option. Pressing an option's number picks it and
 * confirms it, so answering the menu is sending that one key.
 *
 *   Requesting permission for:
 *      curl -sI https://example.com
 *   Run this command?
 *   > 1. Yes, run command
 *     2. Yes, and always allow in this conversation for commands that start with '…'
 *     3. Yes, and always allow for commands that start with '…' (Persist to settings.json)
 *     4. No, cancel
 *     ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command
 *   esc to cancel                                     accept-edits · Gemini · high
 */

import { redactSecrets } from "../../secret-redaction.js";

export type AntigravityMenuOption = {
  /** The key that picks this option: its number. */
  key: string;
  /** Antigravity's label, as drawn (wrapped lines joined). */
  label: string;
};

export type AntigravityPermissionMenu = {
  /** Antigravity's question, e.g. "Run this command?". */
  question: string;
  /** What it asks about (the command, path or tool), or null when the screen shows none. */
  subject: string | null;
  options: AntigravityMenuOption[];
  /** The option under the cursor. */
  selected: string | null;
};

const OPTION = /^([>❯›]\s*)?(\d{1,2})\.\s+(\S.*)$/u;
const HEADER = "requesting permission for:";
const MAX_SUBJECT = 2_000;
const MAX_LABEL = 600;

/**
 * The live menu in the visible part of a screen, or null when none is showing.
 * Only the last `rows` lines count: a copy of a menu in scrollback is not waiting.
 * The menu must end the screen (its navigation line, then "esc to cancel"), so an
 * old question left higher up the viewport never reads as live.
 */
export function readAntigravityPermissionMenu(screen: string, rows: number): AntigravityPermissionMenu | null {
  if (!Number.isInteger(rows) || rows <= 0) return null;
  const lines = screen.replaceAll("\r", "").replace(/\n$/u, "").split("\n").slice(-rows).map((line) => line.trimEnd());
  const body = lines.map((line) => line.trim()).filter(Boolean);
  // The footer: navigation hints, then the "esc to cancel" line that carries the status.
  if (body.length < 4 || !/^esc to cancel\b/iu.test(body.at(-1)!) || !/\bNavigate\b/u.test(body.at(-2)!)) return null;

  // Walk up from the hints over the options; an unnumbered line between them wraps the option above it.
  const end = body.length - 2;
  let start = end;
  let firstOption = -1;
  for (let i = end - 1; i >= 0; i--) {
    const match = OPTION.exec(body[i]!);
    if (match) {
      start = i;
      if (match[2] === "1") { firstOption = i; break; }
    } else if (start === end) {
      return null; // the line above the hints must be an option
    }
  }
  if (firstOption < 0) return null;

  const options: AntigravityMenuOption[] = [];
  let selected: string | null = null;
  for (let i = firstOption; i < end; i++) {
    const match = OPTION.exec(body[i]!);
    if (match && Number(match[2]) === options.length + 1) {
      options.push({ key: match[2]!, label: match[3]!.trim() });
      if (match[1]) selected = match[2]!;
    } else if (options.length) {
      const last = options[options.length - 1]!;
      last.label = `${last.label} ${body[i]!.trim()}`;
    } else {
      return null;
    }
  }
  if (options.length < 2) return null;

  const question = body[firstOption - 1];
  if (!question || !question.endsWith("?")) return null;
  const header = body.slice(0, firstOption - 1).map((line) => line.toLowerCase()).lastIndexOf(HEADER);
  const subject = header < 0 ? null : body.slice(header + 1, firstOption - 1).join("\n").trim() || null;

  return {
    question,
    subject: subject ? redactSecrets(subject).slice(0, MAX_SUBJECT) : null,
    options: options.map((option) => ({ key: option.key, label: redactSecrets(option.label).slice(0, MAX_LABEL) })),
    selected,
  };
}

/** Whether two reads show the same menu, so a key chosen on one may be sent to the other. */
export function sameAntigravityPermissionMenu(a: AntigravityPermissionMenu, b: AntigravityPermissionMenu): boolean {
  return a.question === b.question
    && a.subject === b.subject
    && a.options.length === b.options.length
    && a.options.every((option, i) => option.key === b.options[i]!.key && option.label === b.options[i]!.label);
}
