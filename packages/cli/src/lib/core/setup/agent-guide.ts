import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LOCAL_FEEDBACK_GUIDE } from "../../shared/issue-feedback.ts";

/**
 * The project's AGENTS.md block: a few lines every harness reads at session
 * start, pointing at Scout's own help instead of copying it, so it never goes
 * stale. Added only when the operator runs `scout setup agents-md`, once, and
 * removable with `--remove`. Never written to a home-level file.
 */
export const SCOUT_BLOCK_BEGIN = "<!-- scout:begin -->";
export const SCOUT_BLOCK_END = "<!-- scout:end -->";

export const SCOUT_BLOCK_BODY = [
  "## Scout",
  "",
  "- Ask an agent, launch profile (`opus`, `fable`, `kimi`, `grok`), repo (`--project` + `--harness`), or mesh host (`--on <host>`): `scout ask` (MCP `ask`, supports `promptFile` / `--prompt-file` for long briefs). Answer with `scout reply --ref <task>` (a harness final turn is already an answer); use `--fyi` only for news.",
  "- Scout Swarms: for one agent, use `scout ask` (MCP `ask`); for coordinated multi-agent work, use `scout work --swarm` (MCP `work_start`) with `panel`, `relay`, `bakeoff`, `pool`, or `sweep` (preview with `--dry-run` / `dryRun: true`); read `scout-swarm/SKILL.md`.",
  "- Where's my stuff (\"where did we discuss X?\", \"catch me up on Y\"): Scout indexes native Claude, Codex, Kimi and Antigravity sessions in place across hosts. Search first, never grep raw logs: `scout search query \"<topic>\"` (MCP `session_search`; warm once with `scout search index --days 3`), peek with `scout radar --all-hosts` / `scout peek <session>` (MCP `session_radar` / `session_peek`), resume with `scout ask --to session:<id>`.",
  "- Another machine: `scout ask --on <host> --project <path on that host> --harness <claude|codex>`; `scout hosts` lists machines. Don't ssh in to launch agents.",
  "- Long waits (>90s): run `scout wait <id> --timeout 1800` in the background for zero-polling reactive wakeup (or MCP `wait` for short waits).",
  LOCAL_FEEDBACK_GUIDE,
  "- Visuals & real browsers/apps: `scout show <path...>` (MCP `show`; guide at `http://127.0.0.1:43120/show/agent.md`); real browsers & macOS apps via `scout browser` / `scua_browser_*` / `scua_drive_*` / `scua_wm_*`.",
  "- Skill index (when your host hides `SKILL.md` descriptions): `scout/SKILL.md` (routing, profiles, replies, waits), `scout-swarm/SKILL.md` (multi-agent swarms & boards), `scout-computer/SKILL.md` (real browsers & macOS apps), `scout-deck/SKILL.md` (slides), `scout-skills/SKILL.md` (catalog). Syntax: `scout ask --help`; remove with `scout setup agents-md --remove`.",
].join("\n");

export function scoutBlock(): string {
  return `${SCOUT_BLOCK_BEGIN}\n${SCOUT_BLOCK_BODY}\n${SCOUT_BLOCK_END}`;
}

/**
 * Add or refresh the block; text outside the markers is never touched. A new
 * block is appended as exactly "\n<block>\n" (just "<block>\n" in an empty
 * file), so removing it can take back exactly those bytes.
 */
export function applyScoutBlock(text: string): { text: string; change: "added" | "updated" | "unchanged" } {
  const block = scoutBlock();
  const span = blockSpan(text);
  if (span) {
    const next = text.slice(0, span.start) + block + text.slice(span.end);
    return { text: next, change: next === text ? "unchanged" : "updated" };
  }
  return { text: text ? `${text}\n${block}\n` : `${block}\n`, change: "added" };
}

function blockSpan(text: string): { start: number; end: number } | null {
  const start = text.indexOf(SCOUT_BLOCK_BEGIN);
  const endMarker = start < 0 ? -1 : text.indexOf(SCOUT_BLOCK_END, start);
  return start < 0 || endMarker < 0 ? null : { start, end: endMarker + SCOUT_BLOCK_END.length };
}

