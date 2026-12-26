// Pure, Node-safe lifecycle grammar shared by launchers and command handlers.
// Keep service, settings, filesystem and runtime imports out of this module.
import { resolve } from "node:path";

export const DEFAULT_DRAIN_TIMEOUT_MS = 30 * 60_000;

export const QUICK_LINKS = [
  "Quick links:",
  "  Install & setup: https://openscout.app/install.md",
  "  Quickstart:      https://openscout.app/docs/quickstart",
  "  Docs:            https://openscout.app/docs",
  "Troubleshooting: scout doctor",
].join("\n");

/**
 * Pull the global `--instance <name>` / `--instance=<name>` flag out of argv
 * (it selects which OpenScout instance the CLI talks to; same as
 * OPENSCOUT_INSTANCE). Only flags before the first `--` are considered.
 * Returns the remaining argv and the requested instance, if any.
 */
export function extractInstanceFlag(argv) {
  const rest = [];
  let instance = null;
  let passthrough = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (passthrough || token === "--") {
      passthrough = true;
      rest.push(token);
      continue;
    }
    if (token === "--instance") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error("missing value for --instance (for example: scout --instance dev status)");
      }
      instance = value;
      index += 1;
      continue;
    }
    if (token.startsWith("--instance=")) {
      instance = token.slice("--instance=".length);
      if (!instance) throw new Error("missing value for --instance (for example: scout --instance=dev status)");
      continue;
    }
    rest.push(token);
  }
  return { argv: rest, instance };
}

/** Apply `--instance` to process.argv/process.env in place. Returns the instance name or null. */
export function applyInstanceFlag(processLike = process) {
  const { argv, instance } = extractInstanceFlag(processLike.argv.slice(2));
  processLike.argv = [...processLike.argv.slice(0, 2), ...argv];
  if (instance !== null) {
    processLike.env.OPENSCOUT_INSTANCE = instance;
    // Marks an explicit choice so surfaces that default to prod (the Claude
    // statusline) honour it across the Bun re-exec.
    processLike.env.OPENSCOUT_INSTANCE_EXPLICIT = "1";
  }
  return instance;
}

export function parseScoutArgv(argv) {
  let command = null;
  let helpRequested = false;
  let versionRequested = false;
  let outputMode = "plain";
  let literal = false;
  const args = [];

  for (const token of argv) {
    if (!literal && token === "--") {
      literal = true;
      if (command !== null) {
        args.push(token);
      } else {
        command = token;
      }
      continue;
    }

    if (!literal && token === "--json") {
      outputMode = "json";
      continue;
    }

    if (!literal && command === null && (token === "--help" || token === "-h" || token === "help")) {
      helpRequested = true;
      continue;
    }

    if (!literal && command === null && (token === "--version" || token === "-v" || token === "-V" || token === "version")) {
      versionRequested = true;
      continue;
    }

    if (command === null) {
      command = token;
      continue;
    }

    args.push(token);
  }

  return {
    command,
    args,
    helpRequested,
    versionRequested,
    outputMode,
  };
}

export function parseDrainTimeout(value) {
  const match = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] ?? "m";
  const scale = unit === "s" ? 1_000 : unit === "h" ? 3_600_000 : 60_000;
  const duration = Math.round(amount * scale);
  return Number.isSafeInteger(duration) ? duration : null;
}

export const VERSION_HELP = [
  "Usage: scout version [--drift] [--json]",
  "",
  "Print the Scout CLI version and build identity, or inspect version drift",
  "across every local Scout surface with --drift.",
  "Aliases: --version, -v, -V",
  "",
  "Options:",
  "  --drift  Compare on-disk CLI version against running runtime, shared MCP,",
  "           stdio MCP clients, web, app, and installed harness plugins.",
  "  --json   Print structured version metadata or drift report as JSON.",
].join("\n");

export function hasVersionDriftFlag(input) {
  return [input.command, ...input.args].includes("--drift");
}

export function validateVersionArgs(input) {
  const extra = [input.command, ...input.args].filter((token) => Boolean(token) && token !== "--drift");
  if (extra.length > 0) {
    throw new Error(`unexpected arguments for version: ${extra.join(" ")}`);
  }
}

