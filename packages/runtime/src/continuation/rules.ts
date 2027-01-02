/**
 * Permission rules in Claude Code's `Tool(pattern)` syntax, so a rule copies
 * straight between `continuation-policy.json` and `~/.claude/settings.json`.
 *
 *   "permissions": {
 *     "allow": ["Bash(bun test:*)", "Read(~/dev/app/**)", "mcp__scout__ask"],
 *     "ask":   ["Bash(git push:*)"],
 *     "deny":  ["Bash(rm -rf:*)", "Read(//**\/.env)"],
 *     "defaultMode": "default"
 *   }
 *
 * Precedence: deny, then ask, then allow, then the mode. A project grant may
 * carry its own lists; they join the file's lists for calls inside it.
 *
 * Scout ships no deny rule: only the operator refuses a call. Without an
 * explicit ask or allow list in the file, the built-in defaults apply. The ask
 * rules only tighten. The allow rules only name what the `auto` mode's risk
 * classes already pass: they never allow by themselves. `SAFETY_HOLD_RULES`
 * apply beside them, and keep a few calls from being approved automatically.
 */

import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { broadRoot, canonicalCommands, readFiles, shellSegments } from "./shell.js";

export const PERMISSION_LISTS = ["deny", "ask", "allow"] as const;
export type PermissionList = (typeof PERMISSION_LISTS)[number];

/** `default` asks for anything no rule covers. `auto` lets the risk classes decide. */
export type PermissionMode = "default" | "auto";

export type PermissionRuleSet = { allow: string[]; ask: string[]; deny: string[] };

/** The lists one scope contributes, and whether its allow rules are the built-in labels. */
export type PermissionRuleScope = {
  /** `policy` for the file's top level, `project:<path>` for a grant. */
  scope: string;
  rules: PermissionRuleSet;
  /** Lists taken from the built-in defaults because the file names none. */
  builtin: Partial<Record<PermissionList, boolean>>;
  /** Scout's own safety holds. Their ask rules stay in Turbo, and an operator allow that names one lifts it. */
  hold?: boolean;
  /**
   * The names a path goes by in this scope, and the scope's folder. Relative
   * patterns then start at the folder the rule was saved for, whichever
   * subfolder or linked worktree the call runs in. Without it they start at the
   * call's own directory.
   */
  locate?: (path: string, cwd: string) => { paths: readonly string[]; root: string };
};

export type PermissionRuleMatch = {
  list: PermissionList;
  rule: string;
  scope: string;
  /** A built-in rule. A built-in allow is a label for an `auto` judgement and never allows by itself. */
  builtin: boolean;
  /**
   * One of Scout's safety holds, not a rule the operator wrote. It gives way to
   * an operator allow that names its command family.
   */
  hold?: boolean;
  /** The safety holds this operator allow lifts. */
  overrides?: string[];
};

/** One tool call, in the harness-neutral shape the rules read. */
export type PermissionCall = {
  /** Claude Code's tool name: Bash, Read, Edit, Write, WebFetch, mcp__server__tool, … */
  tool: string;
  command?: string | null;
  path?: string | null;
  url?: string | null;
  /** The directory relative rules and paths resolve against. */
  root: string;
};

/**
 * Destructive and secret calls Scout never approves on its own, in any mode.
 * They hold the call for the operator. They never refuse it: a deny comes only
 * from a rule the operator wrote.
 */
export const SAFETY_HOLD_RULES: readonly string[] = Object.freeze([
  "Bash(rm -rf:*)",
  "Bash(rm -fr:*)",
  "Bash(git reset --hard:*)",
  "Bash(git push --force:*)",
  "Bash(git push * --force*)",
  "Bash(sudo:*)",
  "Read(//**/.env)",
  "Read(//**/.env.*)",
]);

/** The scope name Scout's own safety holds carry in verdicts and records. */
export const SAFETY_HOLD_SCOPE = "scout-safety";

