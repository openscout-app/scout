import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

import { safeSingleCommandWords } from "./continuation/rules.js";
import { shellSegments } from "./continuation/shell.js";

/**
 * Antigravity CLI permission rules loaded from `~/.gemini/antigravity-cli/settings.json`
 * (and optional project-level `.gemini/settings.json`).
 *
 * Antigravity evaluates its `PreToolUse` hook before consulting its own
 * `permissions.{allow,ask,deny}` lists. Checking those lists here lets Scout
 * stay out of the way (`escalate: false`) for calls Antigravity would already
 * allow natively without prompting the operator.
 */
export type AntigravityPermissionRules = {
  allow: string[];
  ask: string[];
  deny: string[];
};

export const EMPTY_ANTIGRAVITY_PERMISSION_RULES: Readonly<AntigravityPermissionRules> = Object.freeze({
  allow: [],
  ask: [],
  deny: [],
});

const MAX_SETTINGS_BYTES = 1024 * 1024;
const VALID_ACTION = /^[a-z][a-z0-9_.-]*$/u;
// eslint-disable-next-line no-control-regex -- reject control bytes inside rule targets
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

/**
 * Wrapper and eval binaries for which Antigravity disables prefix generalization
 * (requiring an exact command match rather than prefix matching).
 */
const PREFIX_DISABLED_WRAPPERS = new Set([
  "env",
  "sudo",
  "su",
  "doas",
  "pkexec",
  "timeout",
  "xargs",
  "eval",
  "exec",
  "nohup",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
]);

export function defaultAntigravityPermissionSettingsPaths(options: {
  home?: string;
  cwd?: string | null;
  workspacePaths?: readonly string[];
} = {}): string[] {
  const home = options.home ?? homedir();
  const candidates: string[] = [
    join(home, ".gemini", "config", "config.json"),
    join(home, ".gemini", "antigravity-cli", "settings.json"),
    join(home, ".gemini", "settings.json"),
  ];
  const seen = new Set(candidates.map((candidate) => resolve(candidate)));
  const roots = new Set<string>();
  for (const root of [...(options.workspacePaths ?? []), ...(options.cwd ? [options.cwd] : [])]) {
    if (typeof root === "string" && root.trim()) {
      roots.add(resolve(root.trim()));
    }
  }
  for (const root of roots) {
    const projectSettings = join(root, ".gemini", "settings.json");
    const resolved = resolve(projectSettings);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      candidates.push(projectSettings);
    }
  }
  return candidates;
}

function extractStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function readOneSettingsFile(filePath: string): AntigravityPermissionRules {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SETTINGS_BYTES) {
      return { allow: [], ask: [], deny: [] };
    }
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { allow: [], ask: [], deny: [] };
    }
    const settings = parsed as { permissions?: unknown; userSettings?: { globalPermissionGrants?: unknown } };
    // Both schemas can coexist during migration. An empty or partial set of
    // global grants must never hide a local ask or deny.
    const rules: AntigravityPermissionRules = { allow: [], ask: [], deny: [] };
    for (const source of [settings.permissions, settings.userSettings?.globalPermissionGrants]) {
      if (!source || typeof source !== "object" || Array.isArray(source)) continue;
      const bucket = source as Record<string, unknown>;
      for (const key of ["allow", "ask", "deny"] as const) {
        rules[key].push(...extractStringList(bucket[key]));
      }
    }
    return rules;
  } catch {
    return { allow: [], ask: [], deny: [] };
  }
}

/**
 * Loads and merges Antigravity permission rules across one or more settings files.
 * Missing, unreadable, symlinked, or malformed files degrade gracefully to empty lists.
 */
export function readAntigravityPermissionRulesFromPaths(paths: readonly string[]): AntigravityPermissionRules {
  const allow: string[] = [];
  const ask: string[] = [];
  const deny: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of paths) {
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    const resolved = resolve(rawPath.trim());
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const rules = readOneSettingsFile(resolved);
    for (const rule of rules.allow) if (!allow.includes(rule)) allow.push(rule);
    for (const rule of rules.ask) if (!ask.includes(rule)) ask.push(rule);
    for (const rule of rules.deny) if (!deny.includes(rule)) deny.push(rule);
  }
  return { allow, ask, deny };
}

type ParsedAntigravityRule = {
  action: string;
  target: string | null;
};

export function parseAntigravityPermissionRule(raw: unknown): ParsedAntigravityRule | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1_000 || CONTROL_CHARS.test(trimmed)) return null;
  if (trimmed === "*") return { action: "*", target: null };
  const open = trimmed.indexOf("(");
  if (open === -1) {
    const action = trimmed.toLowerCase();
    return VALID_ACTION.test(action) ? { action, target: null } : null;
  }
  if (!trimmed.endsWith(")")) return null;
  const action = trimmed.slice(0, open).trim().toLowerCase();
  const target = trimmed.slice(open + 1, -1).trim();
  if (!VALID_ACTION.test(action) || !target) return null;
  return { action, target };
}

