import { assessScoutSetupCompletion } from "../../lib/core/setup/readiness.ts";
import { SETUP_HELP } from "../../../bin/lifecycle-preflight.mjs";

import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseSetupCommandOptions } from "../options.ts";
import { runScoutSetup } from "../../lib/core/setup/service.ts";
import { renderScoutSetupReport } from "../../lib/ui/terminal/setup.ts";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";
import { ensureOperatorAttributionKey } from "@openscout/runtime/mesh";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { installScoutSkillToHarnesses } from "@openscout/runtime/setup";
import { defaultOperatorAttributionKeyFile } from "@openscout/runtime/mesh/local-auth";
import { nodeIdentityPath } from "@openscout/runtime/mesh/node-identity";
import { resolveBrokerServiceAdapter } from "@openscout/runtime/broker-process-manager";
import { isProdOpenScoutInstance, resolveOpenScoutInstanceName } from "@openscout/runtime/instance";
import { isClaudeStatuslineWrapperIsolatedFromSettings, resolveClaudeStatuslineWrapperPath } from "@openscout/runtime/claude-statusline";
import { reconcileBundledExtensions } from "../../lib/host/reconcile.ts";
import { scoutTuiNeedsDownload, SCOUT_TUI_INSTALL_OFFER } from "./tui.ts";
import { installScoutMcpForHosts, resolveExecutableFromSearchPath } from "./mcp-install.ts";
import {
  ALL_AUTO_MCP_HOSTS,
  buildSetupHostHints,
  normalizeSetupHost,
  runHostSetupCommand,
  type HostMcpSetupOutcome,
} from "./host-setup.ts";
import { runSetupTelemetryCommand } from "./setup-telemetry.ts";

const AGENTS_MD_HELP = `scout setup agents-md — add Scout's pointer block to this project's AGENTS.md

  scout setup agents-md            add (or refresh) the block, between <!-- scout:begin/end --> markers
  scout setup agents-md --codex    add (or refresh) the block in Codex's ~/.codex/AGENTS.md
  scout setup agents-md --dry-run  print what the file would become
  scout setup agents-md --remove   take the block out; nothing else in the file changes

The block is short and points at Scout's help and skill names, so every harness
that reads AGENTS.md knows to use Scout for other agents and other machines
(even when a host hides SKILL.md descriptions). Project files only unless
--codex is passed: it refuses ~/AGENTS.md.`;

const PERMISSIONS_HELP = `scout setup permissions — print a narrow allow list for Scout's read-only MCP tools

  scout setup permissions [--server <name>]   (default server name: scout)

Prints only; it never edits settings. Paste the entries into permissions.allow in
the settings file you choose. Tools that send or start work (ask, reply)
are not on it and keep the harness's normal approval.`;