/** Remove the block plus the one newline on each side that adding brought; every other byte stays. */
export function removeScoutBlock(text: string): { text: string; change: "removed" | "absent" } {
  const span = blockSpan(text);
  if (!span) return { text, change: "absent" };
  let before = text.slice(0, span.start);
  let after = text.slice(span.end);
  if (before.endsWith("\n")) before = before.slice(0, -1);
  if (after.startsWith("\n")) after = after.slice(1);
  return { text: before + after, change: "removed" };
}

function gitRoot(start: string): string | null {
  let current = resolve(start);
  while (true) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** lstat without following links: a dangling symlink still counts as an entry. */
function pathEntry(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

export type AgentGuideResult = {
  path: string;
  change: "added" | "updated" | "unchanged" | "removed" | "absent";
  dryRun: boolean;
  /** The file's text after the change (or as it would be, on a dry run). */
  preview: string;
};

export function runAgentGuide(options: {
  directory: string;
  remove?: boolean;
  dryRun?: boolean;
  homeDirectory?: string;
}): AgentGuideResult {
  const root = gitRoot(options.directory) ?? resolve(options.directory);
  const home = resolve(options.homeDirectory ?? homedir());
  if (root === home) {
    throw new Error(`refusing to edit ${join(root, "AGENTS.md")}: that is a home-level file read by every project. Run this inside a project.`);
  }
  const path = join(root, "AGENTS.md");
  // A symlinked AGENTS.md can point anywhere, including a home-level file;
  // only a regular file inside the project is edited.
  const entry = pathEntry(path);
  if (entry && !entry.isFile()) {
    throw new Error(`refusing to edit ${path}: it is a symlink or not a regular file. Add the block to the file it points at by hand, or replace the link with a file.`);
  }
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const outcome = options.remove ? removeScoutBlock(current) : applyScoutBlock(current);
  const changed = outcome.change === "added" || outcome.change === "updated" || outcome.change === "removed";
  if (changed && !options.dryRun) writeFileSync(path, outcome.text);
  return { path, change: outcome.change, dryRun: Boolean(options.dryRun), preview: outcome.text };
}

/**
 * Add, refresh, or remove the managed Scout block inside Codex's global
 * `~/.codex/AGENTS.md` so Codex sessions always see Scout's capabilities and
 * skill-name index even when Codex strips `SKILL.md` descriptions.
 */
export function runCodexAgentGuide(options: {
  homeDirectory?: string;
  remove?: boolean;
  dryRun?: boolean;
} = {}): AgentGuideResult {
  const home = resolve(options.homeDirectory ?? homedir());
  const codexDir = join(home, ".codex");
  const path = join(codexDir, "AGENTS.md");
  const dirEntry = pathEntry(codexDir);
  if (dirEntry && !dirEntry.isDirectory()) {
    throw new Error(`refusing to edit ${path}: ${codexDir} is a symlink or not a directory.`);
  }
  const fileEntry = pathEntry(path);
  if (fileEntry && !fileEntry.isFile()) {
    throw new Error(`refusing to edit ${path}: it is a symlink or not a regular file.`);
  }
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const outcome = options.remove ? removeScoutBlock(current) : applyScoutBlock(current);
  const changed = outcome.change === "added" || outcome.change === "updated" || outcome.change === "removed";
  if (changed && !options.dryRun) {
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(path, outcome.text);
  }
  return { path, change: outcome.change, dryRun: Boolean(options.dryRun), preview: outcome.text };
}

/**
 * Read-only Scout MCP tools a harness can allow without a prompt. Everything
 * that sends or starts work (`ask`, `reply`, …) is left to the
 * harness's normal approval on purpose.
 */
export const SCOUT_READ_ONLY_TOOLS = [
  "connection_status",
  "hub_status",
  "hub_hooks_preview",
  "whoami",
  "search",
  "host_list",
  "agent_search",
  "agent_resolve",
  "flight_get",
  "wait",
  "scua_status",
  "scua_drive_status",
  "scua_windows",
  "scua_wm_windows",
  "scua_browser_status",
] as const;

export function claudeAllowList(serverName = "scout"): string[] {
  return SCOUT_READ_ONLY_TOOLS.map((tool) => `mcp__${serverName}__${tool}`);
}
