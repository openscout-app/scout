import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { forgetMissingManagedInstall } from "@openscout/runtime/managed-installs";
import { resolveScoutHome } from "@openscout/runtime/config";
import { argvZeroIs, bootoutLaunchdJob, kickstartLaunchdJob } from "./app-lifecycle.ts";
import {
  RETIRED_SCOUT_BUNDLE_IDS, RETIRED_SCOUT_MENU_APP_NAME, RETIRED_SCOUT_MENU_BUNDLE_ID, RETIRED_SCOUT_MENU_EXECUTABLE_NAME,
  RETIRED_SCOUT_MENU_HELPER_RELATIVE, SCOUT_COMPUTER_LAUNCHD_LABEL, isRetiredScoutLaunchdLabel, scoutAppUninstallCandidates, scoutDesktopHelperPaths, SCOUT_COMPUTER_BUNDLE_ID, SCOUT_DESKTOP_BUNDLE_ID,
} from "./app-identity.ts";
import { bundlePathOfExecutable, inspectHostInventory, isCheckoutBuildPath, type HostAction, type HostInventory, type HostInventoryDeps } from "./inventory.ts";
import { reconcileBundledExtensions } from "./reconcile.ts";

type Step = HostAction & { reason: string; bundleId?: string; previousSupport?: string; expectedSupport?: string };
export type HostRepairPlan = { steps: Step[]; holds: Step[]; proposals: Step[] };

function retiredBundle(host: HostInventory, path: string) {
  return host.facets.retired.bundles.find((bundle) =>
    RETIRED_SCOUT_BUNDLE_IDS.some((id) => id === bundle.bundleId)
    && (bundle.path === path || join(bundle.path, RETIRED_SCOUT_MENU_HELPER_RELATIVE) === path));
}

/** `<…>/dist/<…>/ScoutMenu.app/Contents/MacOS/ScoutMenu`: a checkout build of the retired menu, and nothing else. */
function isCheckoutMenuExecutable(path: string): boolean {
  return isCheckoutBuildPath(path)
    && path.endsWith(`/${RETIRED_SCOUT_MENU_APP_NAME}/Contents/MacOS/${RETIRED_SCOUT_MENU_EXECUTABLE_NAME}`);
}