export function renderAppCommandHelp() {
  return [
    "scout desktop — open, install, update, and run the Scout desktop app",
    "",
    "Usage:",
    "  scout desktop [open]                    # open Scout Desktop (default; also `scout app`)",
    "  scout desktop install [desktop|legacy]  # install a signed app from the release (default: desktop)",
    "  scout desktop update                    # update the apps that are already installed",
    "  scout desktop status",
    "  scout desktop stop",
    "  scout desktop start",
    "  scout desktop restart",
    "",
    "  `scout update` updates the CLI and the runtime. The desktop apps",
    "  are separate: `scout desktop install` and `scout desktop update` manage them.",
    "  Scout Desktop (/Applications/Scout.app, app.openscout.desktop) is the",
    "  default app. The retired Swift Scout.app (legacy) is installed only when",
    "  asked for, and updated only when it is already installed.",
    "  `scout desktop install --help` lists the install and update options.",
    "",
    "Options:",
    "  --apps-only   Act only on the macOS app (and its ScoutDesk menu helper),",
    "                leaving the launchd services alone — on start and restart as",
    "                well as on stop. This is what a rebuild needs: the new bundle",
    "                invalidates the processes running from it, but not the",
    "                services, and bouncing those disconnects every agent.",
    "  --now         Do not wait for in-flight work. Without it, stop and",
    "                restart first wait for every waking/running flight to",
    "                finish, because the tree going down kills harnesses the",
    "                broker spawned mid-turn. Queued flights do not block; the",
    "                broker re-dispatches them at startup.",
    "  --timeout <t>  How long to wait for in-flight work (90s, 15m, 2h; bare",
    "                number = minutes; default 30m). On timeout nothing is",
    "                stopped and the blocking flights are listed.",
    "  --json        Structured output.",
    "",
    "Aliases:",
    "  scout app = scout desktop",
    "  stop = down = quit",
    "  start = up",
    "",
    "Ownership:",
    "  launchd        -> scoutd -> base/probes -> pairing/broker/edge -> web",
    "  LaunchServices -> Scout.app (Scout Desktop) -> ScoutDesk menu helper",
    "  launchd        -> app.openscout.scout.computer -> ScoutComputerAgent (reported, not stopped)",
    "",
    "  open, start, and restart prefer Scout Desktop (bundle id",
    "  app.openscout.desktop) at Scout.app or Scout Desktop.app in /Applications",
    "  or ~/Applications, falling back to the retired Swift Scout.app if needed.",
    "  A copy in Downloads, the Trash, a temporary folder, an install backup,",
    "  or a read-only disk image is never launched, nor one older than this CLI.",
    "",
    "Behavior:",
    "  Stop walks the tree leaf-first. The LaunchServices apps are signalled",
    "  individually (TERM, then KILL if they linger); the launchd tree comes down",
    "  with one bootout, because killing a supervised child only makes scoutd",
    "  start a new one. Processes are matched by executable path, so a Scout from",
    "  another checkout is reported rather than killed.",
    "",
    "  `scout up` / `scout down` manage local agents. This command manages the desktop app.",
    "",
    "Examples:",
    "  scout app",
    "  scout desktop",
    "  scout desktop install",
    "  scout desktop update --check",
    "  scout desktop status",
    "  scout desktop restart",
    "  scout desktop restart --timeout 1h",
    "  scout desktop restart --now",
    "  scout desktop status --json",
  ].join("\n");
}

export const renderDesktopCommandHelp = renderAppCommandHelp;

/** `scout app install|update` own their flags; only the verb is read here. */
export const APP_INSTALL_ACTIONS = ["install", "update"];

export function parseAppCommand(args) {
  const verbIndex = args.findIndex((arg) => !arg.startsWith("-"));
  if (verbIndex >= 0 && APP_INSTALL_ACTIONS.includes(args[verbIndex])) {
    return {
      action: args[verbIndex],
      args: [...args.slice(0, verbIndex), ...args.slice(verbIndex + 1)],
      json: args.includes("--json"),
    };
  }
  const json = args.includes("--json");
  const scope = args.includes("--apps-only") ? "apps" : "all";
  const now = args.includes("--now");
  let drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS;
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const value = arg === "--timeout" ? args[++index] : arg.slice("--timeout=".length);
      const parsed = value === undefined ? null : parseDrainTimeout(value);
      if (parsed === null) {
        throw new Error(`invalid --timeout: ${value ?? "(missing)"} (try 90s, 15m, 2h)`);
      }
      drainTimeoutMs = parsed;
      continue;
    }
    if (arg.startsWith("-")) {
      if (!["--json", "--apps-only", "--now"].includes(arg)) {
        throw new Error(`unexpected argument for desktop: ${arg}`);
      }
    } else positional.push(arg);
  }
  if (positional.length > 1) throw new Error(`unexpected arguments for desktop: ${positional.join(" ")}`);
  const first = positional[0];
  const base = { scope, json, now, drainTimeoutMs };

  if (!first) {
    return { action: "open", ...base };
  }

  switch (first) {
    case "open":
      return { action: "open", ...base };
    case "status":
      return { action: "status", ...base };
    case "stop":
    case "down":
    case "quit":
      return { action: "stop", ...base };
    case "start":
    case "up":
      return { action: "start", ...base };
    case "restart":
      return { action: "restart", ...base };
    default:
      throw new Error(`unknown subcommand: ${first} (try: scout desktop)`);
  }
}


