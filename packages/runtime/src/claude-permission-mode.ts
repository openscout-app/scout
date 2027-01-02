/**
 * The permission mode Scout starts Claude Code with.
 *
 * Two rules. A grant may raise the mode the operator configured for Claude, and
 * never lowers it: with no grant that outranks it, Scout passes no flag and
 * Claude starts as it would without Scout. A policy `ceiling` is the one thing
 * that lowers it, because the operator or their team wrote it to do that.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  continuationPermissionScopes,
  loadContinuationPolicy,
  projectScopesInside,
  resolveContinuationGrant,
  turboEnabled,
  type ContinuationPolicyFile,
} from "./continuation/grants.js";
import { claudePermissionFloor, continuationLevelRank, type ContinuationLevel } from "./continuation/policy.js";
import { parsePermissionRule } from "./continuation/rules.js";
import { resolveGitCheckout } from "./git-checkout.js";

/* ── what the operator configured ──────────────────────────────────────── */

/** How much each mode lets through unasked. `plan` and `dontAsk` approve no more than `default` does. */
const MODE_RANK: Readonly<Record<string, number>> = {
  default: 0, manual: 0, plan: 0, dontAsk: 0, acceptEdits: 1, auto: 2, bypassPermissions: 3,
};

/** A mode this Scout does not know ranks highest, so a grant never replaces it. */
function modeRank(mode: string): number {
  return MODE_RANK[mode] ?? 4;
}

function readDefaultMode(settings: string): string | null {
  try {
    const parsed = JSON.parse(settings) as { permissions?: { defaultMode?: unknown } } | null;
    const mode = parsed?.permissions?.defaultMode;
    return typeof mode === "string" && mode.trim() ? mode.trim() : null;
  } catch {
    return null;
  }
}

