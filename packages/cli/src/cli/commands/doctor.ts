import { loadScoutCoreReport, resolveScoutCoreReportTarget } from "../../lib/core/setup/readiness.ts";
import { loadHarnessCatalogSnapshot } from "@openscout/runtime/harnesses";
import { DOCTOR_HELP } from "../../../bin/lifecycle-preflight.mjs";
import {
  assessDoctorChecks,
  collectDoctorCheck,
  coreServiceStateToDoctorState,
  doctorBunReport,
  doctorExitCode,
  doctorHostCheck,
  doctorNativeCheck,
  DOCTOR_CHECK_NAMES,
  runDoctorCheck,
  renderDoctorCheck,
  renderDoctorAssessment,
} from "../doctor-checks.ts";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseDoctorCommandOptions } from "../options.ts";
import {
  loadScoutDoctorReport,
} from "../../lib/core/setup/service.ts";
import { resolveScoutWorkspaceRoot } from "../../lib/shared/paths.ts";
import { scoutTuiNeedsDownload, SCOUT_TUI_INSTALL_OFFER } from "./tui.ts";
import {
  loadNativeScoutdDoctorReport,
  renderNativeScoutdDoctorSection,
} from "../scoutd.ts";
import {
  formatScoutDoctorStreamedProjectEntry,
  renderScoutDoctorStreamingLead,
  renderScoutDoctorTailAfterStream,
} from "../../lib/ui/terminal/setup.ts";
import { deriveOpenScoutInstanceLayout, resolveBrokerControlUrl } from "@openscout/runtime/config";
import { executeHostRepair, planHostRepair } from "../../lib/host/repair.ts";
import { createHostInventoryDeps, HOST_FACET_IDS, loadHostInventory, type HostInstallState, type HostInventory } from "../../lib/host/inventory.ts";

const DOCTOR_JSON_SCHEMA = "scout.doctor.core/v1" as const;

function writeDoctorJsonLine(context: ScoutCommandContext, payload: Record<string, unknown>): void {
  context.output.writeText(`${JSON.stringify({ schema: DOCTOR_JSON_SCHEMA, scope: "core", instance: doctorInstanceSummary(), bun: doctorBunReport(), ...payload })}\n`);
}

/** Which OpenScout instance (OPENSCOUT_INSTANCE / --instance) doctor is checking. */
function doctorInstanceSummary(): { name: string; brokerUrl: string; root: string | null } {
  const layout = deriveOpenScoutInstanceLayout();
  return { name: layout.name, brokerUrl: resolveBrokerControlUrl(), root: layout.root };
}

function renderDoctorInstanceLine(): string {
  const instance = doctorInstanceSummary();
  return `Instance: ${instance.name} (broker ${instance.brokerUrl}${instance.root ? `, root ${instance.root}` : ""})`;
}

export function renderDoctorCommandHelp(): string {
  return DOCTOR_HELP;
}

const HOST_INSTALL_MARK: Record<HostInstallState, string> = {
  installed: "installed", missing: "not installed", unknown: "unknown", "not-applicable": "n/a",
};

/** `scout doctor --host` for people: one line per part, then findings with their action hints. */
export function renderHostInventory(inventory: HostInventory): string {
  const lines = [`Host: ${inventory.verdict}${inventory.complete ? "" : " (incomplete)"} — ${inventory.platform}/${inventory.arch}`];
  for (const id of HOST_FACET_IDS) {
    const facet = inventory.facets[id];
    const mark = facet.verdict === "ok" ? (facet.install === "unknown" || facet.run === "unknown" ? "?" : "OK") : facet.verdict === "drift" ? "~" : "FAIL";
    lines.push(`${mark} ${id}: ${facet.summary || HOST_INSTALL_MARK[facet.install]}`);
    for (const finding of facet.findings) {
      lines.push(`  ${finding.verdict}: ${finding.message}`);
      for (const action of finding.actions) {
        lines.push(`    → ${action.kind} ${action.target}${action.command ? ` (${action.command})` : ""}`);
      }
    }
  }
  lines.push(`Ownership ledger: ${inventory.ledger.readable ? `${inventory.ledger.rows.length} row(s)` : "unreadable"} at ${inventory.ledger.path}`);
  if (inventory.nextAction) {
    lines.push(`Next: ${inventory.nextAction.command ?? "scout doctor --fix"} (${inventory.nextAction.code})`);
  }
  lines.push("Read-only: nothing was changed. Machine-readable: scout doctor --host --json.");
  return lines.join("\n");
}

