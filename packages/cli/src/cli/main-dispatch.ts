import { removedScoutVerbError } from "./removed-verbs.ts";
import { selectedScoutExtensionInvocation } from "./extensions/extension-context.ts";
import { resolveEffectiveLocalConfig, resolveBrokerControlUrl } from "@openscout/runtime/local-config";
import { resolveOpenScoutScoutHome } from "@openscout/runtime/support-paths";
import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { homedir } from "node:os";
import { parseScoutArgv } from "./argv.ts";
import { isGuideFlag, isGuideQuestion } from "./bare-scout.ts";
import { hasVersionDriftFlag, validateVersionArgs, VERSION_HELP } from "../../bin/lifecycle-preflight.mjs";
import { resolveCliVersionInfo } from "./version.ts";
import { createScoutCommandContext, defaultScoutContextDirectory } from "./context.ts";
import { ScoutCliError } from "./errors.ts";
import { resolveReservedScoutExtension, ScoutCommandUnavailableError, renderScoutCommandUnavailable } from "./command-unavailable.ts";
import { loadScoutCommandHandler } from "./commands/index.ts";
import { renderScoutHelp } from "./help.ts";
import { hasHelpFlagBeforeSeparator } from "./help-flag.ts";
import { findScoutCommandRegistration, unknownScoutCommandMessage } from "./registry.ts";
import { findScoutExtension, runScoutExtension, scoutExtensionEnv } from "./extensions/extensions.ts";
import {
  normalizeCliBinaryMtimeMs,
  shouldEnsureBrokerUptodateForCommand,
} from "./uptodate.ts";
import { brokerUpdateDebugEnabled, ensureBrokerUptodate } from "./broker-update.ts";
import { exitAfterCompletedCommand } from "./completed-command-exit.ts";
import { stripTerminalControls } from "../lib/ui/terminal/plain.ts";
import { SCOUT_APP_VERSION } from "../lib/shared/product.ts";

