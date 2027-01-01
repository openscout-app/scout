import { QUICK_LINKS } from "../../bin/lifecycle-preflight.mjs";
import {
  listScoutDeprecatedCommands,
  listScoutExtensionCommands,
  listScoutPrimaryCommands,
} from "./registry.ts";
import { listScoutExtensions, type ScoutExtension } from "./extensions/extensions.ts";

export function renderScoutExtensionLines(installed: ScoutExtension[]): string {
  const byName = new Map(installed.map((extension) => [extension.name, extension]));
  const known = listScoutExtensionCommands().map((command) => {
    const extension = byName.get(command.name);
    byName.delete(command.name);
    const state = !extension ? " (not installed)" : extension.refused ? " (cannot run)" : "";
    return `  ${command.name.padEnd(12, " ")} ${extension?.summary ?? command.summary}${state}`;
  });
  const others = [...byName.values()].map((extension) =>
    `  ${extension.name.padEnd(12, " ")} ${extension.summary ?? extension.command}${extension.refused ? " (cannot run)" : ""}`);
  return [...known, ...others].join("\n");
}

const DETAIL_COMMAND_GROUPS: ReadonlyArray<{ title: string; commands: readonly string[] }> = [
  {
    title: "Coordinate & Swarms",
    commands: ["ask", "work", "play", "reply", "wait", "flight", "work-retry", "prompt", "run", "execute", "decision", "track"],
  },
  {
    title: "Observe & Inspect",
    commands: ["brief", "status", "radar", "peek", "latest", "check", "who", "hosts", "machines", "search", "query", "tail", "watch", "label", "diff", "traces", "lifecycle", "quarantine", "deputy"],
  },
  {
    title: "Communication & Artifacts",
    commands: ["notify", "announce", "show", "post", "chat", "room", "channel", "inbox", "match", "desk", "memory", "checkpoint", "voice"],
  },
  {
    title: "Crew, Sessions & Worktrees",
    commands: ["agent", "crew", "role", "session", "here", "where", "locate", "whoami", "alias", "roster", "worktree"],
  },
  {
    title: "Automation, Boards & Desktop",
    commands: ["board", "observer", "workspace", "scope", "skills", "computer", "sandbox", "desktop", "app", "menu", "tui"],
  },
  {
    title: "Setup, Mesh & Runtime",
    commands: ["setup", "init", "doctor", "runtimes", "providers", "permissions", "hooks", "hub", "connections", "mcp", "mesh", "pair", "wag", "address", "auth", "server", "web", "integration", "settings", "config", "env", "home", "storage", "instance", "service", "statusline", "extensions", "install", "update", "deliver", "uninstall", "report", "feedback", "completion", "help", "version"],
  },
];

function renderGroupedDetailCommands(): string {
  const primaries = listScoutPrimaryCommands();
  const byName = new Map(primaries.map((command) => [command.name, command]));
  const sections: string[] = [];

  for (const group of DETAIL_COMMAND_GROUPS) {
    const lines: string[] = [];
    for (const name of group.commands) {
      const command = byName.get(name);
      if (!command) continue;
      byName.delete(name);
      lines.push(`    ${command.name.padEnd(13, " ")} ${command.summary}`);
    }
    if (lines.length > 0) {
      sections.push(`  ${group.title}:\n${lines.join("\n")}`);
    }
  }

  if (byName.size > 0) {
    const rest = [...byName.values()].map((command) => `    ${command.name.padEnd(13, " ")} ${command.summary}`);
    sections.push(`  Other:\n${rest.join("\n")}`);
  }

  return sections.join("\n\n");
}