/** Scout's safety holds as a rule scope. They apply whatever lists the policy file names. */
export function safetyHoldScope(): PermissionRuleScope {
  return { scope: SAFETY_HOLD_SCOPE, rules: { allow: [], ask: [...SAFETY_HOLD_RULES], deny: [] }, builtin: { ask: true }, hold: true };
}

/**
 * The defaults, from the permission watcher's study. Ask applies everywhere.
 * Allow names the build, test and read families the `auto` mode already passes
 * inside a grant. There is no default deny.
 */
export const DEFAULT_PERMISSION_RULES: Readonly<PermissionRuleSet> = Object.freeze({
  deny: [],
  ask: [
    "Bash(git push:*)",
    "Bash(gh pr create:*)",
    "Bash(gh pr merge:*)",
    "Bash(gh workflow run:*)",
    "Bash(gh run rerun:*)",
    "Bash(curl:*)",
  ],
  allow: [
    "Bash(bun test:*)",
    "Bash(bun run *build)",
    "Bash(bun run *test)",
    "Bash(bun run test:*)",
    "Bash(bun run *check)",
    "Bash(bun next build)",
    "Bash(bun --cwd * next build)",
    "Bash(bunx tsc:*)",
    "Bash(npm test:*)",
    "Bash(cargo test:*)",
    "Bash(cargo build:*)",
    "Bash(swift build:*)",
    "Bash(swift test:*)",
    "Bash(git status:*)",
    "Bash(git diff:*)",
    "Bash(git log:*)",
    "Bash(git show:*)",
    "Bash(gh pr view:*)",
    "Bash(gh pr diff:*)",
    "Bash(gh pr checks:*)",
    "Bash(gh pr list:*)",
    "Bash(gh run view:*)",
    "Bash(gh run list:*)",
    "Read",
    "Edit",
    "Write",
  ],
});

/**
 * Hosted CI triggers. They spend the operator's Actions minutes, so they ask
 * in every mode, Turbo included, whatever the operator's own ask list says.
 */
export const HOSTED_CI_ASK_RULES: readonly string[] = Object.freeze([
  "Bash(gh workflow run:*)",
  "Bash(gh run rerun:*)",
]);

/**
 * The scopes Turbo (`defaultMode: "auto"`) reads: allow everything except
 * disallows. Every deny stays. Asks the operator wrote stay. Scout's safety
 * holds stay. The built-in asks give way, except the hosted CI triggers, which
 * always ask.
 */
export function turboPermissionScopes(scopes: readonly PermissionRuleScope[]): PermissionRuleScope[] {
  const kept = scopes.map((scope) => scope.builtin.ask && !scope.hold ? { ...scope, rules: { ...scope.rules, ask: [] } } : scope);
  kept.push({ scope: "turbo", rules: { allow: [], ask: [...HOSTED_CI_ASK_RULES], deny: [] }, builtin: { ask: true } });
  return kept;
}

const RULE = /^([A-Za-z][\w-]*(?:__\*)?)(?:\(([^\n]*)\))?$/;
const MAX_RULE_CHARS = 500;
const MAX_RULES_PER_LIST = 500;

export type ParsedPermissionRule = { tool: string; pattern: string | null };

/** Parses one rule. Anything malformed is null and never matches. */
export function parsePermissionRule(raw: unknown): ParsedPermissionRule | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || value.length > MAX_RULE_CHARS) return null;
  const match = RULE.exec(value);
  if (!match) return null;
  const pattern = match[2];
  if (pattern !== undefined && !pattern.trim()) return null;
  return { tool: match[1]!, pattern: pattern === undefined || pattern.trim() === "*" ? null : pattern.trim() };
}

/** Keeps the well-formed rules of a list, in order, without duplicates. */
export function parsePermissionRuleList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rules: string[] = [];
  for (const entry of raw.slice(0, MAX_RULES_PER_LIST)) {
    if (!parsePermissionRule(entry)) continue;
    const value = (entry as string).trim();
    if (!rules.includes(value)) rules.push(value);
  }
  return rules;
}

export function normalizePermissionMode(raw: unknown): PermissionMode | undefined {
  if (raw === "default" || raw === "auto") return raw;
  return undefined;
}