async function runSetupSubcommand(context: ScoutCommandContext, args: string[]): Promise<boolean> {
  const sub = args[0];
  const hostTarget = normalizeSetupHost(sub);
  if (hostTarget) {
    await runHostSetupCommand(context, hostTarget, args.slice(1));
    return true;
  }
  if (sub === "telemetry") {
    await runSetupTelemetryCommand(context, args.slice(1));
    return true;
  }
  if (sub !== "agents-md" && sub !== "permissions") return false;
  const rest = args.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    context.output.writeText(sub === "agents-md" ? AGENTS_MD_HELP : PERMISSIONS_HELP);
    return true;
  }
  const { runAgentGuide, runCodexAgentGuide, claudeAllowList, SCOUT_READ_ONLY_TOOLS } = await import("../../lib/core/setup/agent-guide.ts");
  if (sub === "agents-md") {
    const unknown = rest.filter((arg) => arg !== "--remove" && arg !== "--dry-run" && arg !== "--codex");
    if (unknown.length > 0) throw new Error(`unexpected argument for setup agents-md: ${unknown[0]}`);
    const result = rest.includes("--codex")
      ? runCodexAgentGuide({
          homeDirectory: context.env.HOME?.trim() || undefined,
          remove: rest.includes("--remove"),
          dryRun: rest.includes("--dry-run"),
        })
      : runAgentGuide({
          directory: defaultScoutContextDirectory(context),
          remove: rest.includes("--remove"),
          dryRun: rest.includes("--dry-run"),
        });
    context.output.writeValue(result, (value) => {
      const verb = {
        added: "Added the Scout block to",
        updated: "Refreshed the Scout block in",
        unchanged: "The Scout block is already current in",
        removed: "Removed the Scout block from",
        absent: "No Scout block in",
      }[value.change];
      return value.dryRun ? `${value.path} would become:\n\n${value.preview}` : `${verb} ${value.path}`;
    });
    return true;
  }
  const serverIndex = rest.indexOf("--server");
  const server = serverIndex >= 0 ? rest[serverIndex + 1]?.trim() : undefined;
  if (serverIndex >= 0 && !server) throw new Error("missing value for --server");
  const allow = claudeAllowList(server || "scout");
  context.output.writeValue({ readOnlyTools: [...SCOUT_READ_ONLY_TOOLS], claude: { permissions: { allow } } }, () => [
    "Read-only Scout tools a harness can allow without a prompt (printed only; nothing was changed):",
    "",
    JSON.stringify({ permissions: { allow } }, null, 2),
    "",
    "Claude Code: merge into permissions.allow in the settings file you choose.",
    "Codex and others: allow the same tool names in that client's MCP approval settings.",
  ].join("\n"));
  return true;
}

