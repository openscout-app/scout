import { SCOUT_COMMAND_GRAMMAR, type ScoutCommandGrammar } from "./registry-grammar.ts";
export type ScoutCommandRegistration = {
  name: string;
  hidden?: boolean;
  grammar?: ScoutCommandGrammar;
  summary: string;
  status?: "stable" | "deprecated";
  canonicalName?: string;
  deprecationMessage?: string;
  /** Provided by an installed extension (`scout-<name>`), not built in. `install` says how to get it. */
  provider?: "extension";
  install?: string;
};

const DEV_EXTENSION_INSTALL = "Install the dev extension from a Scout checkout: bun run --cwd packages/dev-extension build && scout extensions install dev \"$PWD/packages/dev-extension/dist/dev\".";

export const SCOUT_COMMANDS: ScoutCommandRegistration[] = [
  { name: "completion", summary: "Generate zsh, bash or fish tab completion" },
  { name: "help", summary: "Show help text" },
  { name: "version", summary: "Print the Scout CLI version" },
  { name: "integration", summary: "Prepare and resume local project-agent integrations" },
  { name: "integrations", summary: "Alias for integration", canonicalName: "integration", hidden: true },
  { name: "board", summary: "Show your most recently engaged board or manage Vercel Board connections" },
  { name: "boards", summary: "Alias for board", canonicalName: "board", hidden: true },
  { name: "setup", summary: "Set up local settings and the runtime" },
  { name: "report", summary: "Upload diagnostics with a private local fallback" },
  { name: "feedback", summary: "Send a note, optionally with diagnostics" },
  { name: "doctor", summary: "Show broker health and project inventory" },
  { name: "quarantine", summary: "Inspect preserved failures and acknowledge reviewed evidence" },
  { name: "status", summary: "Inspect work by handle or filter all blocked/failed work" },
  { name: "operator", hidden: true, summary: "Removed; use ask or reply" },
  { name: "notify", hidden: true, summary: "Removed; use ask or reply" },
  { name: "decision", summary: "Read and answer operator asks as decision cards" },
  { name: "permissions", summary: "Read the permission watcher's rules, record and stats" },
  { name: "diff", summary: "Inspect worktree or session-scoped diffs" },
  { name: "checkpoint", summary: "Create or verify an offline, revision-bound checkpoint (scout.checkpoint/v1)" },
  { name: "traces", summary: "Rotate, digest, archive, and protect harness session traces" },
  { name: "browser", summary: "Alias for computer browser", hidden: true, grammar: SCOUT_COMMAND_GRAMMAR.browser },
  { name: "computer", summary: "Drive native macOS apps, real browsers (browser), and windows (wm) via Scout Computer" },
  { name: "sandbox", summary: "Inspect sandbox providers, leases, capabilities, and orphan reclamation" },
  { name: "wag", summary: "Inspect, mint, rotate, and verify Workload Authorization Grant (WAG) keys and assertions" },
  { name: "address", summary: "List and manage scoped A2A addresses (a2a.openscout.app), invites, approvals, teams, and postures" },
  { name: "wm", summary: "Alias for computer wm", hidden: true, grammar: SCOUT_COMMAND_GRAMMAR.wm },
  { name: "runtimes", summary: "Show harness catalog and readiness" },
  { name: "prompt", summary: "Ask Claude or Codex one question and print the answer (also scout -p)" },
  { name: "providers", summary: "Show provider usage quota windows" },
  { name: "crew", summary: "Manage crew role bindings, presets, and live reachability" },
  { name: "role", summary: "Assign roles (orchestrator) and read/write mission logs" },
  { name: "env", summary: "Show executable and agent identity context" },
  { name: "home", summary: "Inspect or migrate the unified ~/.openscout home layout" },
  { name: "storage", summary: "Inspect or pull back Scout's bounded operational state footprint" },
  { name: "instance", summary: "List or release non-prod OpenScout instances (OPENSCOUT_INSTANCE)" },
  { name: "service", summary: "Show, start, stop or restart the Scout runtime service" },
  { name: "whoami", summary: "Resolve your current Scout sender identity" },
  { name: "here", summary: "Match the current terminal to its Scout session and sync tab title" },
  { name: "where", summary: "Find the top 3 local projects, agents or sessions by topic" },
  { name: "locate", summary: "Find a roughly remembered recipient across machines with local topic evidence" },
  { name: "route", summary: "Deprecated alias for where", canonicalName: "where", status: "deprecated", hidden: true, deprecationMessage: "`scout route` is deprecated; use `scout where`." },
  { name: "search", summary: "Past harness sessions — explicit index → FTS (prefer over grepping ~/.codex|claude|kimi|gemini)" },
  {
    name: "query",
    summary: "Query derived local indexes (tools: 30-day cross-session tool-use index)",
    grammar: {
      flags: "--calls --command-bin= --group-by= --harness= --index-path= --limit= --mcp-server= --no-index --project= --reindex --revealed-preference --samples= --session= --since= --tool= --until=",
      subcommands: {
        tools: {
          flags: "--calls --command-bin= --group-by= --harness= --index-path= --limit= --mcp-server= --no-index --project= --reindex --revealed-preference --samples= --session= --since= --tool= --until=",
        },
      },
    },
  },
  { name: "inbox", summary: "Read recent direct or addressed messages for this identity" },
  { name: "match", summary: "Rendezvous with one participant by shared project topic" },
  { name: "send", hidden: true, summary: "Removed; use ask or reply" },
  { name: "tell", hidden: true, summary: "Removed; use ask or reply" },
  { name: "session", summary: "Actions on a harness session" },
  {
    name: "brief",
    summary: "Budgeted local snapshot of agents, sessions, flights, and quotas",
    grammar: { flags: "--active --active-only --budget-ms= --limit= --project=" },
  },
  {
    name: "radar",
    summary: "Live read-only fleet brief of observed sessions",
    grammar: { flags: "--active --all --all-hosts --context-root= --host= --interpret= --limit= --machine= --on= --project= --question= --runtime= --since=" },
  },
  {
    name: "peek",
    summary: "Read or watch a non-intrusive live brief for one observed session",
    grammar: { flags: "--context-root= --harness= --host= --interpret= --machine= --node= --on= --question= --runtime= --timeout= --until= --watch" },
  },
  { name: "statusline", summary: "Capture harness statusline metadata" },
  { name: "hub", summary: "Connect local sessions to Session Hub (join/status/leave/runner/hooks) or sealed cloud inbox" },
  { name: "hook", hidden: true, summary: "Ingest harness hook payloads into the local Session Hub runner" },
  { name: "lifecycle", summary: "Show local lifecycle events" },
  { name: "hooks", summary: "Apply or remove Scout's hooks in harness settings (Claude Code and Antigravity)" },
  { name: "permission-hook", hidden: true, summary: "Harness permission and session-attention hook for Claude Code and Antigravity" },
  { name: "speak", hidden: true, summary: "Removed; use ask or reply" },
  { name: "voice", summary: "Codex voice chat in the ChatGPT app: status, talk, mic, speakers, stop" },
  { name: "skills", summary: "Find, create, install and personalize your skills" },
  { name: "run", summary: "Run a skill with a brief as an ordinary ask" },
  { name: "ask", summary: "Create or follow up on a task; return on acceptance" },
  { name: "reply", summary: "Answer a task or send task progress" },

  { name: "announce", summary: "Speak a short milestone to the local operator" },
  { name: "show", summary: "Show a screenshot, recording, or finished file on the project canvas" },
  { name: "post", summary: "Post a short update, with an optional file or links, to the operator's Feed" },
  { name: "track", summary: "Track a long-running CI run, PR, npm publish, or URL and call back when it settles" },
  { name: "desk", summary: "Publish callouts and loose ends or run local routines for the Desk" },
  { name: "scope", summary: "Validate composable scope cuts, sync local GitHub mirror, and materialize Eve role views" },
  { name: "workspace", summary: "Manage the zero-authority workspace suggestion box (allowlist, status, doctor, steer)" },
  {
    name: "observer",
    summary: "Manage declarative board and channel observers (status, add, enable, disable, remove, reconcile)",
    grammar: {
      flags: "--board= --channels= --credential= --disabled --follow-mode= --host= --kind= --label= --machine= --mirror= --no-reconcile --on= --owner-allowlist= --probe --replace --roles= --self-serve= --sync-channels= --team= --url=",
      subcommands: {
        status: { flags: "--host= --machine= --on=" },
        add: { flags: "--board= --channels= --credential= --disabled --follow-mode= --kind= --label= --mirror= --no-reconcile --owner-allowlist= --probe --replace --roles= --self-serve= --sync-channels= --team= --url=" },
        enable: { flags: "--no-reconcile" },
        disable: { flags: "--no-reconcile" },
        remove: { flags: "--no-reconcile" },
        reconcile: { flags: "" },
      },
    },
  },
  { name: "observers", summary: "Alias for observer", canonicalName: "observer", hidden: true },
  { name: "alias", summary: "Manage scoped broker-owned route aliases" },
  { name: "memory", summary: "Scoped durable memory shared across harnesses: put, search, supersede, forget" },
  { name: "roster", summary: "Roster codes (OS-003): list, set project codes, import, resolve" },
  { name: "wait", summary: "Wait for a task by invocation, flight, message, or ref" },
  { name: "flight", summary: "Follow an existing task" },
  { name: "work", summary: "Run multi-agent swarms (panel, relay, bakeoff, pool, sweep) and lifecycles" },
  { name: "work-retry", summary: "Retry a failed run in a fresh session with an idempotent attempt" },
  { name: "agent", summary: "Start, stop, list, restart local agents and manage agent cards" },
  { name: "dev", summary: "Agent development loop: worktrees, wind-down and workspace setup", provider: "extension",
    install: DEV_EXTENSION_INSTALL },
  // The built-in worktree verbs moved to the dev extension as scout dev worktree.
  { name: "worktree", summary: "Moved to scout dev worktree", hidden: true, provider: "extension",
    install: `Use scout dev worktree instead. ${DEV_EXTENSION_INSTALL}` },
  { name: "worktrees", summary: "Moved to scout dev worktree status|retire", hidden: true, provider: "extension",
    install: `Use scout dev worktree status or scout dev worktree retire instead. ${DEV_EXTENSION_INSTALL}` },
  { name: "label", summary: "Watch, feed, or brief related work by label" },
  { name: "card", summary: "Alias for agent card", hidden: true, grammar: SCOUT_COMMAND_GRAMMAR.card },
  { name: "watch", summary: "Stream broker messages" },
  { name: "tail", summary: "Stream observed harness events" },
  { name: "who", summary: "List the agent roster (not a live work probe)" },
  { name: "check", summary: "Read live work, optionally resolving a topic first" },
  { name: "recent", summary: "Alias for check", canonicalName: "check", hidden: true },
  { name: "hosts", summary: "Mesh machines: activity, projects, and how to start work there (ask --on)" },
  { name: "connections", summary: "Unified view of this machine, your machines, connected assistants, and access" },
  { name: "latest", summary: "Read the broker activity timeline" },
  { name: "mcp", summary: "Run, install, or describe local Scout MCP server profiles" },
  { name: "chat", summary: "Join Chat invitations, read, post, reply, and watch" },
  { name: "room", summary: "Convene rooms with tracked participants across local Scout or Vercel Board" },
  { name: "channel", summary: "Read channel messages or run a Claude Code channel server" },
  { name: "broadcast", hidden: true, summary: "Removed; use ask or reply" },
  { name: "up", summary: "Alias for agent start", hidden: true, grammar: SCOUT_COMMAND_GRAMMAR.up },
  { name: "down", summary: "Alias for agent stop", hidden: true, grammar: SCOUT_COMMAND_GRAMMAR.down },
  { name: "ps", summary: "Alias for agent list", hidden: true, grammar: SCOUT_COMMAND_GRAMMAR.ps },
  { name: "restart", summary: "Alias for agent restart --all", hidden: true, grammar: SCOUT_COMMAND_GRAMMAR.restart },
  { name: "desktop", summary: "Open, install, update, or manage the Scout Desktop app" },
  {
    name: "app",
    summary: "Alias for desktop (opens Scout Desktop)",
    canonicalName: "desktop",
  },
  { name: "menu", summary: "Launch the OpenScout macOS menu bar app" },
  { name: "install", summary: "Alias of `scout desktop install`; every part of Scout with --all" },
  { name: "update", summary: "Update the Scout npm package and runtime on this machine" },
  { name: "uninstall", summary: "Remove Scout from this machine; keeps collected data unless --delete-data" },
  { name: "settings", summary: "List, read and change Scout settings through one checked, logged entry point" },
  { name: "config", summary: "View or set user config (name, handle, agent name pool, etc.)" },
  { name: "machines", summary: "The computers Scout can see — mesh nodes, tailnet peers, LAN neighbours" },
  { name: "extensions", summary: "List installed CLI extensions" },
  { name: "mesh", summary: "Mesh status, diagnostics, and trust-cone peers/enrollment" },
  {
    name: "monitor",
    summary: "Retired: legacy OpenTUI console (use 'scout tui')",
    status: "deprecated",
    deprecationMessage: "`scout monitor` has been retired. Use `scout tui`.",
  },
  { name: "pair", summary: "Pair devices or answer host-local pairing requests" },
  { name: "server", summary: "Serve the web app supplied by the Scout apps (see: scout server start/open)" },
  { name: "auth", summary: "Sign in to your Scout account from the terminal (login/status/logout)" },
  { name: "web", summary: "Install the full web app for this Scout version (install/status)" },
  { name: "tui", summary: "Launch the Scout TUI" },
  { name: "init", summary: "Write ~/.openscout/config.json with broker/web/pairing ports" },
];

