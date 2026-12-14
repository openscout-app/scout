import { FailedRunError } from "./failed-run-error.js";
import { createHash } from "node:crypto";
import { readAntigravityPermissionMenu } from "@openscout/agent-sessions";
import { parseContinuationDialog, stripTerminalControls } from "./continuation/dialog.js";
import { requestManagedPermission, type ManagedPermissionPrompt, type PermissionDecision } from "./managed-permission.js";

type ParsedTmuxPermission = {
  version: string; identity: string; text: string; keys: Partial<Record<PermissionDecision, string[]>>;
  /** The harness's own words for each offered decision, shown on the operator's buttons. */
  labels?: Partial<Record<PermissionDecision, string>>;
};

function hashed(text: string, identityText: string, keys: ParsedTmuxPermission["keys"], labels: ParsedTmuxPermission["labels"]): ParsedTmuxPermission {
  return { text, keys, labels,
    version: createHash("sha256").update(text).digest("hex"),
    identity: createHash("sha256").update(identityText).digest("hex") };
}

/**
 * Antigravity CLI's two blocking screens. Its tool menu is numbered and a digit
 * picks and confirms an option. Its trust dialog moves a `>` cursor and Enter
 * confirms. Only options that map cleanly to a Scout decision are offered:
 * "always allow" options write Antigravity's global settings, so they are left
 * to the operator in the terminal unless they name the project.
 */
function parseAntigravityTmuxPermission(clean: string, projectRoot?: string): ParsedTmuxPermission | null {
  const rows = clean.split("\n").length;
  const menu = readAntigravityPermissionMenu(clean, rows);
  if (menu) {
    const keys: ParsedTmuxPermission["keys"] = {};
    const labels: NonNullable<ParsedTmuxPermission["labels"]> = {};
    for (const option of menu.options) {
      const label = option.label;
      const decision = /^No\b/i.test(label) ? "deny"
        : /^Yes\b/i.test(label) && !/\balways\b/i.test(label) ? "once"
          : /^Yes\b/i.test(label) && /\balways\b/i.test(label) && !/settings\.json/i.test(label)
            && (/\b(?:project|folder|directory|workspace)\b/i.test(label) || Boolean(projectRoot && label.includes(projectRoot))) ? "project"
            : null;
      if (decision && !keys[decision]) { keys[decision] = [option.key]; labels[decision] = label; }
    }
    if (!keys.once || !keys.deny) return null;
    const text = [menu.subject ? `Requesting permission for:\n${menu.subject}` : null, menu.question,
      ...menu.options.map((option) => `${option.key}. ${option.label}`)].filter(Boolean).join("\n");
    return hashed(text, text, keys, labels);
  }

  const start = clean.lastIndexOf("Accessing workspace:");
  if (start < 0) return null;
  const dialog = clean.slice(start);
  if (!/Antigravity CLI requires permission/i.test(dialog)) return null;
  const lines = dialog.split("\n").map((line) => line.trimEnd());
  // The dialog ends with its navigation hint, then (on some builds) the status line.
  const tail = lines.filter((line) => line.trim()).slice(-2);
  if (!tail.some((line) => /Navigate\b.*\benter\s+Confirm/i.test(line))) return null;
  const options = lines.filter((line) => /^\s*(?:>\s*)?(?:Yes, I trust this folder|No, exit)\s*$/.test(line));
  const selected = options.findIndex((line) => /^\s*>/.test(line));
  if (options.length !== 2 || selected < 0) return null;
  const to = (index: number) => index === selected ? ["Enter"] : [index > selected ? "Down" : "Up", "Enter"];
  const trust = options.findIndex((line) => /Yes, I trust/.test(line));
  const deny = options.findIndex((line) => /No, exit/.test(line));
  const text = dialog.trim();
  // Trust is persistent in Antigravity too. Never present it as a one-shot grant.
  return hashed(text, text.replace(/^\s*>?\s*(?=Yes, I trust this folder|No, exit)/gm, ""), { project: to(trust), deny: to(deny) },
    { project: "Yes, I trust this folder", deny: "No, exit" });
}

/**
 * Detects a visible approval menu — including `parseContinuationDialog` live
 * permission menus (such as `Proceed?`) and partial/footerless dialogs — so
 * tmux dispatch never sends Enter into an active approval prompt.
 */