/** Maps a harness's tool name to Claude Code's, which the rules use. */
export function permissionToolName(toolName: string): string {
  const value = toolName.trim();
  switch (value.toLowerCase()) {
    case "bash":
    case "run_command":
    case "shell_exec":
    case "shell":
      return "Bash";
    case "read":
    case "read_file":
    case "view_file":
    case "grep":
    case "glob":
      return "Read";
    case "edit":
    case "edit_file":
    case "multiedit":
    case "notebookedit":
      return "Edit";
    case "write":
    case "write_file":
      return "Write";
    case "webfetch":
      return "WebFetch";
    default:
      return value;
  }
}

/** True when the rule covers the call. */
export function permissionRuleMatches(rule: string, call: PermissionCall): boolean {
  const parsed = parsePermissionRule(rule);
  if (!parsed) return false;
  const tool = call.tool;
  if (parsed.tool.startsWith("mcp__")) return parsed.pattern === null && mcpMatches(parsed.tool, tool);
  // Edit rules cover every tool that edits a file, as in Claude Code.
  const toolMatches = parsed.tool === tool || (parsed.tool === "Edit" && tool === "Write");
  if (!toolMatches) return false;
  if (parsed.pattern === null) return true;
  switch (parsed.tool) {
    case "Bash":
      return typeof call.command === "string" && bashMatches(parsed.pattern, call.command);
    case "Read":
    case "Edit":
    case "Write":
      return typeof call.path === "string" && pathMatches(parsed.pattern, call.path, call.root);
    case "WebFetch":
      return typeof call.url === "string" && domainMatches(parsed.pattern, call.url);
    default:
      return false;
  }
}

/**
 * The rule that decides a call: any deny, then any ask, then any allow,
 * across every scope. Null means the mode decides. Among asks the operator's
 * come first, then Scout's safety holds, then the built-in defaults, so the
 * rule a verdict names is the one with the most say.
 */
export function matchPermissionRules(
  scopes: readonly PermissionRuleScope[],
  call: PermissionCall,
): PermissionRuleMatch | null {
  const subjects = ruleSubjects(call);
  const covers = (scope: PermissionRuleScope, list: PermissionList, rule: string): boolean => {
    // An allow rule never reads a command it cannot split safely.
    if (list === "allow" && call.tool === "Bash" && unsplittable(call.command)) return false;
    return (list === "allow" ? [call] : subjects).some((subject) => {
      if (!scope.locate || typeof subject.path !== "string") return permissionRuleMatches(rule, subject);
      // A deny or ask also keeps its reading from the call's own directory; an allow does not widen to it.
      if (list !== "allow" && permissionRuleMatches(rule, subject)) return true;
      const { paths, root } = scope.locate(subject.path, subject.root);
      return paths.some((path) => permissionRuleMatches(rule, { ...subject, path, root }));
    });
  };
  const matches = (list: PermissionList): PermissionRuleMatch[] => scopes.flatMap((scope) => scope.rules[list]
    .filter((rule) => covers(scope, list, rule))
    .map((rule) => ({
      list, rule, scope: scope.scope, builtin: scope.builtin[list] === true,
      ...(scope.hold && list === "ask" ? { hold: true } : {}),
    })));

  const deny = matches("deny")[0];
  if (deny) return deny;
  const asks = matches("ask");
  const written = asks.find((match) => !match.builtin);
  if (written) return written;
  // A safety hold gives way only to an allow the operator wrote that names
  // every held command family (see `namesHeldFamily`).
  const holds = asks.filter((match) => match.hold);
  const lifted = holds.length
    ? matches("allow").find((allow) => !allow.builtin && liftCovers(allow.rule, call)
      && holds.every((hold) => namesHeldFamily(allow.rule, hold.rule)))
    : undefined;
  if (holds.length && !lifted) return holds[0]!;
  const ask = asks.find((match) => !match.hold);
  if (ask) return ask;
  if (lifted) return { ...lifted, overrides: holds.map((hold) => hold.rule) };
  return matches("allow")[0] ?? null;
}