// One registry owns discovery. Aliases share their canonical command's grammar.
for (const command of SCOUT_COMMANDS) {
  const name = command.canonicalName ?? command.name;
  // An alias shares its canonical command's grammar, wherever that is declared.
  command.grammar ??= SCOUT_COMMAND_GRAMMAR[name] ?? SCOUT_COMMANDS.find((other) => other.name === name)?.grammar;
}

export const SCOUT_GLOBAL_FLAGS = "--help -h --json --instance= --version -v -V";
export const SCOUT_COMMAND_GLOBAL_FLAGS = "--help -h --json --instance=";

export function listScoutPrimaryCommands(): ScoutCommandRegistration[] {
  return SCOUT_COMMANDS.filter((command) => !command.hidden && !command.provider && (command.status ?? "stable") === "stable");
}

/** Verbs Scout knows about but leaves to extensions. */
export function listScoutExtensionCommands(): ScoutCommandRegistration[] {
  return SCOUT_COMMANDS.filter((command) => command.provider === "extension" && !command.hidden);
}

export function missingScoutExtensionMessage(command: ScoutCommandRegistration): string {
  return `scout ${command.name} is provided by an extension that is not installed. ${command.install ?? ""}`.trim();
}

export function listScoutDeprecatedCommands(): ScoutCommandRegistration[] {
  return SCOUT_COMMANDS.filter((command) => !command.hidden && command.status === "deprecated");
}

