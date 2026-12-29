/**
 * `scout deliver` — inspect local version drift across every Scout surface and
 * apply safe local updates in order with continuity verification.
 *
 * Agent-first by design: defaults to dry-run (`--check`). Nothing is rebuilt,
 * installed, or restarted unless `--apply` is explicitly passed.
 */
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveBrokerControlUrl, resolveOpenScoutSupportPaths } from "@openscout/runtime/config";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";
import {
  collectVersionDrift,
  type DriftSurfaceId,
  type ScoutVersionDriftReport,
} from "../../lib/host/version-drift.ts";
import {
  verifyPostRestartContinuity,
  type RuntimeContinuityCheck,
  type RuntimeContinuitySnapshot,
} from "../../lib/host/continuity.ts";
import {
  renderHostSweepSummary,
  runHostSweep,
  type HostSweepOptions,
  type HostSweepResult,
} from "../../lib/host/sweep.ts";

export const SCOUT_DELIVER_SCHEMA = "scout.deliver/v1" as const;
export const SCOUT_DELIVER_RECEIPT_SCHEMA = "scout.deliver.receipt/v1" as const;

export type DeliverStepStatus =
  | "up-to-date"
  | "planned"
  | "applied"
  | "requires-operator"
  | "skipped"
  | "failed";

export type DeliverStep = {
  id: string;
  surface: DriftSurfaceId;
  action: string;
  status: DeliverStepStatus;
  summary: string;
  command: string | null;
  requiresOperator: boolean;
};

export type DeliverResult = {
  ok: boolean;
  schema: typeof SCOUT_DELIVER_SCHEMA;
  mode: "check" | "apply";
  observedAt: string;
  targetVersion: string;
  before: ScoutVersionDriftReport;
  after: ScoutVersionDriftReport | null;
  steps: DeliverStep[];
  continuity: RuntimeContinuityCheck | null;
  sweep?: HostSweepResult | null;
  receiptPath: string | null;
};

export type DeliverOptions = {
  apply: boolean;
  sweep: boolean;
  brokerStopped: boolean;
  force: boolean;
  skipWeb: boolean;
  skipDesktop: boolean;
  skipPlugins: boolean;
  skipBinaries: boolean;
  skipProcesses: boolean;
  skipTmux: boolean;
  help: boolean;
};

export type DeliverCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<{ status: number | null; stdout: string; stderr: string }>;

export type DeliverDependencies = {
  collectDrift?: () => Promise<ScoutVersionDriftReport>;
  readContinuity?: () => Promise<RuntimeContinuitySnapshot>;
  restartRuntime?: () => Promise<{ ok: boolean; detail: string }>;
  restartMcpDaemon?: (pid: number | null) => Promise<{ ok: boolean; detail: string }>;
  sweepHost?: (options: HostSweepOptions) => Promise<HostSweepResult>;
  runCommand?: DeliverCommandRunner;
  writeReceipt?: (receipt: DeliverResult) => string | null;
  now?: () => Date;
};

export function renderDeliverCommandHelp(): string {
  return [
    "Usage: scout deliver [options]",
    "",
    "Inspect version drift across every local Scout surface (CLI, runtime, shared MCP,",
    "stdio MCP clients, web, app, and plugins) and plan or apply safe updates.",
    "",
    "Defaults to dry-run (`--check`). Pass `--apply` to execute safe local steps.",
    "",
    "Options:",
    "  --check, --dry-run  Show the delivery plan without changing anything (default).",
    "  --apply             Execute safe automated steps with pre/post continuity checks.",
    "  --sweep             Sync IDE plugins/sidecars, remove shadow binaries, recycle stale",
    "                      sidecars, and reap idle cardless tmux panes.",
    "  --force             Also remove non-owner shadow scout shims and recycle superseded",
    "                      stdio MCP servers during --sweep.",
    "  --broker-stopped    Indicate the broker is intentionally stopped during --sweep.",
    "  --skip-web          Do not plan or apply web refresh steps.",
    "  --skip-desktop      Do not plan or apply Scout app update steps.",
    "  --skip-plugins      Do not include plugin drift checks.",
    "  --skip-binaries     Skip shadow binary hygiene during --sweep.",
    "  --skip-processes    Skip process and sidecar socket sweep during --sweep.",
    "  --skip-tmux         Skip idle cardless tmux session reaping during --sweep.",
    "  --json              Print structured JSON output (scout.deliver/v1).",
    "  -h, --help          Show this help text.",
    "",
    "Examples:",
    "  scout deliver",
    "  scout deliver --check --json",
    "  scout deliver --apply",
  ].join("\n");
}