function stringField(args: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function wordsMatchPrefix(commandWords: readonly string[], patternWords: readonly string[], matchBasename: boolean): boolean {
  if (!patternWords.length || commandWords.length < patternWords.length) return false;
  for (let i = 0; i < patternWords.length; i++) {
    const expected = patternWords[i]!;
    const actual = commandWords[i]!;
    if (i === 0 && matchBasename) {
      if (actual !== expected && basename(actual) !== expected) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function commandRuleMatches(target: string | null, rawCommand: string, mode: "allow" | "restrict"): boolean {
  const command = rawCommand.trim();
  if (!command) return false;

  if (target === null || target === "*" || target === "**") {
    if (mode === "restrict") return true;
    const words = safeSingleCommandWords(command);
    if (!words || !words.length) return false;
    return !PREFIX_DISABLED_WRAPPERS.has(basename(words[0]!).toLowerCase());
  }

  const trimmedTarget = target.trim();
  if (command === trimmedTarget) return true;

  const prefixText = trimmedTarget.replace(/(?::\*|\s+\*)$/u, "").trim();
  if (!prefixText) return false;

  const patternWords = safeSingleCommandWords(prefixText);
  if (!patternWords || !patternWords.length) {
    return false;
  }

  if (mode === "allow") {
    const commandWords = safeSingleCommandWords(command);
    if (!commandWords || !commandWords.length) return false;
    const firstBin = basename(commandWords[0]!).toLowerCase();
    if (PREFIX_DISABLED_WRAPPERS.has(firstBin)) return false;
    return wordsMatchPrefix(commandWords, patternWords, isAbsolute(commandWords[0]!));
  }

  // In restrict mode (deny / ask), match both single commands and individual
  // segments inside compound commands so `git status && sudo rm -rf /` still
  // triggers `command(sudo)` or `command(rm -rf)`.
  const single = safeSingleCommandWords(command);
  if (single && wordsMatchPrefix(single, patternWords, true)) return true;
  for (const segment of shellSegments(command)) {
    if (wordsMatchPrefix(segment.raw, patternWords, true)) return true;
    if (wordsMatchPrefix(segment.words, patternWords, true)) return true;
  }
  return false;
}

function expandHome(rawPath: string, home: string): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return `${home}${rawPath.slice(1)}`;
  return rawPath;
}

function pathGlobRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+?^${}()|[\]\\]/gu, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "u");
}

function fileRuleMatches(
  target: string | null,
  rawPath: string,
  options: { cwd?: string | null; home?: string },
): boolean {
  const pathText = rawPath.trim();
  if (!pathText) return false;
  if (target === null || target === "*" || target === "**") return true;

  const home = options.home ?? homedir();
  const baseDir = options.cwd?.trim() || home;
  const expandedPath = expandHome(pathText, home);
  const resolvedPath = isAbsolute(expandedPath) ? resolve(expandedPath) : resolve(baseDir, expandedPath);

  const expandedTarget = expandHome(target.trim(), home);
  if (/[*?]/u.test(expandedTarget)) {
    const globBase = isAbsolute(expandedTarget) ? resolve(expandedTarget) : resolve(baseDir, expandedTarget);
    return pathGlobRegExp(globBase).test(resolvedPath);
  }

  const resolvedTarget = isAbsolute(expandedTarget) ? resolve(expandedTarget) : resolve(baseDir, expandedTarget);
  if (resolvedTarget === "/") return resolvedPath.startsWith("/");
  return resolvedPath === resolvedTarget || resolvedPath.startsWith(`${resolvedTarget}/`);
}

function antigravityRuleMatchesCall(
  rawRule: string,
  toolName: string,
  args: Record<string, unknown>,
  mode: "allow" | "restrict",
  options: { cwd?: string | null; home?: string } = {},
): boolean {
  const parsed = parseAntigravityPermissionRule(rawRule);
  if (!parsed) return false;
  const normalizedTool = toolName.trim().toLowerCase();

  if (normalizedTool === "run_command" || normalizedTool === "shell_exec") {
    if (
      parsed.action !== "*"
      && parsed.action !== "command"
      && parsed.action !== "run_command"
      && parsed.action !== "shell_exec"
    ) {
      return false;
    }
    const command = stringField(args, ["CommandLine", "command"]);
    return command ? commandRuleMatches(parsed.target, command, mode) : false;
  }

  if (normalizedTool === "write_file" || normalizedTool === "edit_file") {
    const actionMatches = parsed.action === "*"
      || parsed.action === normalizedTool
      || (normalizedTool === "edit_file" && parsed.action === "write_file");
    if (!actionMatches) return false;
    const rawPath = stringField(args, ["Path", "file_path", "TargetFile", "path"]);
    return rawPath ? fileRuleMatches(parsed.target, rawPath, options) : false;
  }

  if (normalizedTool === "read_file" || normalizedTool === "view_file") {
    if (parsed.action !== "*" && parsed.action !== "read_file" && parsed.action !== "view_file") {
      return false;
    }
    const rawPath = stringField(args, ["Path", "file_path", "TargetFile", "path"]);
    return rawPath ? fileRuleMatches(parsed.target, rawPath, options) : false;
  }

  if (parsed.action === "*" || parsed.action === normalizedTool) {
    return parsed.target === null || parsed.target === "*";
  }

  return false;
}

export function isRestrictedByAntigravityPermissionRules(
  toolName: string,
  args: Record<string, unknown>,
  rules: AntigravityPermissionRules,
  options: { cwd?: string | null; home?: string } = {},
): boolean {
  return [...rules.deny, ...rules.ask].some((rule) => antigravityRuleMatchesCall(rule, toolName, args, "restrict", options));
}

/**
 * Returns true when Antigravity's own permission rules already allow this tool
 * call without prompting the operator (matched by `permissions.allow` and not
 * matched by `permissions.deny` or `permissions.ask`).
 */
export function isAllowedByAntigravityPermissionRules(
  toolName: string,
  args: Record<string, unknown>,
  rules: AntigravityPermissionRules,
  options: { cwd?: string | null; home?: string } = {},
): boolean {
  if (!rules.allow.length) return false;
  if (isRestrictedByAntigravityPermissionRules(toolName, args, rules, options)) {
    return false;
  }
  return rules.allow.some((rule) => antigravityRuleMatchesCall(rule, toolName, args, "allow", options));
}