export function findScoutCommandRegistration(name: string): ScoutCommandRegistration | undefined {
  return SCOUT_COMMANDS.find((command) => command.name === name);
}

/** Optimal string alignment distance: an adjacent swap ("hsots") costs one edit. */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[a.length]![b.length]!;
}

/** Closest primary command for a typo, or undefined when nothing is near. */
export function suggestScoutCommand(name: string): string | undefined {
  const wanted = name.trim().toLowerCase();
  if (!wanted || wanted.includes(" ")) return undefined;
  let best: { name: string; distance: number } | undefined;
  for (const command of listScoutPrimaryCommands()) {
    const distance = editDistance(wanted, command.name);
    if (!best || distance < best.distance) best = { name: command.name, distance };
  }
  return best && best.distance <= Math.max(1, Math.floor(wanted.length / 3)) ? best.name : undefined;
}

/**
 * The teaching error for an unknown command: a near miss gets "did you mean",
 * anything else gets the version, because an agent copying a command from
 * newer docs onto an older install is the common cause.
 */
export function unknownScoutCommandMessage(name: string, version: string): string {
  const suggestion = suggestScoutCommand(name);
  if (suggestion) return `unknown command: ${name}. Did you mean \`scout ${suggestion}\`? (scout help --detail lists all)`;
  return `unknown command: ${name}. This scout is ${version}; if \`${name}\` is from newer docs, run \`scout update\`. All commands: scout help --detail`;
}