export function parseDeliverArgs(args: string[]): DeliverOptions {
  const options: DeliverOptions = {
    apply: false,
    sweep: false,
    brokerStopped: false,
    force: false,
    skipWeb: false,
    skipDesktop: false,
    skipPlugins: false,
    skipBinaries: false,
    skipProcesses: false,
    skipTmux: false,
    help: false,
  };
  if (hasHelpFlagBeforeSeparator(args)) {
    options.help = true;
    return options;
  }
  for (const arg of args) {
    if (arg === "--apply") {
      options.apply = true;
    } else if (arg === "--sweep") {
      options.sweep = true;
    } else if (arg === "--broker-stopped") {
      options.brokerStopped = true;
    } else if (arg === "--force" || arg === "-f") {
      options.force = true;
    } else if (arg === "--check" || arg === "--dry-run" || arg === "-n") {
      options.apply = false;
    } else if (arg === "--skip-web") {
      options.skipWeb = true;
    } else if (arg === "--skip-desktop") {
      options.skipDesktop = true;
    } else if (arg === "--skip-plugins") {
      options.skipPlugins = true;
    } else if (arg === "--skip-binaries") {
      options.skipBinaries = true;
    } else if (arg === "--skip-processes") {
      options.skipProcesses = true;
    } else if (arg === "--skip-tmux") {
      options.skipTmux = true;
    } else if (arg === "--json") {
      // Global argv parser handles output mode.
    } else {
      throw new ScoutCliError(`unknown option for deliver: ${arg} (try: scout deliver --help)`);
    }
  }
  return options;
}