/** A rule as the record shows it: `allow Bash(rm -rf ./dist:*) (overrides Scout safety hold Bash(rm -rf:*))`. */
export function permissionRuleLabel(match: { list: string; rule: string; scope?: string; overrides?: readonly string[] }): string {
  if (match.scope === SAFETY_HOLD_SCOPE) return `Scout safety hold ${match.rule}`;
  const label = `${match.list} ${match.rule}`;
  return match.overrides?.length ? `${label} (overrides Scout safety hold ${match.overrides.join(", ")})` : label;
}

/** How much say a match has, in the order `matchPermissionRules` reads them: 0 for no match. */
export function permissionMatchRank(match: PermissionRuleMatch | null): number {
  if (!match) return 0;
  if (match.list === "deny") return 5;
  if (match.list === "ask") return match.hold ? 3 : match.builtin ? 2 : 4;
  return match.builtin ? 0 : 1;
}

/**
 * True when an operator's allow rule names the command family a safety hold
 * covers, so it may lift that hold for the calls it matches.
 *
 * - Bash: the allow's fixed text (everything before its first wildcard)
 *   starts with the hold's command and spells every fixed word of the hold,
 *   in order. `Bash(rm -rf ./dist:*)` names `Bash(rm -rf:*)`; `Bash(*)`,
 *   `Bash`, `Bash(rm:*)` do not, and `Bash(git push:*)` does not name
 *   `Bash(git push * --force*)`.
 * - Read/Edit/Write: the allow's last path segment starts with the hold's
 *   fixed file name. `Read(./.env.example)` names `Read(//**\/.env.*)`;
 *   `Read(**)` and `Read` do not.
 * - Any other tool: never.
 */
export function namesHeldFamily(allowRule: string, holdRule: string): boolean {
  const allow = parsePermissionRule(allowRule);
  const hold = parsePermissionRule(holdRule);
  if (!allow || !hold || allow.pattern === null || hold.pattern === null) return false;
  const sameTool = allow.tool === hold.tool || (hold.tool === "Edit" && allow.tool === "Write");
  if (!sameTool) return false;
  if (hold.tool === "Bash") {
    const fixed = (pattern: string) => pattern.replace(/:\*$/, "").split(/\s+/).filter(Boolean);
    let allowWords = fixedPrefix(allow.pattern.replace(/:\*$/, "")).split(/\s+/).filter(Boolean);
    const heldWords = fixed(hold.pattern).map((word) => word.split(/[*?]/)[0]!).filter(Boolean);
    // `sudo rm -rf ./dist` names the rm family too: a wrapper runs the words after it.
    while (allowWords.length > 1 && allowWords[0] !== heldWords[0] && /^(?:sudo|doas|env|nohup|time|exec|command)$/.test(allowWords[0]!)) allowWords = allowWords.slice(1);
    if (!heldWords.length || allowWords[0] !== heldWords[0]) return false;
    let at = 0;
    for (const word of heldWords) {
      while (at < allowWords.length && !allowWords[at]!.startsWith(word)) at++;
      if (at === allowWords.length) return false;
      at++;
    }
    return true;
  }
  if (hold.tool === "Read" || hold.tool === "Edit" || hold.tool === "Write") {
    const name = (pattern: string) => pattern.replace(/\/+$/, "").split("/").pop() ?? "";
    const heldName = fixedPrefix(name(hold.pattern));
    const allowName = name(allow.pattern);
    return heldName.length > 0 && fixedPrefix(allowName).startsWith(heldName);
  }
  return false;
}

/**
 * A lift reads its allow rule word for word: the call has exactly the rule's
 * words, a `*` stands for part of one word and never a space or a `/`, and
 * a trailing `:*` adds nothing. A lift never covers `/`, `~` or the home
 * folder, whatever the rule says.
 */