export function renderScoutHelp(version = "0.2.19", detail = false, extensions?: ScoutExtension[]): string {
  if (!detail) return [
    `scout ${version} — coordinate local AI agents`,
    "",
    'Usage: scout [--json] <command> [options]   |   scout -p "<prompt>"',
    '       scout ["<question>"] [--continue]   the guide; /resume, / for commands',
    "",
    "Core:",
    "  ask          Send a task (--to, --harness, --operator, --fyi, or https://...)",
    "  work         Run multi-agent swarms (--swarm, --mode panel|relay|bakeoff|pool|sweep)",
    "  play         Run a saved collaboration from a Markdown file (--dry-run previews it)",
    "  reply        Answer a task (--progress keeps it open)",
    "  wait         Wait for a task, swarm, or remote a2a:<id> to finish",
    "  show         Publish screenshots, files, or diffs to a clickable Show link",
    "",
    "Inspect:",
    "  brief        One-shot local snapshot: node, agents, sessions, flights, provider headroom",
    "  status       Check a task handle, or list blocked/failed work",
    "  radar        Live fleet brief of observed sessions (one: scout peek; timeline: scout latest)",
    "  who          Agent roster (machines & projects: scout hosts)",
    "  search       Find past conversations across harnesses and hosts (\"where did we discuss X?\")",
    "",
    "Manage:",
    "  setup        Configure projects and runtimes",
    "  doctor       Check what works and what needs attention",
    "  mcp          Run, install, or inspect local MCP profiles (mcp describe)",
    "  update       Check for or install CLI updates",
    "  desktop      Open, install, or manage Scout Desktop (alias: app)",
    "",
    "Domains (scout <domain> --help):",
    "  agent · address · board · chat · computer · crew · memory · mesh · session · skills · worktree",
    'Examples: scout ask --harness codex "review this" | scout search query "<topic>" | scout work --swarm "<brief>"',
    "Help: scout <command> --help | scout help --detail (all) | scout feedback",
    QUICK_LINKS,
  ].join("\n");
  const commandLines = renderGroupedDetailCommands();
  const extensionLines = renderScoutExtensionLines(extensions ?? listScoutExtensions());
  const deprecatedLines = listScoutDeprecatedCommands()
    .map((command) => `  ${command.name.padEnd(12, " ")} ${command.summary}`)
    .join("\n");

  return [
    `scout ${version}`,
    "",
    "Usage:",
    "  scout [--json] <command> [options]",
    "  scout relay <command> [options]",
    "",
    "Commands:",
    commandLines,
    ...(deprecatedLines ? ["", "Deprecated aliases:", deprecatedLines] : []),
    ...(extensionLines ? ["", "Extensions:", extensionLines] : []),
    "",
    "Global flags:",
    '  --json        Structured JSON (doctor: NDJSON stream; last object has phase "complete")',
    "",
    "Doctor flags:",
    "  --fix         Repair identified host remnants and stale helpers; --dry-run previews",
    "  --yes         Non-interactive confirmation for scout doctor --fix",
    "",
    "First run:",
    "  scout config set name \"Ada\"",
    "  scout config agent-names init",
    "  scout setup --source-root ~/dev --default-harness codex",
    "  scout doctor",
    "  scout doctor --fix --dry-run                   # preview host repairs and held proposals",
    "  scout doctor --fix --yes                       # include confirmed native cleanup",
    "  scout update --all                             # update core and installed Desktop",
    "  scout runtimes",
    "  scout crew list                               # configured crew roles and slot profiles",
    "  scout crew check                              # verify configured role bindings against live harnesses",
    "  scout providers usage                         # live provider quota windows and reset times",
    "  scout providers map                           # quota-aware role/model/provider recommendations",
    "  scout status --all --blocked                    # inspect explicit blockers",
    "",
    "Fast path:",
    '  scout search query "auth refactor"            # where did we discuss X? past conversations, every harness',
    "  scout peek <session>                          # what happened in that session (read-only)",
    '  scout ask --to session:<id> "pick this up"    # resume that exact session',
    "  scout radar --active                          # live observed sessions across repos",
    "  scout peek tlm --watch --until idle           # wait read-only without interrupting",
    '  scout ask --operator --fyi "Ready to review" --image ./screen.png',
    '  scout ask --operator "Which environment should I use?" --option staging --option prod',
    '  scout ask --fyi --to hudson "branch pushed"         # FYI only; no reply or work expected',
    "  scout match new BLUEBIRD                        # open a 10-minute codename invitation",
    '  scout ask --to hudson "review the parser"      # reply, judgment, or work expected',
    '  scout alias set review --to hudson              # short mutable route pointer',
    '  scout ask --harness codex "review this"        # current project; fresh compatible worker',
    '  scout ask --project ../talkie --harness claude "review the spec"',
    '  scout ask --project ../talkie "compare auth"   # no agent id needed; broker routes',
    "  scout ask --to hudson --prompt-file ./handoff.md",
    "  scout wait inv-123 --timeout 600               # follow an existing task",
    "  scout search index --source sessions --harness kimi --hours 12  # explicit session warm-up",
    '  scout search query "xcodebuild" --harness kimi --hours 12       # past harness sessions',
    "  scout tail --source codex --kind tool-result   # observe harness activity",
    "  scout status --all --failed                   # inspect failed work",
    "  scout label watch release:0.2.66 --interval 2  # label-scoped activity firehose",
    "",
    "Orientation (only when route or sender is unclear):",
    "  scout whoami",
    "  scout here --title                            # match this terminal to its Scout session",
    "  scout inbox --latest 10 --json",
    "  scout who",
    "  scout channel triage --latest 10 --json",
    "  scout latest",
    "  scout search status                            # past harness-session index coverage",
    "  scout providers usage                         # Claude, Codex, and every available quota window",
    "  scout status --all",
    "  scout latest --channel triage --messages --limit 3",
    "  scout menu",
    "  scout tui",
    "  scout server open",
    "",
    "macOS desktop app:",
    "  scout desktop install         # download + install Scout Desktop from the latest signed release",
    "  scout desktop update --check  # compare installed desktop apps against the latest release",
    "  scout uninstall --dry-run     # what removing Scout would take out (data is kept)",
    "",
    "Lifecycle:",
    '  scout ask --fyi --to hudson "branch pushed"         # FYI only; never creates work',
    "  scout match 7KQ3MW                              # join a facilitated two-session match",
    '  scout ask --to hudson "review the parser"      # task; returns on acceptance',
    "  scout wait inv-123 --timeout 600               # wait by invocation, flight, message, or ref",
    "  scout flight get flt-123                       # current task state",
    "  scout flight wait flt-123 --timeout 60         # bounded wait for terminal state",
    "  scout search index --source sessions --days 3  # warm harness-session knowledge",
    '  scout search query "topic" --harness codex     # find prior session work (not broker chat)',
    "  scout tail --project openscout --query test     # observed harness firehose",
    "  scout label feed release:0.2.66 --since 10m    # normalized label backlog",
    "  scout label brief release:0.2.66               # compact label digest",
    "  scout card create                              # fresh reply-ready return address",
    '  scout ask --channel shared --fyi "deploying in 15m"             # explicit shared broadcast',
    "",
    "Implicit ask shortcut (same strict flags):",
    '  scout "review the parser" --to <agent>',
    '  scout "review this" --project . --harness codex',
    "  positional recipients are errors; use --to <agent>",
    "",
    "File-backed input:",
    "  ask uses --prompt-file; unknown flags are errors",
    "  --body-file is accepted as the shared alias",
    "",
    "One-to-one delegation:",
    '  scout ask --to hudson "review the parser"      # DM by default; returns on acceptance',
    '  scout ask --as reviewer --to hudson "build the editor"',
    "  scout ask --to hudson --prompt-file ./handoff.md",
    "",
    "Project targets:",
    '  scout ask --harness codex "review this"        # current project; broker chooses the worker',
    '  scout ask --project ../talkie "compare auth"   # broker resolves the concrete worker',
    '  scout ask --project ../talkie --harness claude "review this from Claude"',
    '  scout ask --on archie --project ~/dev/app --harness codex "build it"  # path on that machine; never ssh',
    "  scout hosts                                     # machines, their projects, the ask for each",
    "  capability request -> project + harness; do not guess generic handles like claude.main",
    "  follow-up -> returned ref/flight/conversation/session handle; pin/name only after routing works",
    '  scout ask --project ../talkie "compare auth"',
    "  use --project when you know the repo path but not the current Scout handle",
    "",
    "Routing:",
    '  scout ask --to hudson "review the parser"      # one target -> DM',
    '  scout ask --fyi --channel triage "both reviews are in"  # explicit group thread',
    '  scout ask --channel shared --fyi "deploying in 15m"             # explicit shared broadcast',
    "  no target + no channel                         # error, not fallback",
    "  repeated --to                                 # independent task and receipt per target",
    "",
    "Ask and reply:",
    "  ask                                            # reply, judgment, investigation, or work expected",
    "  reply --ref <task>                             # answer; --progress keeps the task open",
    "  ask --fyi                                      # deliberate no-answer message",
    "  when in doubt                                  # ask",
    "  ask --operator                                 # human-owned task; --default-action declares a safe default",
    "",
    "Addressing:",
    "  @name                              short form; requires exactly one live match",
    "  @name.harness:<codex|claude|...>   pin a specific harness (alias: runtime:)",
    "  @name#codex?<model>                shorthand for harness + model",
    "  @name.profile:<id>                 pin a specific profile (alias: persona:)",
    "  @name.model:<id>                   pin a specific model",
    "  @name.node:<host>                  pin a specific machine",
    "  Dimensions combine, any order: @vox.harness:codex.model:sonnet.node:mini",
    "",
    "MCP parity:",
    '  session_search({ query: "auth refactor" }) finds past conversations; scout search query is the CLI form',
    "  ask({ projectPath, harness }) handles capability-routed work",
    "  ask({ targetSessionId }) continues exact prior context; ask with fyi=true handles news",
    "  reply({ ref, body, progress }) answers or updates a task",
    "  session_radar({ allHosts: true }) and session_peek({ ref }) inspect live sessions without interrupting them",
    "",
    "Compatibility:",
    "  relay         Namespace alias for ask/reply/watch/card",
    "  scout         Canonical CLI binary",
    "",
    QUICK_LINKS,
  ].join("\n");
}