/**
 * Closest flag a command declares for a typo. Undefined when nothing is near,
 * or when two flags are equally near: a wrong guess costs more than no guess.
 */
export function suggestScoutFlag(command: string, flag: string): string | undefined {
  const typed = flag.split("=")[0]!;
  const wanted = typed.replace(/^-+/, "").toLowerCase();
  const declared = (SCOUT_COMMAND_GRAMMAR[command]?.flags.split(/\s+/) ?? [])
    .map((entry) => entry.replace(/=$/, ""))
    .filter((name) => name.startsWith("--"));
  // A declared flag that was still refused is not a typo.
  if (!wanted || declared.includes(typed)) return undefined;
  let best: { name: string; distance: number; tied: boolean } | undefined;
  for (const name of declared) {
    const distance = editDistance(wanted, name.slice(2));
    if (!best || distance < best.distance) best = { name, distance, tied: false };
    else if (distance === best.distance) best.tied = true;
  }
  return best && !best.tied && best.distance <= Math.max(1, Math.floor(wanted.length / 3)) ? best.name : undefined;
}

/** The error for an unknown flag: a near miss names the flag that was meant. */
export function unknownScoutFlagMessage(command: string, flag: string): string {
  const suggestion = suggestScoutFlag(command, flag);
  return suggestion
    ? `unknown flag ${flag}; did you mean ${suggestion}? Run scout ${command} --help`
    : `unknown flag ${flag}; run scout ${command} --help`;
}