export const UP_HELP = "Usage: scout up <name|path> [--name <alias>] [--harness <harness>] [--provider <provider>] [--model <model>] [--reasoning-effort <effort>] [--permission-profile <profile>]\nStart a local agent.\nAlias: --effort <effort> = --reasoning-effort <effort>.";
export const NODE_DOCTOR_HELP = [
  "Usage: scout doctor [--json] [--context-root <path>] [--fix [--yes]]",
  "", "Node headless CLI:",
  "Inspect the headless broker and harness readiness.",
  "--json    One headless report JSON object (not Bun's core/v1 NDJSON stream).",
  "--fix     Repair is not run by the Node headless CLI; use Bun or service help.",
  "--yes     Requires --fix.",
  "--detail  Available only in the Bun CLI.",
  "--help    Show this help without checking or maintaining services.",
].join("\n");

export const DOCTOR_HELP = [
    "Usage: scout doctor [--detail | --json] [--context-root <path>] [--fix [--dry-run] [--yes] [--force]]",
    "       scout doctor --host [--json]",
    "       scout doctor --capabilities [--context-root <path>] [--json]",
    "--capabilities  Inspect restricted Codex launches (native tools and MCP configuration).",
    "", "Bun CLI:", "Default: concise checks as they finish, with a 6-second deadline per check.",
    "The wired check lists detected MCP hosts, missing registrations and duplicate plugin wiring.",
    "FAIL means observed impairment; ? means inconclusive, not confirmed failure.",
    "Exit codes: 0 ready, 1 impaired, 2 inconclusive.",
    "--detail  Full core report, including project inventory and internal paths.",
    "--json    Core-only scout.doctor.core/v1 NDJSON stream; ends with phase complete.",
    "Detailed output retains the full-scan wait behavior. Private app readiness is not checked.",
    "--fix     Repair identified host remnants and stale helpers; never installs apps.",
    "          With --json, one scout.host.repair/v1 object. Retired apps go to Trash.",
    "--dry-run Preview --fix steps, holds and proposals without changing anything.",
    "--force   With --yes, confirm the proposed support-directory plist edit (no restart).",
    "--yes     Also confirm native daemon cleanup with --fix, and stopping a retired",
    "          ScoutMenu that runs from a checkout. Checkout files are never removed.",
    "--host    Read-only inventory of every Scout part on this host: CLI, runtime,",
    "          Scout Desktop and its helpers, web, pairing, retired remnants and the",
    "          ownership ledger. With --json, one scout.host.inventory/v2 object.",
    "          Works with the broker down; never repairs or restarts anything.",
    "--help    Show this help without checking or maintaining services.",
  ].join("\n") + "\n\n" + NODE_DOCTOR_HELP;

export const SETUP_SUBCOMMANDS = [
  "agents-md",
  "permissions",
  "telemetry",
  "claude",
  "claude-code",
  "codex",
  "antigravity",
  "agy",
  "cursor",
  "opencode",
  "hermes",
  "pi",
  "grok",
  "zed",
  "t3",
  "t3-code",
  "claude-desktop",
  "muse",
  "openclaw",
];