export function planHostRepair(host: HostInventory, options: { yes?: boolean; force?: boolean } = {}): HostRepairPlan {
  const plan: HostRepairPlan = { steps: [], holds: [], proposals: [] };
  const { computer, desktop, retired } = host.facets;
  const service = computer.service;
  for (const action of host.actions) {
    const { facet, kind, pid, path, label } = action;
    const finding = host.findings.find((item) => item.facet === facet
      && item.actions.some((a) => a.kind === kind && a.target === action.target));
    const step = { ...action, reason: finding?.message ?? action.target };
    const hold = (reason: string) => plan.holds.push({ ...step, reason });
    if (host.unknown.includes(facet) || host.facets[facet].install === "unknown" || host.facets[facet].run === "unknown") {
      hold("Incomplete target inventory");
    } else if (kind === "forget-ledger-row") {
      const row = host.ledger.rows.find((entry) => entry.id === action.target);
      if (host.ledger.readable && row?.presence === "missing" && row.path?.startsWith("/")) {
        plan.steps.push({ ...step, path: row.path });
      } else hold("Cannot confirm missing ledger target");
    } else if (kind === "reconcile-extension" && facet === "mesh") {
      plan.steps.push({ ...step, reason: `Reconcile bundled extension ${action.target} to match Scout CLI` });
    } else if (kind === "quarantine-identity-file" && facet === "identity" && path) {
      const proposal = { ...step, command: "scout doctor --fix --yes --force" };
      plan.proposals.push(proposal);
      if (options.yes && options.force) plan.steps.push(proposal);
      else hold("Identity quarantine requires explicit --yes --force");
    } else if (kind === "rewrite-service-definition") {
      // A generic --yes does not authorize replacing service provenance.
      const runtime = host.facets.runtime;
      const expectedSupport = runtime.details.expectedSupportDirectory;
      if (host.platform === "darwin" && finding?.code === "runtime.support-directory-drift"
        && label && label === runtime.details.label && runtime.service?.label === label && runtime.service.supportDirectory
        && typeof expectedSupport === "string" && runtime.source && runtime.source !== "unknown") {
        const proposal = { ...step, command: "scout doctor --fix --yes --force",
          previousSupport: runtime.service.supportDirectory, expectedSupport };
        plan.proposals.push(proposal);
        if (options.yes && options.force) plan.steps.push(proposal);
        else hold("Support directory change requires explicit --yes --force; no service restart");
      } else {
        plan.proposals.push(step);
        hold("Review the service definition separately");
      }
    } else if (host.platform === "darwin" && facet === "retired" && kind === "quit-process" && path && isCheckoutMenuExecutable(path)) {
      // The process may stop; the checkout's bundle is never touched.
      const verified = pid && pid > 1 && retired.processes.some((p) =>
        p.pid === pid && p.path === path && p.role === "retired-menu" && p.bundleId === RETIRED_SCOUT_MENU_BUNDLE_ID);
      if (!verified) hold("Not an identified retired ScoutMenu process");
      else if (!options.yes) hold("Stopping a ScoutMenu that runs from a checkout requires explicit --yes");
      else plan.steps.push({ ...step, command: undefined, bundleId: RETIRED_SCOUT_MENU_BUNDLE_ID, reason: `Send SIGTERM only to ${path}` });
    } else if (host.platform !== "darwin" || (path && isCheckoutBuildPath(path))) {
      hold("Not an installed macOS target");
    } else if (facet === "retired" && path && (kind === "quit-process" || kind === "remove-bundle")) {
      const app = kind === "quit-process" ? bundlePathOfExecutable(path) : path;
      const bundle = retiredBundle(host, app);
      if (!bundle?.bundleId || (kind === "quit-process" && (!pid || pid <= 1 || !retired.processes.some((p) => p.pid === pid && p.path === path)))) {
        hold("Not an identified installed retired app");
      } else {
        plan.steps.push({ ...step, command: undefined, bundleId: bundle.bundleId,
          reason: kind === "remove-bundle" ? `Move verified retired bundle ${bundle.bundleId} to Trash` : `Send SIGTERM only to ${path}` });
      }
    } else if (kind === "unload-launch-agent" && label && path) {
      const orphan = facet === "computer" && desktop.install === "missing" && service?.label === SCOUT_COMPUTER_LAUNCHD_LABEL
        && service.path === path && service.label === label && service.loaded !== null;
      const old = facet === "retired" && isRetiredScoutLaunchdLabel(label) && typeof action.loaded === "boolean";
      if (old || orphan) plan.steps.push({ ...step, reason: `Unload if loaded and remove verified plist ${path}` });
      else hold("Launch agent ownership or state unconfirmed");
    } else if (kind === "restart-process" && facet === "computer" && service?.label === SCOUT_COMPUTER_LAUNCHD_LABEL
      && service.loaded && service.pid === pid && computer.install === "installed" && desktop.install === "installed"
      && computer.bundles[0]?.bundleId === SCOUT_COMPUTER_BUNDLE_ID && desktop.path
      && service.programArguments[0] === scoutDesktopHelperPaths(desktop.path).computerAgentExecutable
      && !computer.findings.some((f) => f.code === "computer.plist-outside-bundle")) {
      if (!plan.steps.some((s) => s.kind === kind)) {
        plan.steps.push({ ...step, label: service.label, path: service.path, target: service.label, reason: `launchctl kickstart -k — ${step.reason}` });
      }
    } else hold("No safe automatic repair for this finding");
  }
  // Never move the bundle out from under a process before asking it to quit.
  plan.steps.sort((a, b) => Number(a.kind === "remove-bundle") - Number(b.kind === "remove-bundle"));
  return plan;
}