export async function runSetupCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (await runSetupSubcommand(context, args)) return;
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(SETUP_HELP);
    return;
  }
  const options = parseSetupCommandOptions(args, defaultScoutContextDirectory(context));
  if (options.dryRun) {
    const env = context.env;
    const paths = resolveOpenScoutSupportPaths();
    const skills = (await installScoutSkillToHarnesses({ dryRun: true })).entries;
    const extensions = reconcileBundledExtensions({ env, dryRun: true });
    const instance = resolveOpenScoutInstanceName(env);
    const settings = join(env.HOME || homedir(), ".claude", "settings.json");
    const wrapper = resolveClaudeStatuslineWrapperPath();
    // Mirror the installer guards without invoking its login shell.
    const statusline = !isProdOpenScoutInstance(instance) && env.OPENSCOUT_STATUSLINE_INSTANCE?.toLowerCase() !== instance
      ? "skip: non-prod-instance"
      : isClaudeStatuslineWrapperIsolatedFromSettings(settings, wrapper)
        ? "skip: isolated-support-directory"
        : env.OPENSCOUT_SCOUT_COMMAND?.trim() || resolveExecutableFromSearchPath(["scout"], env)
          || process.argv[1]?.split("/").pop()?.startsWith("scout") || existsSync(join(import.meta.dir, "../../main.ts"))
          ? "write wrapper and update settings" : "skip: scout-cli-not-found";
    const key = defaultOperatorAttributionKeyFile(paths.supportDirectory);
    const identity = nodeIdentityPath(undefined, { env });
    const adapter = resolveBrokerServiceAdapter(env);
    const steps = [
      { kind: "project", target: options.currentDirectory, action: "ensure local configuration" },
      ...options.sourceRoots.map(target => ({ kind: "source-root", target, action: "add to discovery" })),
      ...(options.defaultHarness ? [{ kind: "default-harness", target: options.defaultHarness, action: "select" }] : []),
      { kind: "settings", target: paths.settingsPath, action: "update onboarding and project discovery" },
      { kind: "catalog", target: paths.harnessCatalogPath, action: "refresh" },
      { kind: "registry", target: paths.relayAgentsRegistryPath, action: "refresh" },
      { kind: "ledger", target: paths.managedInstallsPath, action: "record managed installs" },
      ...skills.map(entry => ({ kind: "skill", target: entry.target, action: existsSync(entry.target) ? "refresh" : "write" })),
      { kind: "statusline", target: [settings, wrapper].join(", "), action: statusline },
      { kind: "operator-key", target: key, action: existsSync(key) ? "skip: retain existing key" : "create owner-only key" },
      { kind: "identity", target: identity, action: existsSync(identity) ? "skip: retain existing identity" : "initialize on runtime start" },
      { kind: "service", target: adapter, action: adapter === "headless-foreground"
        ? "skip start; show foreground handoff if offline" : "start if unhealthy; skip if healthy" },
      { kind: "runtime", target: "broker", action: "verify health and request mesh discovery when reachable" },
    ];
    const mcp = setupMcp(context, options.installMcp, true);
    const preview = { schema: "scout.setup.plan/v1", dryRun: true, steps, extensions, mcp,
      currentDirectory: options.currentDirectory, sourceRoots: options.sourceRoots, defaultHarness: options.defaultHarness };
    context.output.writeValue(preview, () => [
      "Scout setup preview (dry run; no changes)",
      ...extensions.map(ext => `extension ${ext.name}: ${ext.status}`),
      ...steps.map(step => `${step.kind} ${step.target}: ${step.action}`),
      ...mcp.map(item => `MCP ${item.host}: ${item.status === "installed" ? "would install" : item.status} - ${item.detail}`),
    ].join("\n"));
    return;
  }
  const bundledExtensions = reconcileBundledExtensions({ env: context.env });
  // Only explicit --source-root flags change discovery. Leave existing roots
  // and automatic local discovery alone on every other setup invocation.
  // The runtime and the operator's own surfaces (web, pairing) sign
  // operator-only requests with this key: Continue/Hold, permission answers.
  // Created once, owner-only; agents never receive it.
  const operatorKey = ensureOperatorAttributionKey(resolveOpenScoutSupportPaths().supportDirectory);
  const report = await runScoutSetup(options);
  const mcpOutcomes = options.installMcp ? setupMcp(context, true, false) : [];
  const hostGuides = buildSetupHostHints(mcpOutcomes);
  const fullReport = {
    ...report,
    ...(bundledExtensions.length > 0 ? { bundledExtensions } : {}),
    ...(mcpOutcomes.length > 0 ? { mcp: mcpOutcomes } : {}),
    ...(hostGuides.length > 0 ? { hostGuides } : {}),
  };
  const completion = assessScoutSetupCompletion({ ...fullReport,
    failures: [
      ...fullReport.scoutSkill.entries.filter((entry) => entry.status === "error")
        .map((entry) => entry.error ?? `Skill install failed: ${entry.id}`),
      ...(fullReport.claudeStatusline.status === "error"
        ? [fullReport.claudeStatusline.error ?? "Claude statusline install failed"] : []),
    ],
  });
  context.output.writeValue({ schema: "scout.setup.v2", ...fullReport, ...completion }, (value) => renderScoutSetupReport(value, completion));
  if (completion.outcome === "failed") process.exitCode = 1;
  // The runtime reads the key at start, so a running one needs a restart.
  if (context.output.mode !== "json" && operatorKey.created) {
    context.output.writeText("Operator approvals (Continue, Hold, permission answers) turn on after a runtime restart: scout app restart");
  } else if (context.output.mode !== "json" && operatorKey.problem) {
    context.output.writeText(`Operator approvals are off: ${operatorKey.file}: ${operatorKey.problem}. Remove the file, then run scout setup and scout app restart.`);
  }
  // An offer only; setup never downloads it.
  if (context.output.mode !== "json" && scoutTuiNeedsDownload({ env: context.env, cwd: options.currentDirectory })) {
    context.output.writeText(SCOUT_TUI_INSTALL_OFFER);
  }
}

export function setupMcp(context: ScoutCommandContext, enabled: boolean, dryRun: boolean): HostMcpSetupOutcome[] {
  return ALL_AUTO_MCP_HOSTS.map(host => {
    if (!enabled) return { host, status: "skipped", detail: "Disabled by --no-mcp." };
    try {
      return installScoutMcpForHosts({ env: context.env, hosts: [host], force: false, dryRun, context })[0]!;
    } catch (error) {
      return { host, status: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  });
}