export const SETUP_HELP = [
  "Usage:",
  "  scout setup [--source-root <path>] [--default-harness <name>] [--context-root <path>] [--no-mcp] [--dry-run] [--json]",
  "  scout setup <host> [--plugin] [--shared] [--no-hooks] [--force] [--dry-run] [--json]",
  "  scout setup agents-md [--dry-run | --remove]",
  "  scout setup permissions [--server <name>]",
  "  scout setup telemetry [--status | --dry-run | --apply] [--endpoint <url>]",
  "",
  "Configure project discovery, install bundled skills (scout, scout-computer, scout-skills, scout-swarm),",
  "register Scout MCP for detected hosts (skip with --no-mcp), and start the local broker.",
  "Use --dry-run with Bun to preview setup writes and skips without changing the host.",
  "Private app readiness is not required. Repeat --source-root to add workspace roots.",
  "",
  "Host quick setup (<host>):",
  "  claude, codex, antigravity, cursor, opencode, hermes, pi, grok, zed, t3, claude-desktop",
  "  Wires that host's skills, MCP server, hooks/statusline, and reports or installs (--plugin) its Scout plugin.",
  "",
  "External personal assistants (<host>):",
  "  muse, openclaw",
  "  Prints direct Tailscale guest-pairing steps, agent guide URLs, and optional remote-client instructions.",
  "",
  "Use scout doctor to inspect readiness without requesting setup.",
  "",
  QUICK_LINKS,
].join("\n");

function flagValue(args, index, flag) {
  const inline = args[index].startsWith(flag + "=");
  const value = inline ? args[index].slice(flag.length + 1) : args[index + 1];
  if (!value?.trim() || (!inline && value.startsWith("-"))) throw new Error(`missing value for ${flag}`);
  return { value, nextIndex: inline ? index : index + 1 };
}

export function parseUpCommandOptions(args) {
  const fields = { "--name": "agentName", "--harness": "harness", "--model": "model", "--provider": "provider", "--reasoning-effort": "reasoningEffort", "--effort": "reasoningEffort", "--permission-profile": "permissionProfile" };
  const options = { target: null };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") continue;
    const flag = arg.split("=")[0];
    if (Object.hasOwn(fields, flag)) {
      const parsed = flagValue(args, index, flag);
      options[fields[flag]] = parsed.value;
      index = parsed.nextIndex;
    } else if (arg.startsWith("-")) {
      throw new Error(`unexpected argument for up: ${arg}`);
    } else if (options.target !== null) {
      throw new Error(`unexpected arguments for up: ${args.join(" ")}`);
    } else options.target = arg;
  }
  if (!options.target?.trim()) throw new Error(UP_HELP);
  return options;
}

export function parseSetupCommandOptions(args, defaultCurrentDirectory) {
  let currentDirectory = defaultCurrentDirectory;
  const sourceRoots = [];
  let defaultHarness = null;
  let installMcp = true;
  let dryRun = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") continue;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--no-mcp") {
      installMcp = false;
      continue;
    }
    const flag = arg.split("=")[0];
    if (!["--context-root", "--source-root", "--default-harness"].includes(flag)) {
      throw new Error(`unexpected arguments for setup: ${args.join(" ")}`);
    }
    const parsed = flagValue(args, index, flag);
    index = parsed.nextIndex;
    if (flag === "--context-root") currentDirectory = resolve(parsed.value);
    else if (flag === "--source-root") sourceRoots.push(resolve(parsed.value));
    else {
      if (!["claude", "codex", "cursor", "grok", "pi", "opencode", "devin", "antigravity"].includes(parsed.value)) {
        throw new Error(`invalid default harness: ${parsed.value}`);
      }
      defaultHarness = parsed.value;
    }
  }
  return { currentDirectory, sourceRoots, defaultHarness, installMcp, dryRun };
}