export function liftCovers(allowRule: string, call: PermissionCall): boolean {
  const parsed = parsePermissionRule(allowRule);
  if (!parsed || parsed.pattern === null) return false;
  if (parsed.tool !== "Bash") return permissionRuleMatches(allowRule, call);
  if (call.tool !== "Bash" || typeof call.command !== "string") return false;
  const segments = shellSegments(call.command);
  if (segments.length !== 1) return false;
  const want = parsed.pattern.replace(/:\*$/, "").trim().split(/\s+/);
  const forms = canonicalCommands(segments[0]!).map((form) => form.split(" "));
  return forms.some((words) => words.length === want.length
    && words.every((word, index) => wordGlob(want[index]!).test(word))
    && !words.slice(1).some((word) => !word.startsWith("-") && !liftableOperand(word, call.root)));
}

/**
 * An operand a lift may cover: no `.` or `..` segment past a leading `./`,
 * not `/`, `~`, `$HOME` or the home folder, and not the project root or a
 * folder above it. `./dist/..`, `.`, `..` and `../x` are never lifted.
 */
function liftableOperand(word: string, root: string): boolean {
  const trimmed = word.replace(/\/\*+$/, "") || "/";
  const segments = trimmed.replace(/^\.\//, "").split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return false;
  if (broadRoot(trimmed, root)) return false;
  const absolute = trimmed === "~" || trimmed.startsWith("~/") || /^\$\{?HOME\}?/.test(trimmed)
    ? resolve(homedir(), trimmed.replace(/^(?:~|\$\{?HOME\}?)\/?/, ""))
    : isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  const base = resolve(root);
  return absolute !== base && !base.startsWith(`${absolute}/`);
}

function wordGlob(pattern: string): RegExp {
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^\\s/]*");
  return new RegExp(`^${source}$`);
}

/** The text before a pattern's first wildcard. */
function fixedPrefix(pattern: string): string {
  const cut = pattern.search(/[*?]/);
  return (cut < 0 ? pattern : pattern.slice(0, cut)).trimEnd();
}

/**
 * The lists for one scope: each list the file names, or the default for a
 * list it leaves out. Built-in allow labels apply only where the mode is auto.
 */
export function permissionScope(
  scope: string,
  explicit: Partial<PermissionRuleSet> | undefined,
  inherit: { deny: boolean; ask: boolean; allow: boolean },
): PermissionRuleScope {
  const rules: PermissionRuleSet = { allow: [], ask: [], deny: [] };
  const builtin: Partial<Record<PermissionList, boolean>> = {};
  for (const list of PERMISSION_LISTS) {
    const named = explicit?.[list];
    if (named) rules[list] = [...named];
    else if (inherit[list]) {
      rules[list] = [...DEFAULT_PERMISSION_RULES[list]];
      builtin[list] = true;
    }
  }
  return { scope, rules, builtin };
}

/* ── matching ──────────────────────────────────────────────────────────── */

function mcpMatches(ruleTool: string, tool: string): boolean {
  if (ruleTool === tool) return true;
  // `mcp__server` covers every tool of that server; `mcp__server__*` as well.
  const server = ruleTool.endsWith("__*") ? ruleTool.slice(0, -3) : ruleTool;
  return server.split("__").length === 2 && tool.startsWith(`${server}__`);
}

/** Unquoted shell metacharacters that an allow rule or workspace classifier never reads past. */
const UNQUOTED_META = /[;&|<>`\n\r\\$#*?{}[\]!()]/;
/** Characters refused even inside double quotes so expansion or escaping never slips past. */
const DOUBLE_QUOTE_META = /[$`\\!\n\r]/;

/**
 * Tokenizes a single simple shell command when its quotes are strictly balanced
 * and free of chaining, redirects, globs, escapes, or substitutions.
 * Returns null for any compound, unclosed, or dynamic command.
 */
export function safeSingleCommandWords(command: string | null | undefined): string[] | null {
  if (typeof command !== "string") return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < trimmed.length; index++) {
    const char = trimmed[index]!;
    if (quote) {
      if (char === quote) {
        quote = null;
        continue;
      }
      if (quote === "'" && (char === "\n" || char === "\r")) return null;
      if (quote === '"' && DOUBLE_QUOTE_META.test(char)) return null;
      current += char;
      inWord = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (char === "\n" || char === "\r") return null;
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
      continue;
    }
    if (UNQUOTED_META.test(char)) return null;
    current += char;
    inWord = true;
  }
  if (quote !== null) return null;
  if (inWord) words.push(current);
  if (!words.length) return null;
  const segments = shellSegments(trimmed);
  if (segments.length !== 1 || segments[0]!.redirects.length > 0) return null;
  return words;
}