export type RepairActions = {
  quit: (pid: number) => void;
  bootout: typeof bootoutLaunchdJob;
  kickstart: typeof kickstartLaunchdJob;
  replaceSupport: (path: string, value: string) => Promise<void>;
};

const actions: RepairActions = {
  quit: (pid) => process.kill(pid, "SIGTERM"),
  bootout: bootoutLaunchdJob,
  kickstart: kickstartLaunchdJob,
  replaceSupport: async (path, value) => {
    await promisify(execFile)("/usr/bin/plutil", ["-replace", "EnvironmentVariables.OPENSCOUT_SUPPORT_DIRECTORY", "-string", value, path], { timeout: 5000 });
  },
};

/** The process table is read last, so nothing runs between seeing this PID run this executable and signalling it. */
async function quitVerifiedProcess(pid: number | undefined, path: string, deps: HostInventoryDeps, run: RepairActions) {
  const processes = await deps.processes();
  if (!processes) throw new Error("Process table unavailable");
  if (!pid || pid <= 1 || !processes.some((p) => p.pid === pid && argvZeroIs(p, path))) throw new Error("Process identity changed");
  run.quit(pid);
}

async function apply(step: Step, deps: HostInventoryDeps, run: RepairActions) {
  const { path, label, kind, pid } = step;
  if (kind === "reconcile-extension") {
    const outcomes = reconcileBundledExtensions({ names: [step.target] });
    const failed = outcomes.find((entry) => entry.status === "error");
    if (failed) throw new Error(failed.error ?? `Failed to reconcile ${step.target}`);
    return;
  }
  if (!path) throw new Error("Missing target path");
  if (kind === "quarantine-identity-file") {
    const scoutHome = resolveScoutHome({ home: deps.home });
    const canonicalDir = resolve(scoutHome, "identity");
    const resolvedTarget = resolve(path);
    if (dirname(resolvedTarget) === canonicalDir) {
      throw new Error("Refusing to quarantine the canonical host identity");
    }
    if (!existsSync(resolvedTarget) || !lstatSync(resolvedTarget).isFile()) {
      throw new Error("Legacy identity file is missing or not a regular file");
    }
    const stamp = new Date(deps.now()).toISOString().replace(/[:.]/g, "-");
    const quarantineDir = join(scoutHome, "backup", "identity-quarantine", stamp);
    mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
    const destination = join(quarantineDir, `${basename(dirname(resolvedTarget))}-${basename(resolvedTarget)}`);
    renameSync(resolvedTarget, destination);
    return;
  }
  if (kind === "forget-ledger-row") return forgetMissingManagedInstall(deps.ledgerPath, step.target, path);
  if (deps.platform !== "darwin") throw new Error("macOS only");
  if (kind === "quit-process" && isCheckoutMenuExecutable(path)) {
    const app = bundlePathOfExecutable(path);
    if (step.bundleId !== RETIRED_SCOUT_MENU_BUNDLE_ID || !lstatSync(app).isDirectory()
      || (await deps.readBundle(app))?.bundleId !== RETIRED_SCOUT_MENU_BUNDLE_ID) throw new Error("Retired menu identity changed");
    await quitVerifiedProcess(pid, path, deps, run);
    return;
  }
  if (kind === "quit-process" || kind === "remove-bundle") {
    const app = kind === "quit-process" ? bundlePathOfExecutable(path) : path;
    const root = scoutAppUninstallCandidates(deps.home).find((candidate) =>
      candidate === app || join(candidate, RETIRED_SCOUT_MENU_HELPER_RELATIVE) === app);
    if (!root || !lstatSync(root).isDirectory() || isCheckoutBuildPath(realpathSync(root)) || (await deps.readBundle(root))?.bundleId !== step.bundleId
      || !RETIRED_SCOUT_BUNDLE_IDS.some((id) => id === step.bundleId)) throw new Error("Retired bundle identity changed");
    if (kind === "quit-process") {
      if (app !== root && (await deps.readBundle(app))?.bundleId !== RETIRED_SCOUT_MENU_BUNDLE_ID) throw new Error("Embedded helper identity changed");
      await quitVerifiedProcess(pid, path, deps, run);
      return;
    }
    for (let attempt = 0; ; attempt++) {
      const current = await deps.processes();
      if (!current || attempt >= 30) throw new Error("Cannot confirm app has quit");
      if (!current.some((p) => p.args.startsWith(root + "/"))) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if ((await deps.readBundle(root))?.bundleId !== step.bundleId || !lstatSync(root).isDirectory()
      || isCheckoutBuildPath(realpathSync(root))) throw new Error("Bundle identity changed");
    const trash = join(deps.home, ".Trash");
    mkdirSync(trash, { recursive: true, mode: 0o700 });
    if (!lstatSync(trash).isDirectory()) throw new Error("Unsafe Trash directory");
    renameSync(root, join(trash, `${basename(root, ".app")} ${randomUUID()}.app`));
    return;
  }
  const uid = process.getuid?.();
  if (!label || uid === undefined || !lstatSync(path).isFile() || (await deps.readServiceDefinition(path))?.label !== label) {
    throw new Error("Cannot confirm launch agent Label");
  }
  if (kind === "rewrite-service-definition") {
    const current = await deps.readServiceDefinition(path);
    if (path !== deps.serviceDefinitionPath || label !== deps.serviceLabel || current?.label !== label
      || !step.previousSupport || current.environment.OPENSCOUT_SUPPORT_DIRECTORY !== step.previousSupport
      || step.expectedSupport !== deps.expectedSupportDirectory) throw new Error("Service definition changed or unsupported");
    await run.replaceSupport(path, step.expectedSupport);
    if ((await deps.readServiceDefinition(path))?.environment.OPENSCOUT_SUPPORT_DIRECTORY !== step.expectedSupport) {
      throw new Error("Support directory verification failed");
    }
    return;
  }
  const job = await deps.launchdJob(label);
  if (!job) throw new Error("Unknown launchd state");
  if (kind === "restart-process" && label === SCOUT_COMPUTER_LAUNCHD_LABEL && job.loaded && job.pid === pid) {
    const program = (await deps.readServiceDefinition(path))?.programArguments[0];
    const owner = scoutAppUninstallCandidates(deps.home).find((app) => scoutDesktopHelperPaths(app).computerAgentExecutable === program);
    if (!owner || (await deps.readBundle(owner))?.bundleId !== SCOUT_DESKTOP_BUNDLE_ID) throw new Error("Computer agent no longer belongs to Desktop");
    const result = run.kickstart(label, uid, { restart: true });
    if (!result.ok) throw new Error(result.detail || "kickstart failed");
  } else if (kind === "unload-launch-agent") {
    if (label === SCOUT_COMPUTER_LAUNCHD_LABEL) {
      if ((await inspectHostInventory(deps)).facets.desktop.install !== "missing") throw new Error("Orphan no longer confirmed");
    } else if (!isRetiredScoutLaunchdLabel(label)) throw new Error("Not a retired launch agent");
    if ((await deps.readServiceDefinition(path))?.label !== label) throw new Error("Launch agent changed");
    if (job.loaded) {
      const result = run.bootout(label, uid);
      if (!result.ok) throw new Error(result.detail || "bootout failed");
    }
    if ((await deps.readServiceDefinition(path))?.label !== label) throw new Error("Launch agent changed");
    unlinkSync(path);
  } else throw new Error("Launch agent changed");
}

export async function executeHostRepair(plan: HostRepairPlan, deps: HostInventoryDeps, run = actions) {
  const outcomes: (Step & { status: "applied" | "failed"; error?: string })[] = [];
  for (const step of plan.steps) {
    try {
      await apply(step, deps, run);
      outcomes.push({ ...step, status: "applied" });
    } catch (error) {
      outcomes.push({ ...step, status: "failed", error: String(error) });
    }
  }
  return outcomes;
}
