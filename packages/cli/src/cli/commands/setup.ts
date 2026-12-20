import { assessScoutSetupCompletion } from "../../lib/core/setup/readiness.ts";
import { SETUP_HELP } from "../../../bin/lifecycle-preflight.mjs";

import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseSetupCommandOptions } from "../options.ts";
import { runScoutSetup } from "../../lib/core/setup/service.ts";
import { renderScoutSetupReport } from "../../lib/ui/terminal/setup.ts";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";
import { ensureOperatorAttributionKey } from "@openscout/runtime/mesh";
import { loadHostInventory } from "../../lib/host/inventory.ts";
import { planHostRepair } from "../../lib/host/repair.ts";
import { reconcileBundledExtensions } from "../../lib/host/reconcile.ts";
import { scoutTuiNeedsDownload, SCOUT_TUI_INSTALL_OFFER } from "./tui.ts";
import { installScoutMcpForHosts } from "./mcp-install.ts";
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
    const inventory = await loadHostInventory({ env: context.env });
    const plan = planHostRepair(inventory, { yes: false, force: false });
    const extensions = reconcileBundledExtensions({ env: context.env, dryRun: true });
    const preview = {
      schema: "scout.setup.plan/v1",
      dryRun: true,
      verdict: inventory.verdict,
      complete: inventory.complete,
      nextAction: inventory.nextAction,
      extensions,
      ...plan,
    };
    context.output.writeValue(preview, () => [
      "Scout setup preview (dry run — no files or services changed)",
      `Host verdict: ${inventory.verdict}${inventory.complete ? "" : " (incomplete)"}`,
      ...extensions.map((ext) => `extension ${ext.name}: ${ext.status}`),
      ...plan.steps.map((step) => `plan: ${step.kind} ${step.target} — ${step.reason}`),
      ...plan.holds.map((step) => `held: ${step.kind} ${step.target} — ${step.reason}`),
      ...plan.proposals.map((step) => `proposal: ${step.reason} (${step.command ?? "scout doctor --fix --yes --force"})`),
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
  let mcpOutcomes: HostMcpSetupOutcome[] = [];
  if (options.installMcp) {
    try {
      mcpOutcomes = installScoutMcpForHosts({
        env: context.env,
        hosts: [...ALL_AUTO_MCP_HOSTS],
        force: false,
        dryRun: false,
        context,
      });
    } catch {
      mcpOutcomes = [];
    }
  }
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