async function main() {
  const input = parseScoutArgv(process.argv.slice(2));
  const context = createScoutCommandContext({ outputMode: input.outputMode });
  let command = input.command;
  let commandArgs = input.args;

  if (command === "__doctor-check") {
    const { collectDoctorCheck, DOCTOR_CHECK_NAMES } = await import("./doctor-checks.ts");
    const name = commandArgs[0];
    if (commandArgs.length !== 1 || !DOCTOR_CHECK_NAMES.some(candidate => candidate === name)) throw new ScoutCliError("invalid diagnostic check");
    context.output.writeText(JSON.stringify(await collectDoctorCheck(name as typeof DOCTOR_CHECK_NAMES[number], context)));
    process.exit(0);
  }

  if (input.versionRequested) {
    if (input.helpRequested) {
      context.output.writeText(VERSION_HELP);
      return;
    }
    try {
      validateVersionArgs(input);
    } catch (error) {
      throw new ScoutCliError(error instanceof Error ? error.message : String(error));
    }
    if (hasVersionDriftFlag(input)) {
      const { collectVersionDrift, renderVersionDriftReport } = await import("../lib/host/version-drift.ts");
      const report = await collectVersionDrift({ env: context.env });
      context.output.writeValue(report, renderVersionDriftReport);
      return;
    }
    const info = resolveCliVersionInfo();
    context.output.writeValue(info, (value) => value.version);
    return;
  }
  if (input.helpRequested && command && command !== "--detail") {
    commandArgs = ["--help", ...commandArgs];
  } else if ((!command || isGuideFlag(command) || opensGuideWithQuestion(command, commandArgs, context.env)) && !input.helpRequested) {
    // A bare `scout` opens the guide; only --json or SCOUT_NO_GUIDE=1 prints help.
    // `scout --model opus --effort high` opens it with that pick, as `claude --model` does,
    // and `scout how do I start` opens it with that asked, as `claude "…"` does.
    const { bareScoutAction, parseGuideFlags } = await import("./bare-scout.ts");
    let flags: ReturnType<typeof parseGuideFlags> = {};
    try {
      flags = command ? parseGuideFlags([command, ...commandArgs]) : {};
    } catch (error) {
      throw new ScoutCliError(error instanceof Error ? error.message : String(error));
    }
    const action = bareScoutAction({
      stdinIsTty: Boolean(process.stdin.isTTY),
      stdoutIsTty: Boolean(process.stdout.isTTY),
      outputMode: input.outputMode,
      env: context.env,
    });
    if (action !== "guide" && flags.question) {
      throw new ScoutCliError(`The guide is off here (--json or SCOUT_NO_GUIDE). To ask from a script: scout -p "${flags.question}"`);
    }
    if (action === "guide") {
      const { runScoutGuide } = await import("./guide/guide.ts");
      const { readHarnessOrder } = await import("./commands/prompt.ts");
      await runScoutGuide(context, SCOUT_APP_VERSION, { harnessOrder: () => readHarnessOrder(context) }, undefined, flags);
    } else {
      context.output.writeText(renderScoutHelp(SCOUT_APP_VERSION));
    }
    return;
  } else if (input.helpRequested || !command) {
    context.output.writeText(renderScoutHelp(SCOUT_APP_VERSION, command === "--detail"));
    return;
  }

  // `scout -p "…"` is `scout prompt "…"`, as in `claude -p`.
  if (command === "-p" || command === "--print") command = "prompt";

  if (command === "relay") {
    command = commandArgs[0] ?? null;
    commandArgs = commandArgs.slice(1);
    if (!command || command === "help" || command === "--help" || command === "-h") {
      context.output.writeText(renderScoutHelp(SCOUT_APP_VERSION));
      return;
    }
  }

  const removed = removedScoutVerbError(command, commandArgs);
  if (removed) throw removed;

  // Resolve reserved extensions before maintenance can refresh/restart core.
  const registration = findScoutCommandRegistration(command);
  const reservedExtension = registration?.provider === "extension"
    ? resolveReservedScoutExtension(registration, context.env) : undefined;

  const dispatchExtension = reservedExtension ?? (!registration ? findScoutExtension(command, context.env) : undefined);
  if (dispatchExtension?.refused) throw new ScoutCliError(dispatchExtension.refused);
  const brokerUrl = dispatchExtension?.api === 2 ? context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl() : "";
  const frame = dispatchExtension?.api === 2
    ? (await import("./extensions/extension-context-runner.ts")).prepareScoutExtensionContext({ extension: dispatchExtension, env: context.env,
      selection: selectedScoutExtensionInvocation(), brokerUrl, ports: resolveEffectiveLocalConfig().ports,
      cli: { version: SCOUT_APP_VERSION, executable: process.argv[1]!, runtimeExecutable: process.execPath,
        output: input.outputMode === "json" ? "json" : "plain", cwd: context.cwd } })
    : undefined;

  // Help and diagnostics must not refresh/restart the service they describe.
  if (dispatchExtension?.api !== 2 && command !== "brief" && command !== "radar" && command !== "peek" && command !== "observer" && command !== "observers" && shouldEnsureBrokerUptodateForCommand(command, commandArgs)) {
    await ensureBrokerUptodate({
      checkpointPath: cliMtimeCheckpointPath(),
      debug: brokerUpdateDebugEnabled(context.env),
      readCurrentMtime: readCurrentCliMtime,
      report: (message) => context.stderr(message),
      restart: async () => (await import("./scoutd.ts")).runNativeScoutdJson("restart"),
      status: async () => (await import("./scoutd.ts")).runNativeScoutdJson("status", { timeoutMs: 5_000 }),
    });
  }

  if (!registration && (command === "need" || command === "attention")) {
    throw new ScoutCliError(command === "need"
      ? "scout need has been replaced by scout ask --operator <text>"
      : "scout attention has been replaced by scout status --all --blocked; use scout diff for repository changes");
  }
  if (!registration || registration.provider === "extension") {
    // Built-ins are never shadowed; extensions fill verbs the core does not own.
    const extension = dispatchExtension;
    if (extension?.refused) throw new ScoutCliError(extension.refused);
    if (extension) {
      process.exitCode = await runScoutExtension(extension, commandArgs, scoutExtensionEnv({
        env: context.env,
        extension,
        cliVersion: SCOUT_APP_VERSION,
        outputMode: input.outputMode === "json" ? "json" : "plain",
        brokerUrl: frame ? brokerUrl : context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(),
      }), frame ? { frame, selectionEnv: context.env } : undefined);
      return;
    }
  }
  if (!registration) {
    if (hasHelpFlagBeforeSeparator(commandArgs)) {
      throw new ScoutCliError(unknownScoutCommandMessage(command, SCOUT_APP_VERSION));
    }
    // Never turn harness hook invocations or hook verbs into implicit asks:
    // spawning a new agent from inside a harness hook creates a fork bomb.
    const reservedHookVerbs = new Set(["hook", "hooks", "lifecycle", "permission-hook"]);
    if (
      reservedHookVerbs.has(command)
      || Boolean(context.env.CLAUDE_HOOK_EVENT_NAME?.trim())
      || Boolean(context.env.CODEX_HOOK_EVENT_NAME?.trim())
      || context.env.OPENSCOUT_HOOK_SUBPROCESS === "1"
    ) {
      throw new ScoutCliError(unknownScoutCommandMessage(command, SCOUT_APP_VERSION));
    }
    const implicitPromptArgs = [command, ...commandArgs];
    const routeFlags = ["--to", "--operator", "--channel", "--project", "--ref", "--continue",
      "--role", "--harness", "--runtime", "--profile", "--model", "--effort", "--reasoning-effort", "--session", "--new", "--on", "--host"];
    const literal = implicitPromptArgs.indexOf("--");
    const routeArgs = literal < 0 ? implicitPromptArgs : implicitPromptArgs.slice(0, literal);
    if (!command.startsWith("@") && !routeArgs.some(arg => routeFlags.includes(arg.split("=")[0]!))) {
      throw new ScoutCliError(unknownScoutCommandMessage(command, SCOUT_APP_VERSION));
    }
    const { parseImplicitAskCommandOptions } = await import("./options.ts");
    const options = parseImplicitAskCommandOptions(implicitPromptArgs, defaultScoutContextDirectory(context));
    await adoptOperatorTerminalKeyFor("ask", commandArgs, context.env);
    const { runAskWithOptions } = await import("./commands/ask.ts");
    await runAskWithOptions(context, options);
    await exitAfterCompletedCommand("ask");
    return;
  }

  if (registration.status === "deprecated" && registration.deprecationMessage) {
    context.stderr(`warning: ${registration.deprecationMessage}`);
  }

  const resolvedCommand = registration.canonicalName ?? registration.name;
  if (resolvedCommand === "ask" && hasHelpFlagBeforeSeparator(commandArgs)) {
    const { renderAskCommandHelp } = await import("./commands/ask-help.ts");
    context.output.writeText(renderAskCommandHelp());
    return;
  }
  const handler = resolvedCommand === "brief"
    ? (await import("./commands/brief.ts")).runBriefCommand
    : resolvedCommand === "radar"
      ? (await import("./commands/radar.ts")).runRadarCommand
    : resolvedCommand === "peek"
      ? (await import("./commands/peek.ts")).runPeekCommand
      : await loadScoutCommandHandler(resolvedCommand as Parameters<typeof loadScoutCommandHandler>[0]);
  await adoptOperatorTerminalKeyFor(resolvedCommand, commandArgs, context.env);
  await handler(context, commandArgs);
  await exitAfterCompletedCommand(resolvedCommand, commandArgs);
}

