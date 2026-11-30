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

export function parseTmuxPermission(text: string, projectRoot?: string): ParsedTmuxPermission | null {
  const antigravity = parseAntigravityTmuxPermission(stripTerminalControls(text).replaceAll("\r", "").trimEnd(), projectRoot);
  if (antigravity) return antigravity;
  let clean = stripTerminalControls(text).trim();
  const latestTrust = clean.lastIndexOf("Accessing workspace:");
  const latestTool = clean.lastIndexOf("Do you want to proceed?");
  if (latestTrust > latestTool && /Yes,\s*I\s*trust\s*this\s*folder/i.test(clean.slice(latestTrust))) {
    const start = clean.lastIndexOf("Accessing workspace:");
    const end = clean.indexOf("Esc to cancel", start);
    if (start < 0 || end < 0 || /[❯⏺●]/.test(clean.slice(end + "Esc to cancel".length))) return null;
    clean = clean.slice(start, end + "Esc to cancel".length).trim();
  } else {
    const question = clean.lastIndexOf("Do you want to proceed?");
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
    const end = clean.indexOf("Esc to cancel", question);
    if (start >= 0 && end >= 0) clean = clean.slice(start, end + "Esc to cancel".length).trim();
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

/** Where the last line made only of a horizontal rule (a dialog's top border) starts in `text`; -1 when there is none. */
function lastRuleLine(text: string): number {
  const rule = /^[ \t]*─{20,}[ \t]*$/gmu;
  let at = -1;
  for (let match = rule.exec(text); match; match = rule.exec(text)) at = match.index;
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