function defaultRunCommand(
  command: string,
  args: readonly string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const status = error
          ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1)
          : 0;
        resolve({ status, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

async function defaultReadContinuity(): Promise<RuntimeContinuitySnapshot> {
  try {
    const brokerUrl = resolveBrokerControlUrl();
    const response = await fetch(`${brokerUrl.replace(/\/+$/, "")}/health`, {
      signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) return { nodeId: null, keyId: null, storePath: null, messageCount: null };
    const body = (await response.json()) as {
      nodeId?: unknown;
      counts?: { messages?: unknown };
      storage?: { supportDirectory?: unknown; path?: unknown };
    };
    const storePath = typeof body.storage?.supportDirectory === "string"
      ? body.storage.supportDirectory
      : typeof body.storage?.path === "string"
        ? body.storage.path
        : null;
    return {
      nodeId: typeof body.nodeId === "string" && body.nodeId.trim() ? body.nodeId.trim() : null,
      keyId: null,
      storePath,
      messageCount: typeof body.counts?.messages === "number" && Number.isFinite(body.counts.messages)
        ? body.counts.messages
        : null,
    };
  } catch {
    return { nodeId: null, keyId: null, storePath: null, messageCount: null };
  }
}

function defaultWriteReceipt(result: DeliverResult, now: Date): string | null {
  try {
    const dir = join(resolveOpenScoutSupportPaths().supportDirectory, "delivery-receipts");
    mkdirSync(dir, { recursive: true });
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    const filePath = join(dir, `${stamp}.json`);
    writeFileSync(filePath, `${JSON.stringify({ ...result, receiptSchema: SCOUT_DELIVER_RECEIPT_SCHEMA }, null, 2)}\n`, "utf8");
    return filePath;
  } catch {
    return null;
  }
}

export function planDeliverSteps(
  drift: ScoutVersionDriftReport,
  options: Pick<DeliverOptions, "skipWeb" | "skipDesktop" | "skipPlugins">,
): DeliverStep[] {
  const steps: DeliverStep[] = [];
  const byId = new Map(drift.surfaces.map((surface) => [surface.id, surface]));
  const cli = byId.get("cli");
  const runtime = byId.get("runtime");
  const mcpDaemon = byId.get("mcp-daemon");
  const web = byId.get("web");
  const desktop = byId.get("desktop");
  const isCheckout = drift.cliSource === "checkout";

  if (drift.buildStale) {
    steps.push({
      id: "cli-build",
      surface: "cli",
      action: isCheckout ? "rebuild-checkout" : "update-package",
      status: isCheckout ? "requires-operator" : "planned",
      summary: isCheckout
        ? `Checkout dist bundle lags ${drift.targetVersion}; rebuild the CLI checkout before restarting services.`
        : `Update @openscout/scout to ${drift.targetVersion}.`,
      command: isCheckout ? "bun run --cwd packages/cli build" : "scout update --cli-only",
      requiresOperator: isCheckout,
    });
  } else if (cli) {
    steps.push({
      id: "cli",
      surface: "cli",
      action: "verify",
      status: "up-to-date",
      summary: `CLI is on ${drift.targetVersion} (${drift.cliSource ?? "installed"}).`,
      command: null,
      requiresOperator: false,
    });
  }

  if (runtime?.status === "stale") {
    steps.push({
      id: "runtime-restart",
      surface: "runtime",
      action: "restart-runtime",
      status: "planned",
      summary: `Restart the runtime to upgrade from ${runtime.runningVersion ?? "older build"} to ${drift.targetVersion} with continuity checks.`,
      command: "scout service restart",
      requiresOperator: false,
    });
  }

  if (mcpDaemon?.status === "stale") {
    steps.push({
      id: "mcp-daemon-restart",
      surface: "mcp-daemon",
      action: "restart-mcp-daemon",
      status: "planned",
      summary: `Recycle the shared MCP listener (pid ${mcpDaemon.pid ?? "?"}) from ${mcpDaemon.runningVersion ?? "older build"} to ${drift.targetVersion}.`,
      command: "scout service restart",
      requiresOperator: false,
    });
  }

  const staleStdio = drift.mcpStdioClients.filter((client) => client.superseded && !client.bridged);
  for (const client of staleStdio) {
    steps.push({
      id: `mcp-stdio-${client.pid}`,
      surface: "mcp-stdio",
      action: "reload-mcp-client",
      status: "requires-operator",
      summary: `Reload Scout MCP in ${client.parentHarness} (pid ${client.pid} started before the current CLI build).`,
      command: mcpDaemon?.status === "not-installed" ? "scout mcp install --shared" : null,
      requiresOperator: true,
    });
  }

  if (!options.skipWeb && web?.status === "stale") {
    steps.push({
      id: "web-refresh",
      surface: "web",
      action: isCheckout ? "refresh-web-checkout" : "update-web",
      status: isCheckout ? "requires-operator" : "planned",
      summary: `Refresh Scout web from ${web.runningVersion ?? "older build"} to ${drift.targetVersion}.`,
      command: isCheckout ? "bun run web:refresh" : "scout web install",
      requiresOperator: isCheckout,
    });
  }

  if (!options.skipDesktop && desktop?.status === "stale") {
    const needsRelaunch = desktop.detail.includes("started before");
    steps.push({
      id: "desktop-update",
      surface: "desktop",
      action: needsRelaunch ? "restart-desktop" : "update-desktop",
      status: "requires-operator",
      summary: desktop.detail,
      command: needsRelaunch ? "scout desktop restart" : "scout desktop update",
      requiresOperator: true,
    });
  }

  if (!options.skipPlugins) {
    for (const plugin of drift.plugins.filter((entry) => entry.stale)) {
      steps.push({
        id: `plugin-${plugin.harness}-${plugin.id}`,
        surface: "plugins",
        action: "update-plugin",
        status: "requires-operator",
        summary: `Update ${plugin.harness} plugin ${plugin.id} (${plugin.version ?? "unknown"}).`,
        command: null,
        requiresOperator: true,
      });
    }
  }

  return steps;
}

export function renderDeliverResult(result: DeliverResult): string {
  const header = result.mode === "check"
    ? `Scout deliver (dry-run) — target ${result.targetVersion}`
    : `Scout deliver (applied) — target ${result.targetVersion}`;
  const lines: string[] = [header, ""];
  for (const step of result.steps) {
    lines.push(`  [${step.status.padEnd(17, " ")}] ${step.surface.padEnd(12, " ")} ${step.summary}${step.command ? ` (${step.command})` : ""}`);
  }
  if (result.continuity) {
    lines.push("");
    lines.push(
      result.continuity.ok
        ? `Continuity verified: nodeId=${result.continuity.after.nodeId ?? "n/a"}, messages=${result.continuity.after.messageCount ?? "n/a"}`
        : `Continuity mismatch: ${result.continuity.mismatches.join("; ")}`,
    );
  }
  if (result.sweep) {
    lines.push("");
    lines.push(renderHostSweepSummary(result.sweep));
  }
  if (result.receiptPath) {
    lines.push(`Receipt: ${result.receiptPath}`);
  }
  if (result.mode === "check" && result.steps.some((step) => step.status === "planned")) {
    lines.push("");
    lines.push("Run `scout deliver --apply` to execute the planned automated steps.");
  }
  return lines.join("\n");
}

export async function runDeliverCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: DeliverDependencies = {},
): Promise<void> {
  const options = parseDeliverArgs(args);
  if (options.help) {
    context.output.writeText(renderDeliverCommandHelp());
    return;
  }

  const now = (deps.now ?? (() => new Date()))();
  const collect = deps.collectDrift ?? (() => collectVersionDrift({ env: context.env }));
  const before = await collect();
  const steps = planDeliverSteps(before, options);
  const sweepRunner = deps.sweepHost ?? ((opts: HostSweepOptions) => runHostSweep({ env: context.env, ...opts }));

  if (!options.apply) {
    const sweepPreview = options.sweep
      ? await sweepRunner({
          dryRun: true,
          force: options.force,
          brokerStopped: options.brokerStopped,
          skipPlugins: options.skipPlugins,
          skipBinaries: options.skipBinaries,
          skipProcesses: options.skipProcesses,
          skipTmux: options.skipTmux,
        })
      : null;
    const dryRunResult: DeliverResult = {
      ok: true,
      schema: SCOUT_DELIVER_SCHEMA,
      mode: "check",
      observedAt: now.toISOString(),
      targetVersion: before.targetVersion,
      before,
      after: null,
      steps,
      continuity: null,
      ...(sweepPreview ? { sweep: sweepPreview } : {}),
      receiptPath: null,
    };
    context.output.writeValue(dryRunResult, renderDeliverResult);
    return;
  }

  const runCmd = deps.runCommand ?? defaultRunCommand;
  const readContinuity = deps.readContinuity ?? defaultReadContinuity;
  const needsRuntimeRestart = steps.some((step) => step.action === "restart-runtime" && step.status === "planned");
  const beforeContinuity = needsRuntimeRestart ? await readContinuity() : null;
  let runtimeRestarted = false;

  for (const step of steps) {
    if (step.status !== "planned") continue;
    if (step.action === "update-package") {
      const res = await runCmd("scout", ["update", "--cli-only"]);
      step.status = res.status === 0 ? "applied" : "failed";
      if (res.status !== 0) step.summary = `${step.summary} — failed (exit ${res.status ?? "?"})`;
      continue;
    }
    if (step.action === "restart-runtime") {
      if (deps.restartRuntime) {
        const res = await deps.restartRuntime();
        step.status = res.ok ? "applied" : "failed";
        if (!res.ok) step.summary = `${step.summary} — ${res.detail}`;
        else runtimeRestarted = true;
      } else {
        const { runNativeScoutdJson } = await import("../scoutd.ts");
        try {
          await runNativeScoutdJson("restart");
          step.status = "applied";
          runtimeRestarted = true;
        } catch (error) {
          step.status = "failed";
          step.summary = `${step.summary} — ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      continue;
    }
    if (step.action === "restart-mcp-daemon") {
      if (runtimeRestarted) {
        // Restarting the runtime service also recycles supervised scout-mcp.
        step.status = "applied";
        continue;
      }
      const mcpSurface = before.surfaces.find((s) => s.id === "mcp-daemon");
      const pid = mcpSurface?.pid ?? null;
      if (deps.restartMcpDaemon) {
        const res = await deps.restartMcpDaemon(pid);
        step.status = res.ok ? "applied" : "failed";
        if (!res.ok) step.summary = `${step.summary} — ${res.detail}`;
      } else if (pid && pid > 1) {
        try {
          process.kill(pid, "SIGTERM");
          step.status = "applied";
        } catch (error) {
          step.status = "failed";
          step.summary = `${step.summary} — ${error instanceof Error ? error.message : String(error)}`;
        }
      } else {
        step.status = "requires-operator";
        step.requiresOperator = true;
      }
      continue;
    }
    if (step.action === "update-web") {
      const res = await runCmd("scout", ["web", "install"]);
      step.status = res.status === 0 ? "applied" : "failed";
      if (res.status !== 0) step.summary = `${step.summary} — failed (exit ${res.status ?? "?"})`;
    }
  }

  let sweepResult: HostSweepResult | null = null;
  if (options.sweep) {
    sweepResult = await sweepRunner({
      dryRun: false,
      force: options.force,
      brokerStopped: options.brokerStopped,
      skipPlugins: options.skipPlugins,
      skipBinaries: options.skipBinaries,
      skipProcesses: options.skipProcesses,
      skipTmux: options.skipTmux,
    });
    const recycledMcpPids = new Set(
      sweepResult.items
        .filter((item) => item.action === "recycle-mcp-stdio" && item.status === "applied" && typeof item.pid === "number")
        .map((item) => item.pid!),
    );
    const failedMcpPids = new Set(
      sweepResult.items
        .filter((item) => item.action === "recycle-mcp-stdio" && item.status === "failed" && typeof item.pid === "number")
        .map((item) => item.pid!),
    );
    for (const step of steps) {
      if (step.surface === "mcp-stdio" && step.status === "requires-operator") {
        const pidMatch = /^mcp-stdio-(\d+)$/.exec(step.id);
        const stepPid = pidMatch ? Number.parseInt(pidMatch[1]!, 10) : null;
        if (stepPid !== null && recycledMcpPids.has(stepPid)) {
          step.status = "applied";
          step.requiresOperator = false;
        } else if (stepPid !== null && failedMcpPids.has(stepPid)) {
          step.status = "failed";
          step.requiresOperator = false;
        }
      }
      if (step.surface === "plugins" && step.status === "requires-operator" && !options.skipPlugins) {
        step.status = sweepResult.ok ? "applied" : "failed";
        step.requiresOperator = false;
      }
    }
  }

  let continuity: RuntimeContinuityCheck | null = null;
  if (runtimeRestarted && beforeContinuity) {
    const afterContinuity = await readContinuity();
    continuity = verifyPostRestartContinuity(beforeContinuity, afterContinuity);
    if (!continuity.ok) {
      const runtimeStep = steps.find((step) => step.action === "restart-runtime");
      if (runtimeStep) {
        runtimeStep.status = "failed";
        runtimeStep.summary = `Post-restart continuity check failed: ${continuity.mismatches.join("; ")}`;
      }
    }
  }

  const after = await collect();
  const failed = steps.some((step) => step.status === "failed")
    || Boolean(continuity && !continuity.ok)
    || Boolean(sweepResult && !sweepResult.ok);
  const result: DeliverResult = {
    ok: !failed,
    schema: SCOUT_DELIVER_SCHEMA,
    mode: "apply",
    observedAt: now.toISOString(),
    targetVersion: after.targetVersion,
    before,
    after,
    steps,
    continuity,
    ...(sweepResult ? { sweep: sweepResult } : {}),
    receiptPath: null,
  };
  result.receiptPath = deps.writeReceipt
    ? deps.writeReceipt(result)
    : (!deps.collectDrift ? defaultWriteReceipt(result, now) : null);

  context.output.writeValue(result, renderDeliverResult);
  if (failed) {
    process.exitCode = 1;
  }
}