export function isSafeSingleCommand(command: string | null | undefined): boolean {
  return safeSingleCommandWords(command) !== null;
}

function unsplittable(command: string | null | undefined): boolean {
  return !isSafeSingleCommand(command);
}

/**
 * What deny and ask rules read: the call, then each simple command in it
 * (split with quotes honoured, wrappers like `env`, `nohup`, `bash -c`
 * unwrapped, flags in a fixed spelling), and the files a command reads as a
 * Read, so `cat .env` meets `Read(//**\/.env)`.
 */
function ruleSubjects(call: PermissionCall): PermissionCall[] {
  if (call.tool !== "Bash" || typeof call.command !== "string") return [call];
  const subjects: PermissionCall[] = [call];
  for (const segment of shellSegments(call.command)) {
    for (const command of canonicalCommands(segment)) subjects.push({ ...call, command });
    for (const path of readFiles(segment)) subjects.push({ tool: "Read", path, root: call.root });
  }
  return subjects;
}

function bashMatches(pattern: string, rawCommand: string): boolean {
  const command = rawCommand.trim().replace(/\s+/g, " ");
  const home = homedir();
  const forms = new Set([command, command.split(`${home}/`).join("~/")]);
  const legacy = pattern.endsWith(":*") ? pattern.slice(0, -2).trim() : null;
  for (const text of forms) {
    if (legacy !== null) {
      if (text === legacy || text.startsWith(`${legacy} `)) return true;
      continue;
    }
    // `cmd *` also covers a bare `cmd`, as `cmd:*` does.
    if (pattern.endsWith(" *") && text === pattern.slice(0, -2).trim()) return true;
    if (globRegExp(pattern.replace(/\s+/g, " "), false).test(text)) return true;
  }
  return false;
}

/**
 * Claude Code's path forms: `~/p` is under the home folder, `//p` is the
 * absolute `/p`, `/p` and `p` are under the scope's root. A pattern with no
 * slash matches that name at any depth, as in gitignore.
 */
function pathMatches(pattern: string, rawPath: string, root: string): boolean {
  const home = homedir();
  const target = resolve(rawPath.startsWith("~/") ? `${home}${rawPath.slice(1)}` : isAbsolute(rawPath) ? rawPath : resolve(root, rawPath));
  let absolute: string;
  if (pattern.startsWith("~/")) absolute = `${home}/${pattern.slice(2)}`;
  else if (pattern.startsWith("//")) absolute = pattern.slice(1);
  else if (pattern.startsWith("/")) absolute = `${resolve(root)}${pattern}`;
  else if (!pattern.replace(/\/$/, "").includes("/")) absolute = `${resolve(root)}/**/${pattern}`;
  else absolute = `${resolve(root)}/${pattern.replace(/^\.\//, "")}`;
  if (absolute.endsWith("/")) absolute = `${absolute}**`;
  return globRegExp(absolute, true).test(target);
}

function domainMatches(pattern: string, url: string): boolean {
  if (!pattern.startsWith("domain:")) return false;
  const want = pattern.slice("domain:".length).trim().toLowerCase();
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === want || host.endsWith(`.${want}`);
  } catch {
    return false;
  }
}

/** `*` is any text (in a path, within one segment); `**` crosses segments; `?` is one character in a path. */
function globRegExp(pattern: string, path: boolean): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "*") {
      if (path && pattern[index + 1] === "*") {
        index++;
        if (pattern[index + 1] === "/") {
          index++;
          source += "(?:.*/)?";
        } else source += ".*";
      } else source += path ? "[^/]*" : ".*";
    } else if (char === "?" && path) source += "[^/]";
    else source += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "s");
}