export function hasUnboundedTmuxPermissionDialog(text: string): boolean {
  const clean = stripTerminalControls(text).replaceAll("\r", "").trim();
  if (!clean) return false;
  const dialog = parseContinuationDialog(text);
  if (dialog.live && dialog.kind === "permission") return true;
  const recent = clean.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim()).slice(-20);
  const questionRe = /(?:Do you want to proceed\?|\bProceed\?|Requesting permission for:|Antigravity CLI requires permission|Accessing workspace:)/i;
  let questionIdx = -1;
  for (let i = recent.length - 1; i >= 0; i--) {
    if (questionRe.test(recent[i]!)) { questionIdx = i; break; }
  }
  if (questionIdx < 0) return false;
  const afterQuestion = recent.slice(questionIdx);
  // If a ready composer prompt appears below the question, it's historical scrollback.
  if (afterQuestion.some((line) => /^[❯>]\s*$/.test(line.trim()))) return false;
  return afterQuestion.some((line) =>
    /^\s*(?:[❯>]\s*)?(?:1\.\s*Yes\b|Yes,\s*I\s*trust\s*this\s*folder\b|No,\s*exit\b)/i.test(line),
  );
}

export function parseTmuxPermission(text: string, projectRoot?: string): ParsedTmuxPermission | null {
  const antigravity = parseAntigravityTmuxPermission(stripTerminalControls(text).replaceAll("\r", "").trimEnd(), projectRoot);
  if (antigravity) return antigravity;
  let clean = stripTerminalControls(text).trim();
  const latestTrust = clean.lastIndexOf("Accessing workspace:");
  const latestTool = clean.lastIndexOf("Do you want to proceed?");
  if (latestTrust > latestTool && /Yes,\s*I\s*trust\s*this\s*folder/i.test(clean.slice(latestTrust))) {
    const start = clean.lastIndexOf("Accessing workspace:");
    const cancel = matchEscCancel(clean, start);
    if (start < 0 || !cancel || /[❯⏺●]/.test(clean.slice(cancel.end))) return null;
    clean = clean.slice(start, cancel.end).trim();
  } else {
    const question = clean.lastIndexOf("Do you want to proceed?");
    if (question < 0) return null;
    const prefix = clean.slice(0, question);
    // Generic tool confirmations (for example EnterWorktree) have a Tool use
    // header. Bind only the live dialog, never capture-dependent scrollback.
    const headers = [...prefix.matchAll(/^[ \t]*(?:Bash command|Edit file|Write file|Create file|Read file|Fetch|Web ?search|Tool use|MCP tool)[ \t]*$/gim)];
    const header = headers.at(-1)?.index ?? -1;
    // Every tool's dialog opens under a full-width rule ("Tool use" for MCP and
    // built-in tools has no header above). Start there at the latest, so the
    // transcript above the dialog (a progress mark that blinks, a line that
    // scrolls) never enters the fingerprint and the prompt keeps one version.
    const rule = lastRuleLine(prefix);
    const start = rule >= 0 && header >= rule && !/^(?:Bash command|Edit file|Write file)[ \t]*$/im.test(prefix.slice(header))
      ? rule : Math.max(header, rule);
    const cancel = matchEscCancel(clean, question);
    // When a long heredoc scrolls the top rule and tool header off the captured
    // pane, fall back to the closing dashed fence or a dialog safety notice
    // (such as "Parser aborted (...)") right above "Do you want to proceed?".
    // That stays strictly inside the live dialog box, never hashing scrollback
    // or blinking spinners above it.
    const bound = start >= 0 ? start : Math.max(lastDashedRuleLine(prefix), lastDialogNoticeLine(prefix));
    // Fail closed if we cannot bound the live dialog cleanly: never fall back
    // to hashing the entire pane scrollback, where a blinking spinner above the
    // box would invalidate `version` on every poll and trigger an approval storm.
    if (bound < 0 || !cancel) return null;
    clean = clean.slice(bound, cancel.end).trim();
  }
  let keys: Partial<Record<PermissionDecision, string[]>> = {};
  if (/Yes,\s*I\s*trust\s*this\s*folder/i.test(clean)) {
    // Trust is persistent in Claude. Never present it as a one-shot grant.
    const options = clean.split("\n").filter(line => /^\s*(?:❯\s*)?(?:No, exit|Yes, I trust this folder)\s*$/.test(line));
    const selected = options.findIndex(line => /^\s*❯/.test(line));
    if (options.length !== 2 || selected < 0 || !/Enter to confirm/.test(clean)) return null;
    const trust = options.findIndex(line => /Yes, I trust/.test(line));
    const deny = options.findIndex(line => /No, exit/.test(line));
    const to = (index: number) => index === selected ? ["Enter"] : [index > selected ? "Down" : "Up", "Enter"];
    keys = { project: to(trust), deny: to(deny) };
  } else {
    const dialog = parseContinuationDialog(text);
    if (!dialog.live || dialog.kind !== "permission") return null;
    for (const option of dialog.options) {
      const decision = option.kind === "allow" ? "once" : option.kind === "deny" ? "deny"
        : option.kind === "allow_always" && !/switch to auto mode/i.test(option.label)
          && (/project|folder|directory/i.test(option.label)
            || Boolean(projectRoot && option.label.endsWith(` in ${projectRoot}`))) ? "project" : null;
      if (decision) keys[decision] = option.selected ? ["Enter"] : [String(option.index)];
    }
    if (!keys.once || !keys.deny) return null;
  }
  return { text: clean, version: createHash("sha256").update(clean).digest("hex"),
    identity: createHash("sha256").update(clean.replace(/^\s*❯?\s*(?=\d+\.|No, exit|Yes, I trust this folder)/gm, "")).digest("hex"), keys };
}