function readSettingsMode(path: string): string | null {
  try {
    return readDefaultMode(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** The last value of `--name value` or `--name=value`. */
function optionValue(args: readonly string[], name: string): string | undefined {
  let value: string | undefined;
  args.forEach((arg, index) => {
    if (arg === name) value = args[index + 1];
    else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
  });
  return value;
}

const MANAGED_SETTINGS = process.platform === "darwin"
  ? "/Library/Application Support/ClaudeCode/managed-settings.json"
  : "/etc/claude-code/managed-settings.json";

/**
 * The mode Claude would start in without Scout: `permissions.defaultMode` from
 * the first settings source that sets it, in Claude Code's own order. Null when
 * none does. Claude ignores `auto` and `bypassPermissions` in a project's
 * settings files, so they do not count there either.
 */
export function configuredClaudePermissionMode(
  projectPath: string,
  launchArgs: readonly string[] = [],
  options: { env?: NodeJS.ProcessEnv; managedSettingsPath?: string } = {},
): string | null {
  const env = options.env ?? process.env;
  const managed = readSettingsMode(options.managedSettingsPath ?? MANAGED_SETTINGS);
  if (managed) return managed;

  const inline = optionValue(launchArgs, "--settings")?.trim();
  if (inline) {
    const mode = inline.startsWith("{") ? readDefaultMode(inline) : readSettingsMode(resolve(projectPath, inline));
    if (mode) return mode;
  }

  const named = optionValue(launchArgs, "--setting-sources")?.split(",").map((source) => source.trim());
  const reads = (source: string) => !named || named.includes(source);
  const project = resolve(projectPath);
  // In a linked worktree Claude takes `settings.local.json` from the main checkout.
  const checkout = resolveGitCheckout(project);
  const projectFiles = [
    ...(reads("local") ? [project, checkout?.repoRoot].map((root) => root && join(root, ".claude", "settings.local.json")) : []),
    ...(reads("project") ? [join(project, ".claude", "settings.json")] : []),
  ];
  for (const file of projectFiles) {
    const mode = file ? readSettingsMode(file) : null;
    if (mode && mode !== "auto" && mode !== "bypassPermissions") return mode;
  }

  const home = env.CLAUDE_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".claude");
  return reads("user") ? readSettingsMode(join(home, "settings.json")) : null;
}

/* ── the mode a launch asks for ────────────────────────────────────────── */

/** The mode the launch args themselves ask for, or null when they name none. */
function requestedMode(launchArgs: readonly string[]): string | null {
  if (launchArgs.includes("--dangerously-skip-permissions")) return "bypassPermissions";
  return optionValue(launchArgs, "--permission-mode")?.trim() || null;
}

/** The launch args without anything that sets a permission mode or offers `bypassPermissions` later. */
function withoutPermissionMode(launchArgs: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < launchArgs.length; index++) {
    const arg = launchArgs[index]!;
    if (arg === "--permission-mode") index++;
    else if (!arg.startsWith("--permission-mode=") && arg !== "--dangerously-skip-permissions" && arg !== "--allow-dangerously-skip-permissions") kept.push(arg);
  }
  return kept;
}

/* ── the floor a grant sets ────────────────────────────────────────────── */

/** Read-only tools: an `ask` rule on them never governs edits or commands. */
const CLAUDE_READ_ONLY_TOOLS = new Set(["Read", "Glob", "Grep", "LS"]);

function pathsOverlap(a: string, b: string): boolean {
  const down = relative(a, b);
  const up = relative(b, a);
  const inside = (rel: string) => rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
  return inside(down) || inside(up);
}

/**
 * Whether a rule's path specifier can reach anything under `projectRoot`.
 * Only absolute forms (`//abs`, `~/home`) point somewhere fixed; relative and
 * unscoped rules, and non-path specifiers such as Bash commands, apply in
 * every project.
 */
function ruleReachesProject(tool: string, pattern: string | null, projectRoot: string): boolean {
  if (pattern === null || tool === "Bash") return true;
  let absolute: string;
  if (pattern.startsWith("//")) absolute = pattern.slice(1);
  else if (pattern.startsWith("~/")) absolute = `${homedir()}/${pattern.slice(2)}`;
  else return true;
  const glob = absolute.search(/[*?[{]/);
  const literal = glob === -1 ? absolute : absolute.slice(0, glob);
  const prefix = glob === -1 ? literal : literal.slice(0, literal.lastIndexOf("/") + 1) || "/";
  return pathsOverlap(resolve(projectRoot), resolve(prefix));
}

/**
 * Whether one explicit operator deny/ask rule rules out `floor` for a launch in
 * `projectRoot`. `acceptEdits` skips Claude's PermissionRequest hook for Edit,
 * Write, and filesystem Bash commands (mv, cp, mkdir, rm, ...), so only those
 * tools count for it. `auto` lets Claude approve any tool, so every rule counts
 * except an `ask` on a read-only tool. A path-scoped rule that points at a
 * folder outside `projectRoot` (a sibling worktree) never counts.
 */
function ruleBlocksFloor(raw: string, list: "deny" | "ask", floor: "acceptEdits" | "auto", projectRoot: string): boolean {
  const parsed = parsePermissionRule(raw);
  if (!parsed) return false;
  if (floor === "acceptEdits") {
    if (parsed.tool !== "Edit" && parsed.tool !== "Write" && parsed.tool !== "Bash") return false;
  } else if (list === "ask" && CLAUDE_READ_ONLY_TOOLS.has(parsed.tool)) {
    return false;
  }
  return ruleReachesProject(parsed.tool, parsed.pattern, projectRoot);
}

function rulesBlockFloor(
  rules: Partial<{ deny: string[]; ask: string[] }> | undefined,
  floor: "acceptEdits" | "auto",
  projectRoot: string,
): boolean {
  return (rules?.deny ?? []).some((raw) => ruleBlocksFloor(raw, "deny", floor, projectRoot))
    || (rules?.ask ?? []).some((raw) => ruleBlocksFloor(raw, "ask", floor, projectRoot));
}

function hasStricterOperatorRulesForFloor(
  policy: ContinuationPolicyFile,
  grantSource: string,
  floor: "acceptEdits" | "auto",
  projectRoot: string,
): boolean {
  if (rulesBlockFloor(policy.permissions, floor, projectRoot)) return true;
  // Every project scope that covers the launch counts, its repository's included.
  // A rule there may name the main checkout's path for what is a worktree's own file.
  return continuationPermissionScopes(policy, grantSource, "default", projectRoot)
    .filter((scope) => scope.scope.startsWith("project:"))
    .some((scope) => [projectRoot, ...(scope.locate?.(projectRoot, projectRoot).paths ?? [])]
      .some((root) => rulesBlockFloor(scope.rules, floor, root)));
}

/**
 * A stricter grant counts only inside the launch root itself. A grant on a
 * sibling worktree under the same ancestor grant never governs this launch.
 */
function hasStricterChildGrantForFloor(
  policy: ContinuationPolicyFile,
  projectPath: string,
  grantLevel: ContinuationLevel,
  floor: "acceptEdits" | "auto",
): boolean {
  const root = resolve(projectPath);
  const parentRank = continuationLevelRank(grantLevel);
  return projectScopesInside(policy, root).some((entry) =>
    (entry.level !== undefined && continuationLevelRank(entry.level) < parentRank)
    || rulesBlockFloor(entry.permissions, floor, root));
}

/**
 * The Claude floor for a resolved grant. Turbo (`defaultMode: "auto"`) lifts a
 * `workspace` grant to Claude's own `auto` mode; it never lifts `ask`, and
 * `silent` stays `bypassPermissions`, which the caller never injects.
 * A linked worktree under its repository's grant gets `acceptEdits` at most:
 * that mode stops at the working folder, while `auto` can pass a write to the
 * main checkout without Scout seeing it.
 */
function claudeLaunchFloor(policy: ContinuationPolicyFile, level: ContinuationLevel, inherited: boolean) {
  const floor = turboEnabled(policy) && level === "workspace" ? "auto" as const : claudePermissionFloor(level);
  return floor === "auto" && inherited ? "acceptEdits" as const : floor;
}

/**
 * Compiles an explicit project continuation grant into Claude Code's native
 * `--permission-mode` floor so routine in-workspace edits never stop at the TUI.
 * It only raises: a mode the operator configured for Claude that lets through
 * as much or more stays, and no flag is passed. Never overrides an explicit
 * caller flag, never bypasses explicit operator deny/ask rules or stricter
 * child project grants that reach `projectPath`, and never auto-enables
 * `bypassPermissions`.
 */
export function claudePermissionModeArgsForProject(
  projectPath: string,
  launchArgs: readonly string[],
  policy: ContinuationPolicyFile = loadContinuationPolicy(),
  configured: string | null = configuredClaudePermissionMode(projectPath, launchArgs),
): string[] {
  if (!projectPath.trim() || requestedMode(launchArgs) !== null) return [];
  const grant = resolveContinuationGrant(policy, {
    herdrSession: "",
    paneId: "",
    cwd: projectPath,
    foregroundCwd: projectPath,
  });
  const floor = claudeLaunchFloor(policy, grant.level, grant.worktree !== undefined);
  if (
    (floor === "acceptEdits" || floor === "auto")
    && modeRank(floor) > modeRank(configured ?? "default")
    && !hasStricterOperatorRulesForFloor(policy, grant.source, floor, projectPath)
    && !hasStricterChildGrantForFloor(policy, projectPath, grant.level, floor)
  ) {
    return ["--permission-mode", floor];
  }
  return [];
}

/* ── the policy ceiling ────────────────────────────────────────────────── */

/**
 * The launch args under the policy's ceiling. Without one, or at `silent`, they
 * are returned as they are. Otherwise Claude gets an explicit mode: the one it
 * would have started in, or the ceiling's when that is stricter. The flag has to
 * be explicit because the operator's own settings may set a higher mode.
 *
 * It caps the mode only. Tools allowed by name (`--allowedTools`, allow rules in
 * Claude's settings) still run unasked, and a person at the terminal can still
 * change the mode.
 */
export function capClaudePermissionMode(
  launchArgs: readonly string[],
  projectPath: string,
  policy: ContinuationPolicyFile = loadContinuationPolicy(),
  configured?: string | null,
): string[] {
  if (!policy.ceiling || policy.ceiling === "silent") return [...launchArgs];
  const limit = claudePermissionFloor(policy.ceiling);
  const mode = requestedMode(launchArgs)
    ?? (configured === undefined ? configuredClaudePermissionMode(projectPath, launchArgs) : configured)
    ?? "default";
  return [...withoutPermissionMode(launchArgs), "--permission-mode", modeRank(mode) <= modeRank(limit) ? mode : limit];
}

/** The launch args for Claude in a terminal: the grant's floor when it raises the mode, then the ceiling. */
export function claudeTerminalLaunchArgs(
  projectPath: string,
  launchArgs: readonly string[],
  policy: ContinuationPolicyFile = loadContinuationPolicy(),
  configured: string | null = configuredClaudePermissionMode(projectPath, launchArgs),
): string[] {
  const floor = claudePermissionModeArgsForProject(projectPath, launchArgs, policy, configured);
  return capClaudePermissionMode([...launchArgs, ...floor], projectPath, policy, configured);
}