export const INSTALL_HELP = [
  "scout desktop install — install or update the signed Scout desktop apps",
  "",
  "Usage:",
  "  scout desktop install                 # install or update Scout Desktop (/Applications/Scout.app)",
  "  scout desktop install legacy          # install or update the retired Swift Scout.app",
  "  scout desktop install --check         # report installed vs latest, install nothing",
  "  scout desktop install --version <tag> # install a specific release (e.g. 0.7.1 or v0.7.1)",
  "  scout desktop install --force         # reinstall even if already up to date",
  "  scout desktop install --no-restart    # do not relaunch the app after installing",
  "  scout desktop install legacy --candidate <receipt.json> --dmg <file> # explicit local signed candidate",
  "  scout desktop update [--check]        # update only the apps that are already installed",
  "  Aliases: -f = --force; --tag <tag> = --version <tag>",
  "",
  "  On Linux, `scout install` updates core like `scout update` (including --check).",
  "  On macOS, `scout install` and `scout app install` are aliases of `scout desktop install`.",
  "  `scout install --all` brings the CLI, runtime, app and web app to the release.",
  "  `scout install --all --force` also reinstalls current parts and moves held ones onto it.",
  "",
  "Behavior:",
  "  The latest Scout Desktop is the release named by",
  "  https://openscout.app/desktop-release.json; its DMG must come from the",
  "  openscout-app/scout GitHub releases. The latest Swift Scout.app is GitHub's",
  "  latest release. Downloads the signed + notarized DMG",
  "  (Scout-<version>-arm64.dmg for Scout Desktop, OpenScout.dmg for the Swift",
  "  app), verifies the published byte size and sha256 digest when GitHub or the",
  "  feed provides one, then codesign and Gatekeeper-assess the DMG before mounting.",
  "  The app must match its pinned bundle id and Team ID, pass codesign --deep",
  "  --strict, and pass Gatekeeper execute after staging. A bundle already at",
  "  the install path is replaced only when it is the same app (Scout Desktop",
  "  may also replace the retired Swift app); anything else is left alone.",
  "  A running copy of the installed app, with the helpers inside it (and, for",
  "  the Swift app, stale ScoutMenu helpers from other checkouts) is stopped",
  "  first; replacement is staged and rolled back on failure.",
  "  Quarantine attributes are not cleared.",
  "",
  "  The apps connect to the local service from @openscout/scout. Install it",
  "  with `bun add -g @openscout/scout`; update it and the service with",
  "  `scout update`.",
  "",
  "  --all installs, in order: the @openscout/scout package with bun, then the",
  "  runtime service from that package, then the app, then the full web app",
  "  when one is installed. Each step after the package runs from the new",
  "  package. The service keeps its network and mesh settings. Restarting it",
  "  interrupts agent turns in flight.",
  "  Without --force, a part that runs from a checkout is held and reported:",
  "  a `scout` command linked to a checkout, or a runtime service started from",
  "  one. --force moves it onto the release and keeps a copy of the service",
  "  file in ~/.openscout/backup. --check reports what would change.",
  "  The normal macOS local service requires Bun 1.5.0 or newer.",
  "",
  QUICK_LINKS,
].join("\n");

// Return help or validate the complete lexical grammar before service maintenance.
export function preflightLifecycle(argv, currentDirectory = process.cwd(), { runtimeHost = "auto" } = {}) {
  const input = parseScoutArgv(extractInstanceFlag(argv).argv);
  if (input.versionRequested) return null;
  let { command, args } = input;
  if (command === "relay") { command = args[0] ?? null; args = args.slice(1); }
  if (command === "doctor" && (input.helpRequested || args.includes("--help") || args.includes("-h"))) {
    // Bun/launcher JSON help stays with the declarative registry. Node's
    // headless entry has no structured-help surface; return its honest text.
    if (input.outputMode === "json" && runtimeHost !== "node") return null;
    return runtimeHost === "node" ? NODE_DOCTOR_HELP : DOCTOR_HELP;
  }
  // Structured help comes from the command registry, never a lifecycle handler.
  if (input.outputMode === "json" && input.helpRequested) return null;
  // Installation help is also available before Bun or a runtime bundle exists.
  // Actual install parsing and execution stay with the install command handler.
  if (command === "install" && (input.helpRequested || args.some(arg => ["help", "--help", "-h"].includes(arg)))) return INSTALL_HELP;
  if (!["setup", "up", "desktop", "app"].includes(command)) return null;
  const isDesktop = command === "desktop" || command === "app";
  const appInstallVerb = isDesktop && APP_INSTALL_ACTIONS.includes(args.find((arg) => !arg.startsWith("-")));
  const setupSubcommand = command === "setup" && typeof args[0] === "string" && SETUP_SUBCOMMANDS.includes(args[0].toLowerCase());
  if (setupSubcommand) return null;
  if (appInstallVerb && (input.helpRequested || args.some(arg => ["help", "--help", "-h"].includes(arg)))) return INSTALL_HELP;
  if (input.helpRequested || args.includes("--help") || args.includes("-h") || (isDesktop && args.includes("help"))) {
    return isDesktop ? renderAppCommandHelp() : command === "up" ? UP_HELP : SETUP_HELP;
  }
  // Install and update flags are validated by their handler.
  if (appInstallVerb) return null;
  if (isDesktop) parseAppCommand(args);
  else if (command === "up") parseUpCommandOptions(args);
  else if (parseSetupCommandOptions(args, currentDirectory).dryRun && runtimeHost === "node") {
    throw new Error("Setup preview requires Bun. Run scout setup --dry-run with Bun.");
  }
  return null;
}