/** Case-insensitive match for Claude's "Esc to cancel" / "esc to cancel" footer starting at `fromIndex`. */
function matchEscCancel(text: string, fromIndex: number): { index: number; end: number } | null {
  if (fromIndex < 0) return null;
  const match = /\besc to cancel\b/i.exec(text.slice(fromIndex));
  if (!match) return null;
  const index = fromIndex + match.index;
  return { index, end: index + match[0].length };
}

/** Where the last line made only of a horizontal rule (a dialog's top border) starts in `text`; -1 when there is none. */
function lastRuleLine(text: string): number {
  const rule = /^[ \t]*─{20,}[ \t]*$/gmu;
  let at = -1;
  for (let match = rule.exec(text); match; match = rule.exec(text)) at = match.index;
  return at;
}

/** Where the last dashed fence line (a boxed command's closing border) starts in `text`; -1 when there is none. */
function lastDashedRuleLine(text: string): number {
  const rule = /^[ \t]*╌{20,}[ \t]*$/gmu;
  let at = -1;
  for (let match = rule.exec(text); match; match = rule.exec(text)) at = match.index;
  return at;
}

/** Where the last Claude dialog safety/permission notice line starts in `text`; -1 when there is none. */
function lastDialogNoticeLine(text: string): number {
  const notice = /^[ \t]*(?:(?:Command\s+)?parser aborted(?:\s*\([^)]*\))?|Permission rule .+? requires confirmation.*|This command requires approval|Confirm the command is safe to run outside of the sandbox|(?:This command (?:is |was )?)?flagged as potentially unsafe|(?:A variable in )?this command can['’]t be checked before it runs|Command contains .+ that can['’]t be checked)[.!]?[ \t]*$/gimu;
  let at = -1;
  for (let match = notice.exec(text); match; match = notice.exec(text)) at = match.index;
  return at;
}

type TmuxPermissionPane = {
  sessionId: string; projectRoot: string; text: string;
  cwd?: string; currentCwd?: () => Promise<string>;
  capture: () => Promise<string>; alive: () => Promise<boolean>;
  send: (keys: string[]) => Promise<void>;
};

/** Binds the prompt in `text` to its pane. Null when `text` shows no answerable prompt. */
export function tmuxPermissionPrompt(input: TmuxPermissionPane): ManagedPermissionPrompt | null {
  const prompt = parseTmuxPermission(input.text, input.projectRoot);
  if (!prompt) return null;
  const current = async () => {
    if (!await input.alive()) return false;
    if (input.currentCwd && await input.currentCwd() !== input.cwd) return false;
    if (parseTmuxPermission(await input.capture(), input.projectRoot)?.version !== prompt.version) return false;
    return !input.currentCwd || await input.currentCwd() === input.cwd;
  };
  return { sessionId: input.sessionId, projectRoot: input.projectRoot,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    text: prompt.text, version: prompt.version, decisions: Object.keys(prompt.keys) as PermissionDecision[],
    ...(prompt.labels ? { decisionLabels: prompt.labels } : {}),
    isCurrent: current,
    answer: async decision => {
      if (!await current()) throw new FailedRunError("harness_error", "Permission prompt changed before key delivery.");
      const keys = prompt.keys[decision];
      if (!keys?.length) throw new FailedRunError("harness_error", "Permission scope is not offered by the harness.");
      await input.send(keys);
      // Key submission is not acknowledgement. Wait for this prompt to leave.
      for (let attempt = 0; attempt < 20; attempt++) {
        if (!await input.alive()) {
          if (decision === "deny") return;
          throw new FailedRunError("harness_error", "Live permission process exited before acknowledging the grant.");
        }
        const tail = await input.capture();
        if (tail.trim()) {
          const next = parseTmuxPermission(tail, input.projectRoot);
          if (!next || next.identity !== prompt.identity) return;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new FailedRunError("harness_error", "Permission keys sent but the harness did not acknowledge them.");
    },
  };
}

export async function waitForTmuxPermission(input: TmuxPermissionPane): Promise<boolean> {
  const prompt = tmuxPermissionPrompt(input);
  return prompt ? requestManagedPermission(prompt) : false;
}
