/**
 * Live Claude TUI dialog parser.
 *
 * Reads only the visible pane snapshot. Does not ingest scrollback as Scout
 * messages. A dialog with activity or a composer under it is stale, not live.
 */

export type ContinuationDialogKind =
  | "permission"
  | "question"
  | "plan"
  | "hold"
  | "unknown";

export type ContinuationOptionKind = "allow" | "allow_always" | "deny" | "other";

export type ContinuationDialogOption = {
  index: number;
  label: string;
  selected: boolean;
  kind: ContinuationOptionKind;
};

export type ContinuationDialogAction = "bash" | "edit" | "write";

export type ContinuationDialog = {
  kind: ContinuationDialogKind;
  live: boolean;
  title: string | null;
  command: string | null;
  /** Which tool the dialog is for, from its header. Null when there was no header. */
  action: ContinuationDialogAction | null;
  /**
   * True only when `command` is the whole command: read from under a tool
   * header, one line, not clamped. Anything else must not be auto-continued.
   */
  commandExact: boolean;
  permissionRule: string | null;
  options: ContinuationDialogOption[];
};

const ANSI_CSI = /\x1B\[[0-?]*[ -/]*[@-~]/gu;
const ANSI_OSC = /\x1B\][^\x07]*(?:\x07|\x1B\\)/gu;
const FOOTER = /\b(?:Esc to cancel|to cancel)\b/i;
const PROCEED = /\b(?:Do you want to proceed\?|Proceed\?(?:\s*\([^)]*\))?)/i;
const PERMISSION_RULE = /\bPermission rule\s+(.+?)\s+requires confirmation/i;
const REQUIRES_APPROVAL = /^\s*(?:This command requires approval|Confirm the command is safe to run outside of the sandbox|(?:This command (?:is |was )?)?flagged as potentially unsafe|(?:[A-Za-z][A-Za-z0-9 ,/'’-]{0,120}\s+in\s+)?this command can['’]t be checked before it runs|Command contains .+ that can['’]t be checked(?: before it runs)?|(?:Command\s+)?parser aborted(?:\s*\([^)]*\))?)[.!]?\s*$/i;
const HOLD = /\bauto mode held this action\b/i;
const PLAN_PROMPT = /\bYes, and use auto mode\b|\bNo, keep planning\b/i;
const POST_PROMPT_ACTIVITY = /(?:^|\n)\s*(?:⏺|●)\s+(?:Bash|Edit|Glob|Grep|Read|Search|Task|Update|WebFetch|WebSearch|Write)\b/imu;
const READY_COMPOSER = /^\s*(?:[❯›]\s*|[│┃]\s*[>❯]\s*)/mu;
const OPTION_LINE = /^\s*(❯|›)?\s*(\d+)\.\s+(\S.*)$/u;
const COMMAND_HEADER = /^\s*(Bash command|Edit file|Write file)\s*$/i;
const COMMAND_FENCE_RULE = /^[╌─━-]{10,}$/u;
const MAX_COMMAND_CHARS = 500;

export function stripTerminalControls(value: string): string {
  return value.replace(ANSI_OSC, "").replace(ANSI_CSI, "").replaceAll("\r", "");
}

export function parseContinuationDialog(paneBody: string): ContinuationDialog {
  const lines = stripTerminalControls(paneBody).split(/\n/u);
  const lastContent = findLastIndex(lines, (line) => line.trim().length > 0);
  if (lastContent < 0) {
    return emptyDialog();
  }

  const holdIndex = findLastIndex(lines, (line) => HOLD.test(line));
  if (holdIndex >= 0 && !staleAfter(lines, holdIndex, lastContent)) {
    return {
      kind: "hold",
      live: true,
      title: "Auto mode held this action",
      ...commandNear(lines, holdIndex),
      permissionRule: null,
      options: parseOptions(lines, holdIndex + 1, lastContent),
    };
  }

  const footerIndex = findLastIndex(lines, (line) => FOOTER.test(line));
  const proceedIndex = findLastIndex(
    lines,
    (line, index) => (footerIndex < 0 || index < footerIndex) && PROCEED.test(line),
  );
  if (proceedIndex < 0) {
    const planIndex = findLastIndex(lines, (line) => PLAN_PROMPT.test(line));
    if (planIndex >= 0) {
      return {
        kind: "plan",
        live: !staleAfter(lines, planIndex, lastContent),
        title: "Plan approval",
        command: null,
        action: null,
        commandExact: false,
        permissionRule: null,
        options: [],
      };
    }
    return emptyDialog();
  }

  if (staleAfter(lines, footerIndex >= 0 ? footerIndex : proceedIndex, lastContent)) {
    return emptyDialog();
  }

  // Only the options of the live dialog: after its question, before its footer.
  const options = parseOptions(lines, proceedIndex + 1, footerIndex >= 0 ? footerIndex - 1 : lastContent);
  if (PLAN_PROMPT.test(paneBody) || options.some((option) => /keep planning/i.test(option.label))) {
    return {
      kind: "plan",
      live: true,
      title: "Plan approval",
      command: null,
      action: null,
      commandExact: false,
      permissionRule: null,
      options,
    };
  }

  // Only the live dialog's own markers count. Anything at or above the end of
  // an earlier dialog (its question, menu, or footer), or above the live
  // dialog's tool header, is history and must not name the live command.
  const previousDialogEnd = findLastIndex(
    lines,
    (line, index) => index < proceedIndex && (PROCEED.test(line) || FOOTER.test(line) || OPTION_LINE.test(line)),
  );
  const liveHeader = findLastIndex(
    lines,
    (line, index) => index < proceedIndex && index > previousDialogEnd && COMMAND_HEADER.test(line),
  );
  const floor = Math.max(previousDialogEnd, liveHeader);
  // If a Bash command is framed between two dashed fences, notices live below
  // the closing fence; text matching notice prose inside the command is content.
  const fenceStart = liveHeader >= 0 ? findClosingFence(lines, liveHeader + 1, proceedIndex) : -1;
  const noticeFloor = fenceStart >= 0 ? fenceStart : floor;
  const permissionIndex = findLastIndex(
    lines,
    (line, index) => index > noticeFloor && index < proceedIndex && PERMISSION_RULE.test(line),
  );
  const approvalIndex = findTrailingApprovalNoticeStart(lines, noticeFloor, proceedIndex);
  const rule = permissionIndex >= 0
    ? lines[permissionIndex]?.match(PERMISSION_RULE)?.[1]?.trim() ?? null
    : null;
  const command = liveHeader >= 0
    ? commandNear(lines, permissionIndex >= 0 ? permissionIndex : approvalIndex >= 0 ? approvalIndex : proceedIndex, previousDialogEnd)
    : { ...commandNear(lines, approvalIndex >= 0 ? approvalIndex : proceedIndex, previousDialogEnd), action: null, commandExact: false };

  if (options.length === 0) {
    return {
      kind: "unknown",
      live: true,
      title: "Claude needs input",
      ...command,
      permissionRule: rule,
      options,
    };
  }

  return {
    kind: "permission",
    live: true,
    title: rule ? `Permission rule ${rule}` : "Command requires approval",
    ...command,
    permissionRule: rule,
    options,
  };
}

/**
 * The lines of the live dialog's menu: after its last "Do you want to
 * proceed?" and before its footer. Null when there is no live question.
 */
export function liveDialogMenuLines(paneBody: string): string[] | null {
  const lines = stripTerminalControls(paneBody).split(/\n/u);
  const lastContent = findLastIndex(lines, (line) => line.trim().length > 0);
  if (lastContent < 0) return null;
  const footerIndex = findLastIndex(lines, (line) => FOOTER.test(line));
  const proceedIndex = findLastIndex(
    lines,
    (line, index) => (footerIndex < 0 || index < footerIndex) && PROCEED.test(line),
  );
  if (proceedIndex < 0) return null;
  if (staleAfter(lines, footerIndex >= 0 ? footerIndex : proceedIndex, lastContent)) return null;
  return lines.slice(proceedIndex + 1, footerIndex >= 0 ? footerIndex : lastContent + 1);
}

function emptyDialog(): ContinuationDialog {
  return {
    kind: "unknown",
    live: false,
    title: null,
    command: null,
    action: null,
    commandExact: false,
    permissionRule: null,
    options: [],
  };
}

function staleAfter(lines: readonly string[], afterIndex: number, lastContent: number): boolean {
  const rest = lines.slice(afterIndex + 1, lastContent + 1).join("\n");
  return POST_PROMPT_ACTIVITY.test(rest) || READY_COMPOSER.test(rest);
}

const MAX_HEADER_LOOKBACK = 48;

function commandNear(
  lines: readonly string[],
  around: number,
  minIndex = -1,
): Pick<ContinuationDialog, "command" | "action" | "commandExact"> {
  const headerIndex = findLastIndex(
    lines,
    (line, index) => index > minIndex && index < around && COMMAND_HEADER.test(line),
  );
  if (headerIndex >= 0 && around - headerIndex <= MAX_HEADER_LOOKBACK) {
    const header = lines[headerIndex]?.match(COMMAND_HEADER)?.[1]?.toLowerCase() ?? "";
    const action: ContinuationDialogAction = header.startsWith("bash")
      ? "bash"
      : header.startsWith("edit") ? "edit" : "write";
    // Every line between the header and the rule/question. A second line may
    // be a description or a second command; the text alone cannot tell, so
    // anything but exactly one line is inexact and never auto-continued.
    const rawBlock = lines
      .slice(headerIndex + 1, around)
      .map((line) => line.trim())
      .filter(Boolean);
    if (rawBlock.length > 0) {
      // Claude Code v2.1.341+ frames Bash commands inside dashed rules (`╌╌╌╌`)
      // with an optional short description above the top fence and optional
      // notice lines below the closing fence. Restrict to `bash` only so an
      // Edit/Write file preview fence never discards the file path above it.
      if (action === "bash") {
        const fenceIndexes: number[] = [];
        for (let idx = 0; idx < rawBlock.length; idx++) {
          if (COMMAND_FENCE_RULE.test(rawBlock[idx]!)) fenceIndexes.push(idx);
        }
        if (fenceIndexes.length === 2) {
          const afterClose = rawBlock.slice(fenceIndexes[1]! + 1);
          const trailingOnlyNotices = stripTrailingDialogNotices(afterClose).length === 0;
          if (trailingOnlyNotices) {
            const rawInner = rawBlock.slice(fenceIndexes[0]! + 1, fenceIndexes[1]!);
            const inner = stripUniformBoxGutter(rawInner);
            if (inner.length > 0) {
              const full = inner.join("\n");
              return {
                command: clamp(full, MAX_COMMAND_CHARS),
                action,
                commandExact: inner.length === 1 && full.length <= MAX_COMMAND_CHARS,
              };
            }
          }
        }
      }
      // Outside a fence, strip dialog notices only from the trailing edge so
      // literal notice prose embedded inside a multiline command is preserved.
      const block = stripTrailingDialogNotices(rawBlock);
      if (block.length > 0) {
        const full = block.join("\n");
        return {
          command: clamp(full, MAX_COMMAND_CHARS),
          action,
          commandExact: block.length === 1 && full.length <= MAX_COMMAND_CHARS,
        };
      }
    }
  }
  const previous = stripTrailingDialogNotices(
    lines
      .slice(Math.max(minIndex + 1, around - 6), around)
      .map((line) => line.trim())
      .filter(Boolean),
  )
    .filter((line) => !isDialogNoticeLine(line) && !COMMAND_FENCE_RULE.test(line))
    .map((line) => line.replace(/^[│┃]\s*/u, "").trim())
    .filter(Boolean)
    .at(-1);
  return { command: previous ? clamp(previous, MAX_COMMAND_CHARS) : null, action: null, commandExact: false };
}

function parseOptions(
  lines: readonly string[],
  start: number,
  end: number,
): ContinuationDialogOption[] {
  const options: ContinuationDialogOption[] = [];
  for (const line of lines.slice(Math.max(0, start), Math.max(0, end + 1))) {
    const match = line.match(OPTION_LINE);
    if (!match) continue;
    const index = Number(match[2]);
    const label = match[3]?.trim() ?? "";
    if (!Number.isInteger(index) || !label) continue;
    options.push({
      index,
      label,
      selected: Boolean(match[1]),
      kind: optionKind(label),
    });
  }
  // A real menu numbers 1..n once each. Anything else is not one dialog.
  if (options.some((option, index) => option.index !== index + 1)) return [];
  return options;
}

function optionKind(label: string): ContinuationOptionKind {
  if (/\bdon['’]t ask again\b|\balways allow\b|\ballow all\b|\bduring this session\b|\bfor this session\b|\bswitch to auto mode\b/i.test(label)) {
    return "allow_always";
  }
  if (/^yes[.!]?$/i.test(label) || /^yes,\s*(?:allow\s+)?once[.!]?$/i.test(label)) return "allow";
  if (/^no\b/i.test(label)) return "deny";
  return "other";
}

function findLastIndex(
  values: readonly string[],
  predicate: (value: string, index: number) => boolean,
): number {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (predicate(values[index] ?? "", index)) return index;
  }
  return -1;
}

function isDialogNoticeLine(line: string): boolean {
  return /^\/permissions\b/i.test(line) || REQUIRES_APPROVAL.test(line);
}

/**
 * Strips single-line or terminal-wrapped (2–3 line) Claude dialog notice lines
 * from the trailing edge of `trimmedLines` without touching command content above.
 */
function stripTrailingDialogNotices(trimmedLines: readonly string[]): string[] {
  let end = trimmedLines.length;
  while (end > 0) {
    if (isDialogNoticeLine(trimmedLines[end - 1]!)) {
      end -= 1;
      continue;
    }
    let matchedSpan = 0;
    for (const span of [2, 3]) {
      if (end < span) continue;
      const slice = trimmedLines.slice(end - span, end);
      if (slice.some((line) => COMMAND_FENCE_RULE.test(line) || COMMAND_HEADER.test(line))) continue;
      if (REQUIRES_APPROVAL.test(slice.join(" "))) {
        matchedSpan = span;
        break;
      }
    }
    if (matchedSpan > 0) {
      end -= matchedSpan;
      continue;
    }
    break;
  }
  return trimmedLines.slice(0, end);
}

/**
 * Finds the earliest line index (strictly after `noticeFloor`, before `proceedIndex`)
 * of a trailing single-line or wrapped `REQUIRES_APPROVAL` notice block.
 */
function findTrailingApprovalNoticeStart(
  lines: readonly string[],
  noticeFloor: number,
  proceedIndex: number,
): number {
  const entries: Array<{ index: number; text: string }> = [];
  for (let i = noticeFloor + 1; i < proceedIndex; i += 1) {
    const trimmed = lines[i]?.trim() ?? "";
    if (trimmed) entries.push({ index: i, text: trimmed });
  }
  let end = entries.length;
  let approvalStart = -1;
  while (end > 0) {
    const last = entries[end - 1]!;
    if (REQUIRES_APPROVAL.test(last.text)) {
      approvalStart = last.index;
      end -= 1;
      continue;
    }
    if (isDialogNoticeLine(last.text)) {
      end -= 1;
      continue;
    }
    let matchedSpan = 0;
    for (const span of [2, 3]) {
      if (end < span) continue;
      const slice = entries.slice(end - span, end);
      if (slice.some((entry) => COMMAND_FENCE_RULE.test(entry.text) || COMMAND_HEADER.test(entry.text))) continue;
      if (REQUIRES_APPROVAL.test(slice.map((entry) => entry.text).join(" "))) {
        matchedSpan = span;
        break;
      }
    }
    if (matchedSpan > 0) {
      approvalStart = entries[end - matchedSpan]!.index;
      end -= matchedSpan;
      continue;
    }
    break;
  }
  return approvalStart;
}

function findClosingFence(lines: readonly string[], start: number, end: number): number {
  const fences: number[] = [];
  for (let idx = start; idx < end; idx++) {
    if (COMMAND_FENCE_RULE.test(lines[idx]?.trim() ?? "")) fences.push(idx);
  }
  return fences.length === 2 ? fences[1]! : -1;
}

function stripUniformBoxGutter(lines: readonly string[]): string[] {
  if (lines.length === 0 || !lines.every((line) => /^[│┃]\s*/u.test(line))) return [...lines];
  return lines.map((line) => line.replace(/^[│┃]\s*/u, "").trim()).filter(Boolean);
}

function clamp(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 1).trimEnd()}…`
    : normalized;
}