/**
 * A person's own terminal signs with the instance's setup key, in memory only
 * (see operator-terminal-attribution.ts for who counts and which commands never do).
 * Every command claims the operator only on a request that key signs.
 */
async function adoptOperatorTerminalKeyFor(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  if (hasHelpFlagBeforeSeparator(args)) return;
  const { adoptOperatorTerminalKey, installUnsignedOperatorClaimPolicy } = await import("./operator-terminal-attribution.ts");
  installUnsignedOperatorClaimPolicy(env);
  await adoptOperatorTerminalKey(command, {
    env,
    stdinIsTty: Boolean(process.stdin.isTTY),
    stdoutIsTty: Boolean(process.stdout.isTTY),
  });
}

/** Cached scout shim path — resolved once per process. */
let _scoutBinPath: string | null = null;

function getScoutBinPath(): string {
  if (_scoutBinPath) return _scoutBinPath;
  const envBin = process.env.SCOUT_CLI_BIN?.trim();
  // Under Bun or Node, execPath identifies the interpreter, not the shim.
  const candidates = [
    envBin,
    basename(process.execPath) === "scout" ? process.execPath : undefined,
    join(homedir(), ".bun", "bin", "scout"),
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => join(dir, "scout")),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      accessSync(candidate, constants.X_OK);
      if (!statSync(candidate).isFile()) continue;
      _scoutBinPath = candidate;
      return candidate;
    } catch {
      // Missing or not executable; keep searching.
    }
  }
  return "";
}

function readCurrentCliMtime(): number | null {
  try {
    return normalizeCliBinaryMtimeMs(statSync(getScoutBinPath()).mtimeMs);
  } catch {
    return null;
  }
}

function cliMtimeCheckpointPath(): string {
  return join(resolveOpenScoutScoutHome(), "cli-mtime");
}

/**
 * Words that are no command, no extension and no removed verb, and read as a
 * question (`isGuideQuestion`), open the guide with that question asked.
 */
function opensGuideWithQuestion(command: string, args: string[], env: NodeJS.ProcessEnv): boolean {
  if (!isGuideQuestion([command, ...args])) return false;
  if (findScoutCommandRegistration(command) || removedScoutVerbError(command, args)) return false;
  return !findScoutExtension(command, env);
}

try {
  await main();
} catch (error) {
  if (error instanceof ScoutCommandUnavailableError) {
    if (process.argv.includes("--json")) {
      process.stderr.write(JSON.stringify(error.toJSON()) + "\n");
    } else {
      console.error(renderScoutCommandUnavailable(error, false));
    }
    process.exit(error.exitCode);
  }
  // An error can quote another machine's name or answer.
  const message = stripTerminalControls(error instanceof Error ? error.message : String(error));
  console.error(`error: ${message}`);
  process.exit(1);
}
