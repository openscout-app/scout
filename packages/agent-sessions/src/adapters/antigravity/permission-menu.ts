/**
 * The permission menu an Antigravity session shows, read from its terminal screen.
 *
 * Antigravity's PreToolUse hook carries no menu, so its options exist only where
 * Antigravity draws them. This reads that drawing as it is: the question, what it
 * asks about, and each option with Antigravity's own key and label. Nothing here
 * builds, renames or guesses an option.
 *
 * Main-agent prompts draw a numbered menu whose digit picks and confirms an option:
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
 *
 * Subagent prompts draw an inline approval banner above the idle composer prompt:
 *
 *   │ self needs approval for Bash
 *   │
 *   │ ● Bash(git status)
 *   │
 *   │ ctrl+k approve · alt+j manage
 */

import { redactSecrets } from "../../secret-redaction.js";

export type AntigravityMenuOption = {
  /** The key or shortcut that picks this option (e.g. "1" or "ctrl+k"). */
  key: string;
  /** Antigravity's label, as drawn (wrapped lines joined). */
  label: string;
};

export type AntigravityPermissionMenu = {
  /** Antigravity's question, e.g. "Run this command?" or "self needs approval for Bash". */
  question: string;
  /** What it asks about (the command, path or tool), or null when the screen shows none. */
  subject: string | null;
  options: AntigravityMenuOption[];
  /** The option under the cursor. */
  selected: string | null;
};

const OPTION = /^([>❯›]\s*)?(\d{1,2})\.\s+(\S.*)$/u;
const HEADER = "requesting permission for:";
const SUBAGENT_HEADER = /^(\S.*?)\s+needs approval for\s+(\S.*)$/iu;
const SUBAGENT_HINT = /^ctrl\+k\s+approve(?:\s*[·•|]\s*\S.*)?$/iu;
const SUBAGENT_MANAGE = /\balt\+j\s+manage\b/iu;
const SUBAGENT_TRAILER_DIVIDER = /^(?:[─━═╌┄└╰┘╯]+|[-_]{3,}|[│┃|])$/u;
const SUBAGENT_TRAILER_PROMPT = /^[>❯›]$/u;
const SUBAGENT_TRAILER_STATUS = /^[●•○◉◎◐◓◑◒⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*Agent\(/u;
const SUBAGENT_TRAILER_SHORTCUTS = /^\?\s+for shortcuts\b/iu;
const MAX_BANNER_SCAN = 25;
const MAX_SUBJECT = 2_000;
const MAX_LABEL = 600;

/**
 * The live menu in the visible part of a screen, or null when none is showing.
 * Only the last `rows` lines count: a copy of a menu in scrollback is not waiting.
 * A numbered menu must end the screen (its navigation line, then "esc to cancel"),
 * and a subagent approval banner may only be followed by the live composer prompt,
 * dividers, active subagent status rows, and the "? for shortcuts" status bar.
 */
export function readAntigravityPermissionMenu(screen: string, rows: number): AntigravityPermissionMenu | null {
  if (!Number.isInteger(rows) || rows <= 0) return null;
  const lines = screen.replaceAll("\r", "").replace(/\n$/u, "").split("\n").slice(-rows).map((line) => line.trimEnd());
  return readNumberedPermissionMenu(lines) ?? readSubagentApprovalBanner(lines);
}

function readNumberedPermissionMenu(lines: string[]): AntigravityPermissionMenu | null {
  const body = lines.map((line) => line.trim()).filter(Boolean);
  // The footer: navigation hints, then the "esc to cancel" line that carries the status.
  if (body.length < 4 || !/^esc to cancel\b/iu.test(body[body.length - 1]) || !/\bNavigate\b/u.test(body[body.length - 2])) return null;

  // Walk up from the hints over the options; an unnumbered line between them wraps the option above it.
  const end = body.length - 2;
  let start = end;
  let firstOption = -1;
  for (let i = end - 1; i >= 0; i--) {
    const match = OPTION.exec(body[i]);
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
    const match = OPTION.exec(body[i]);
    if (match && Number(match[2]) === options.length + 1) {
      options.push({ key: match[2], label: match[3].trim() });
      if (match[1]) selected = match[2];
    } else if (options.length) {
      const last = options[options.length - 1];
      last.label = `${last.label} ${body[i].trim()}`;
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

function isSubagentTrailerLine(trimmed: string): boolean {
  return SUBAGENT_TRAILER_PROMPT.test(trimmed)
    || SUBAGENT_TRAILER_DIVIDER.test(trimmed)
    || SUBAGENT_TRAILER_STATUS.test(trimmed)
    || SUBAGENT_TRAILER_SHORTCUTS.test(trimmed);
}

function stripCardBorder(line: string, borderKind: "unicode" | "pipe" | "none"): string {
  if (borderKind === "unicode") return line.replace(/^\s*(?:[│┃]\s*)?/u, "").trim();
  if (borderKind === "pipe") return line.replace(/^\s*(?:\|\s*)?/u, "").trim();
  return line.trim();
}

function readSubagentApprovalBanner(lines: string[]): AntigravityPermissionMenu | null {
  let hintIdx = -1;
  let borderKind: "unicode" | "pipe" | "none" = "none";
  let hintText = "";

  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const borderMatch = /^([│┃|])\s*(.*)$/u.exec(trimmed);
    const candidateBorder: "unicode" | "pipe" | "none" = !borderMatch
      ? "none"
      : borderMatch[1] === "|"
        ? "pipe"
        : "unicode";
    const candidateText = (borderMatch ? borderMatch[2] : trimmed).trim();

    if (SUBAGENT_HINT.test(candidateText)) {
      hintIdx = i;
      borderKind = candidateBorder;
      hintText = candidateText;
      break;
    }
    if (!isSubagentTrailerLine(trimmed)) return null;
  }
  if (hintIdx < 0) return null;

  const minHeaderIdx = Math.max(0, hintIdx - MAX_BANNER_SCAN);
  let headerIdx = -1;
  let headerText = "";
  for (let i = hintIdx - 1; i >= minHeaderIdx; i--) {
    const text = stripCardBorder(lines[i], borderKind);
    if (!text) continue;
    if (SUBAGENT_HINT.test(text)) break;
    if (SUBAGENT_HEADER.test(text)) {
      headerIdx = i;
      headerText = text;
      break;
    }
  }
  if (headerIdx < 0) return null;

  const bodyLines = lines
    .slice(headerIdx + 1, hintIdx)
    .map((line) => stripCardBorder(line, borderKind))
    .filter(Boolean);
  const rawSubject = bodyLines.join(" ").replace(/^[●•]\s+/u, "").trim();

  const options: AntigravityMenuOption[] = [{ key: "ctrl+k", label: "Approve" }];
  if (SUBAGENT_MANAGE.test(hintText)) {
    options.push({ key: "alt+j", label: "Manage" });
  }

  return {
    question: redactSecrets(headerText).slice(0, MAX_LABEL),
    subject: rawSubject ? redactSecrets(rawSubject).slice(0, MAX_SUBJECT) : null,
    options,
    selected: "ctrl+k",
  };
}

/** Whether two reads show the same menu, so a key chosen on one may be sent to the other. */
export function sameAntigravityPermissionMenu(a: AntigravityPermissionMenu, b: AntigravityPermissionMenu): boolean {
  return a.question === b.question
    && a.subject === b.subject
    && a.options.length === b.options.length
    && a.options.every((option, i) => option.key === b.options[i].key && option.label === b.options[i].label);
}