async function runHostDoctor(context: ScoutCommandContext, outputJson: boolean): Promise<void> {
  const inventory = await loadHostInventory({ env: context.env, cwd: defaultScoutContextDirectory(context) });
  const check = doctorHostCheck(inventory);
  if (outputJson) {
    context.output.writeText(`${JSON.stringify(inventory)}\n`);
  } else {
    context.output.writeText(renderHostInventory(inventory));
  }
  process.exitCode = doctorExitCode(assessDoctorChecks([check]));
}

export async function runDoctorCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(renderDoctorCommandHelp());
    return;
  }
  const options = parseDoctorCommandOptions(args, defaultScoutContextDirectory(context));
  const outputJson = context.output.mode === "json" || options.json;
  if (options.capabilities) {
    const { codexCapabilityReport, renderCodexCapabilityReport } = await import("../codex-capability-report.ts");
    const report = await codexCapabilityReport(options.currentDirectory, context.env);
    context.output.writeText(outputJson ? JSON.stringify(report) : renderCodexCapabilityReport(report));
    process.exitCode = report.exitCode;
    return;
  }
  if (options.host) {
    await runHostDoctor(context, outputJson);
    return;
  }
  let repairFailed = false;
  if (options.fix) {
    const cwd = defaultScoutContextDirectory(context);
    const inventory = await loadHostInventory({ env: context.env, cwd });
    const plan = planHostRepair(inventory, options);
    const outcomes = options.dryRun ? [] : await executeHostRepair(plan, createHostInventoryDeps({ env: context.env, cwd }));
    const native = options.dryRun || !outputJson ? null : await loadNativeScoutdDoctorReport({ fix: true, yes: options.yes, env: context.env });
    const report = { schema: "scout.host.repair/v1", dryRun: options.dryRun, complete: inventory.complete,
      unknown: inventory.unknown, ledgerReadable: inventory.ledger.readable, ...plan, outcomes, native };
    if (outputJson) context.output.writeText(`${JSON.stringify(report)}\n`);
    else context.output.writeText([
      options.dryRun ? "Host repair preview (no changes)" : "Host repair",
      ...(!inventory.complete ? ["Incomplete inventory; unknown targets left alone."] : []),
      ...plan.steps.map((step, i) => `${outcomes[i]?.status ?? "planned"}: ${step.kind} ${step.target} — ${outcomes[i]?.error ?? step.reason}`),
      ...plan.holds.map((step) => `held: ${step.kind} ${step.target} — ${step.reason}`),
      ...plan.proposals.map((step) => `proposal: ${step.reason} Review before running: ${step.command}`),
    ].join("\n"));
    repairFailed = outcomes.some((result) => result.status === "failed") || native?.fix.entries.some((entry) => entry.status === "failed") === true;
    if (options.dryRun || outputJson) {
      process.exitCode = repairFailed ? 1 : inventory.complete ? 0 : 2;
      return;
    }
    // Plain --fix retains the detailed core assessment and native cleanup below.
  }
  const bun = doctorBunReport();
  if (!outputJson) {
    context.output.writeText(`${bun.supported ? "OK" : "FAIL"} Bun: ${bun.version ?? "not running"} (required >=${bun.minimum})${bun.supported ? "" : `; upgrade: ${bun.upgrade}`}`);
  }
  if (!outputJson && !options.detail && !options.fix) {
    context.output.writeText("Scout doctor — checking core readiness (6s per check)…");
    context.output.writeText(renderDoctorInstanceLine());
    const checks = await Promise.all(DOCTOR_CHECK_NAMES.map(async name => {
      const check = await runDoctorCheck(name, { cwd: options.currentDirectory, env: context.env });
      context.output.writeText(renderDoctorCheck(check));
      return check;
    }));
    const assessment = assessDoctorChecks(checks, bun.supported);
    context.output.writeText(renderDoctorAssessment(checks, bun.supported));
    // An offer only; doctor never downloads it.
    if (scoutTuiNeedsDownload({ env: context.env, cwd: options.currentDirectory })) {
      context.output.writeText(SCOUT_TUI_INSTALL_OFFER);
    }
    process.exitCode = doctorExitCode(assessment);
    return;
  }
  const repoRoot = (() => {
    try {
      return resolveScoutWorkspaceRoot({
        currentDirectory: options.currentDirectory,
        env: context.env,
      });
    } catch {
      return options.currentDirectory;
    }
  })();

  if (!outputJson) {
    context.output.writeText(
      renderScoutDoctorStreamingLead({
        repoRoot,
        currentDirectory: options.currentDirectory,
      }),
    );
    const report = await loadScoutDoctorReport({
      currentDirectory: options.currentDirectory,
      repoRoot,
      env: context.env,
      onProjectInventoryEntry: (entry) => {
        context.output.writeText(formatScoutDoctorStreamedProjectEntry(entry));
      },
      onProjectInventoryError: (error) => {
        context.output.writeText(`  ! ${error.relativePath}: ${error.message}\n`);
      },
    });
    const native = await loadNativeScoutdDoctorReport({
      fix: options.fix,
      yes: options.yes,
      env: context.env,
    });
    if (report.setup.projectInventory.length === 0) {
      context.output.writeText("  No projects discovered yet.\n");
    }
    context.output.writeText(renderScoutDoctorTailAfterStream(report));
    const storeCheck = await collectDoctorCheck("store", context);
    const meshBridgeCheck = await collectDoctorCheck("mesh-bridge", context);
    const meshVersionsCheck = await collectDoctorCheck("mesh-versions", context);
    const sharedMcpCheck = await collectDoctorCheck("shared-mcp", context);
    const hostCheck = await collectDoctorCheck("host", context);
    context.output.writeText(renderDoctorCheck(storeCheck));
    context.output.writeText(renderDoctorCheck(meshBridgeCheck));
    context.output.writeText(renderDoctorCheck(meshVersionsCheck));
    context.output.writeText(renderDoctorCheck(sharedMcpCheck));
    context.output.writeText(renderDoctorCheck(hostCheck));
    const wired = await collectDoctorCheck("wired", context);
    context.output.writeText(renderDoctorCheck(wired));
    const nativeSection = renderNativeScoutdDoctorSection(native);
    if (nativeSection) {
      context.output.writeText(nativeSection);
    }
    const assessment = assessDoctorChecks([
      { state: coreServiceStateToDoctorState(report.coreReport.service.state) },
      storeCheck,
      meshBridgeCheck,
      meshVersionsCheck,
      sharedMcpCheck,
      hostCheck,
      wired,
      doctorNativeCheck(native),
    ], bun.supported);
    process.exitCode = repairFailed || native.fix.entries.some((entry) => entry.status === "failed") ? 1 : doctorExitCode(assessment);
    return;
  }

  writeDoctorJsonLine(context, { phase: "start", target: resolveScoutCoreReportTarget(context.env) });
  const catalog = await loadHarnessCatalogSnapshot({ localOnly: true });
  const report = await loadScoutCoreReport({ env: context.env, catalog });
  const checksForNext = await Promise.all(DOCTOR_CHECK_NAMES.map(name => runDoctorCheck(name, {
    cwd: options.currentDirectory, env: context.env,
  })));
  const byName = Object.fromEntries(checksForNext.map(check => [check.name, check]));
  const assessment = assessDoctorChecks([
    { state: coreServiceStateToDoctorState(report.service.state) },
    ...checksForNext,
  ], bun.supported);
  const firstImpaired = checksForNext.find((c) => c.state === "impaired") ?? checksForNext.find((c) => c.state === "inconclusive");
  const nextAction = firstImpaired?.next
    ? { check: firstImpaired.name, state: firstImpaired.state, detail: firstImpaired.detail, command: firstImpaired.next }
    : null;
  writeDoctorJsonLine(context, {
    phase: "complete",
    ok: assessment === "ready",
    assessment,
    nextAction,
    report,
    broker: byName.broker,
    native: byName.native,
    runtimes: byName.runtimes,
    identity: byName["mesh-identity"],
    probes: byName.probes,
    pq: byName["post-quantum"],
    wired: byName.wired,
    store: byName.store,
    meshBridge: byName["mesh-bridge"],
    meshVersions: byName["mesh-versions"],
    sharedMcp: byName["shared-mcp"],
    host: byName.host,
  });
  process.exitCode = doctorExitCode(assessment);
}
