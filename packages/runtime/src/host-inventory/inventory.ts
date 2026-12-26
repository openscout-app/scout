/**
 * Host inventory: one read-only, observed account of every Scout part on this
 * host, what state it is in, and what (if anything) is wrong with it.
 *
 * `scout doctor --host` prints it, `scout doctor` folds it into one `host`
 * check, the broker serves it at `GET /v1/host/inventory`, and repair (`doctor
 * --fix`, `update --all`, ledger-driven uninstall) and the apps' host views
 * bind to its findings and actions.
 *
 * Rules this module keeps:
 *
 * - It only reads. It never starts, stops, repairs or restarts anything, and it
 *   never goes through broker maintenance. It works with the broker down.
 * - Versions, processes, launchd state and health are probed live on every
 *   call. The managed-installs ledger supplies ownership and provenance only;
 *   a ledger row whose path is gone is `missing`, never `installed`.
 * - A probe that fails is `unknown`, never `missing`. A part that cannot exist
 *   on this platform (app bundles and launchd off macOS) is `not-applicable`.
 * - Health is not version equality. A runtime from a checkout, or a different
 *   compatible version, is fine. Stale processes, a service definition that
 *   names another support directory, retired remnants and broken installs are
 *   findings, each with typed action hints.
 *
 * Every probe is injected (`HostInventoryDeps`) so tests are fast and
 * deterministic; `createHostInventoryDeps` in `probes.ts` supplies the real
 * ones. A probe that runs a command is async: the broker calls this too, and
 * its event loop must not wait on `ps`, `plutil` or `launchctl`.
 */

import { join, resolve } from "node:path";

import { HOST_INVENTORY_SCHEMA } from "@openscout/protocol";

import type { LocalAccountRecord } from "../account-record.js";
import type { CompanionBridgeState } from "../browser-use/scout-companion.js";
import type { LegacyWebEntryConfig } from "../legacy-app-services.js";
import type { LayeredConfigIssueCode, LayeredConfigResult } from "../layered-config.js";
import { managedInstallPresence, managedInstallSourceForPath, type ManagedInstallRecord } from "../managed-installs.js";
import type { MeshBridgeExtension } from "../mesh-bridge-extension.js";
import type { MeshBridgeDesiredState } from "../mesh-bridge-supervisor.js";
import type { NodeIdentityInspection } from "../node-identity.js";
import type { SharedMcpOptIn } from "../shared-mcp.js";
import {
  classifyScoutBundleId,
  classifyScoutProcessCommand,
  DEFAULT_SCOUT_DESKTOP_APP_PATH,
  isRetiredScoutLaunchdLabel,
  isScoutDeskChildWorkerCommand,
  RETIRED_SCOUT_APP_NAMES,
  RETIRED_SCOUT_MENU_EXECUTABLE_NAME,
  RETIRED_SCOUT_MENU_HELPER_RELATIVE,
  SCOUT_APPLICATIONS_DIRECTORY,
  SCOUT_COMPUTER_AGENT_EXECUTABLE_NAME,
  SCOUT_COMPUTER_EXECUTABLE_NAME,
  SCOUT_COMPUTER_LAUNCHD_LABEL,
  SCOUT_DESK_EXECUTABLE_NAME,
  SCOUT_DESKTOP_APP_NAME,
  SCOUT_DESKTOP_EXECUTABLE_NAME,
  SCOUT_DESKTOP_LEGACY_APP_NAME,
  scoutDesktopHelperPaths,
  scoutDesktopInstallCandidates,
  type ScoutBundleKind,
} from "./app-identity.js";
import { loadScoutHostManifest, type HostManifest } from "./host-manifest.js";
import type { LegacyAppsSettings } from "./legacy-apps-settings.js";
import { argvZeroIs, type ProcessRecord } from "./process-table.js";

export { HOST_INVENTORY_SCHEMA };

// --- Model ------------------------------------------------------------------

export const HOST_FACET_IDS = [
  "cli",
  "runtime",
  "identity",
  "account",
  "mesh",
  "shared-mcp",
  "config",
  "desktop",
  "desk",
  "computer",
  "web",
  "pairing",
  "browser-companion",
  "retired",
] as const;
export type HostFacetId = typeof HOST_FACET_IDS[number];

export type HostFacetOwner = "bundled" | "independent" | "checkout" | "cloud-paired";

export type HostExpectedState = {
  version: string | null;
  digest: string | null;
};

export type HostNextAction = {
  code: string;
  facet: HostFacetId;
  verdict: Exclude<HostVerdict, "ok">;
  summary: string;
  command: string | null;
  requiresOperator: boolean;
};

/** Whether the part is on disk. */
export type HostInstallState = "installed" | "missing" | "unknown" | "not-applicable";
/** Whether the part is running. `idle` is loaded and healthy with no process (socket activation). */
export type HostRunState = "running" | "idle" | "stopped" | "unknown" | "not-applicable";
export type HostVerdict = "ok" | "drift" | "stale-process" | "retired-present" | "attention";
export type HostSource = "release" | "checkout" | "npm" | "brew" | "bun" | "local" | "unknown";

const VERDICT_RANK: Record<HostVerdict, number> = { ok: 0, drift: 1, "retired-present": 2, "stale-process": 3, attention: 4 };

export function worstHostVerdict(verdicts: Iterable<HostVerdict>): HostVerdict {
  let worst: HostVerdict = "ok";
  for (const verdict of verdicts) if (VERDICT_RANK[verdict] > VERDICT_RANK[worst]) worst = verdict;
  return worst;
}

/** What a repair could do about a finding. A hint for later binding; nothing here runs it. */
export type HostActionKind =
  | "restart-process"
  | "quit-process"
  | "remove-bundle"
  | "unload-launch-agent"
  | "rewrite-service-definition"
  | "reinstall"
  | "forget-ledger-row"
  | "quarantine-identity-file"
  | "reconcile-extension"
  | "review-config";

export type HostAction = {
  kind: HostActionKind;
  facet: HostFacetId;
  /** What the action applies to: a path, a launchd label, or `pid:<n>`. */
  target: string;
  path?: string;
  label?: string;
  pid?: number;
  loaded?: boolean | null;
  /** A command an operator could run today, when one exists. */
  command?: string;
};

export type HostFinding = {
  /** Stable, dotted: `<facet>.<what>`. */
  code: string;
  facet: HostFacetId;
  verdict: Exclude<HostVerdict, "ok">;
  message: string;
  actions: HostAction[];
};

export type HostBundle = {
  path: string;
  bundleId: string | null;
  kind: ScoutBundleKind;
  version: string | null;
  build: string | null;
  /** The copy at the canonical install path. */
  canonical: boolean;
  /** Scout Desktop under its earlier `Scout Desktop.app` name. */
  legacyFilename: boolean;
};

export type HostProcess = {
  pid: number;
  role: string;
  /** argv[0] when it can be read exactly; null when not. */
  path: string | null;
  elapsedSeconds: number | null;
  /** Runs from the installed copy; null when there is no installed copy to compare. */
  fromInstalledCopy: boolean | null;
  /** The binary on disk is newer than the process. */
  superseded: boolean;
  /** Bundle id of the `.app` it runs from. Read for retired processes only. */
  bundleId?: string | null;
};

export type HostServiceDefinition = {
  path: string;
  label: string | null;
  programArguments: string[];
  /** OPENSCOUT_SUPPORT_DIRECTORY (or OPENSCOUT_STATE_DIR) the definition sets, if any. */
  supportDirectory: string | null;
  loaded: boolean | null;
  pid: number | null;
  state: string | null;
};

export type HostOwnershipRow = {
  id: string;
  kind: string;
  name: string;
  path: string | null;
  source: string | null;
  bundleId: string | null;
  launchdLabel: string | null;
  version: string | null;
  installedAt: number | null;
  presence: "installed" | "missing" | "unknown";
  uninstall: ManagedInstallRecord["uninstall"] | null;
};

export type HostFacet = {
  id: HostFacetId;
  title: string;
  install: HostInstallState;
  run: HostRunState;
  verdict: HostVerdict;
  owner?: HostFacetOwner;
  expected?: HostExpectedState;
  source: HostSource | null;
  version: string | null;
  build: string | null;
  path: string | null;
  bundles: HostBundle[];
  processes: HostProcess[];
  service: HostServiceDefinition | null;
  ownership: HostOwnershipRow[];
  findings: HostFinding[];
  /** One line for people. */
  summary: string;
  /** Facet-specific facts, stable keys per facet. */
  details: Record<string, unknown>;
};

export type HostInventory = {
  schema: typeof HOST_INVENTORY_SCHEMA;
  observedAt: number;
  platform: NodeJS.Platform;
  arch: string;
  verdict: HostVerdict;
  /** False when a probe could not answer; see `unknown`. */
  complete: boolean;
  unknown: HostFacetId[];
  manifest: {
    cliVersion: string;
    coreToolCatalogDigest: string;
    source: HostManifest["source"];
  };
  nextAction: HostNextAction | null;
  facets: Record<HostFacetId, HostFacet>;
  findings: HostFinding[];
  actions: HostAction[];
  ledger: { path: string; readable: boolean; rows: HostOwnershipRow[] };
};

// --- Probes -----------------------------------------------------------------

export type HostBundleInfo = {
  bundleId: string | null;
  version: string | null;
  build: string | null;
  executable: string | null;
};

export type HostServiceDefinitionFile = {
  label: string | null;
  programArguments: string[];
  environment: Record<string, string>;
};

export type HostLaunchdJob = { loaded: boolean; pid: number | null; state: string | null };

export type HostRuntimeHealth = {
  reachable: boolean;
  ok: boolean | null;
  nodeId: string | null;
  version: string | null;
  commit: string | null;
  mode: "dev" | "production" | null;
  services: Record<string, { state: string; pid: number | null; healthy: boolean | null; url: string | null; expected: boolean | null }>;
  error: string | null;
};

export type HostCliInfo = {
  executable: string;
  realPath: string | null;
  version: string;
  commit: string | null;
  checkout: boolean;
};

export type Awaitable<T> = T | Promise<T>;

/** Where the web server entry a runtime starts comes from. */
export type HostWebProvenance = "bundled" | "checkout" | "external" | "override";

/** `details` of the web facet. */
export type HostWebDetails = {
  url: string | null;
  observedBy: "broker" | "process-table";
  provenance: HostWebProvenance | null;
  entry: string | null;
  entryKind: Exclude<HostWebProvenance, "override"> | null;
  /** OPENSCOUT_WEB_SERVER_ENTRY that overrides the file. Empty turns web off; null means it is not set. */
  environmentEntry: string | null;
  /**
   * The same variable as the running runtime holds it, whatever the service
   * definition says now. Only the runtime can report it.
   */
  runtimeEnvironmentEntry?: string | null;
  configEntry: string | null;
  configPath: string | null;
  configError?: string;
};

/** The Browser Companion extension on disk, and the local bridge it connects to. */
export type HostBrowserCompanion = {
  /** Where the unpacked extension is staged. */
  directory: string;
  /** Every file Chrome needs to load it is there. */
  staged: boolean;
  version: string | null;
  bridgeUrl: string;
  bridge: CompanionBridgeState;
};

export type HostInventoryDeps = {
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  now: () => number;
  /** true / false, or null when it cannot be told (permission, I/O). */
  exists: (path: string) => boolean | null;
  /** Entry names; [] when the directory does not exist; null when unreadable. */
  listDirectory: (path: string) => string[] | null;
  /** Info.plist facts, or null when the bundle's Info.plist cannot be read. */
  readBundle: (bundlePath: string) => Awaitable<HostBundleInfo | null>;
  /** A launchd plist or systemd unit, or null when it cannot be read. */
  readServiceDefinition: (path: string) => Awaitable<HostServiceDefinitionFile | null>;
  /** launchd's view of a job, or null when launchctl cannot answer. */
  launchdJob: (label: string) => Awaitable<HostLaunchdJob | null>;
  /** The process table, or null when it cannot be read. */
  processes: () => Awaitable<ProcessRecord[] | null>;
  fileModifiedAt: (path: string) => number | null;
  realPath?: (path: string) => string | null;
  cli: () => Awaitable<HostCliInfo>;
  /** Broker /health, read-only, short deadline. Never throws. */
  runtimeHealth: () => Promise<HostRuntimeHealth>;
  /** Ledger rows, or null when the ledger exists but cannot be read. */
  ledger: () => Promise<ManagedInstallRecord[] | null>;
  ledgerPath: string;
  /** The support directory this CLI uses; the service should agree. */
  expectedSupportDirectory: string;
  serviceLabel: string;
  /** Where this platform keeps the runtime service definition, or null when it has none. */
  serviceDefinitionPath: string | null;
  brokerUrl: string;
  /** Expected versions & digests shipped with the running CLI. Optional in tests. */
  hostManifest?: () => HostManifest;
  /** Read-only host mesh identity inspection. Optional in tests. */
  nodeIdentity?: () => NodeIdentityInspection;
  /** Read-only local account record (`account.json`). Optional in tests. */
  localAccount?: () => LocalAccountRecord | null;
  /** Read-only mesh bridge & extension probes. Optional in tests. */
  meshBridge?: () => {
    desired: MeshBridgeDesiredState;
    extension: MeshBridgeExtension;
    credentialCheck: { ok: boolean; detail: string };
    overrideBin: string | null;
  };
  /** Read-only shared MCP opt-in probe. Optional in tests. */
  sharedMcp?: () => {
    optIn: SharedMcpOptIn | null;
    path: string;
  };
  /** Read-only layered global/project config inspection. Optional in tests. */
  layeredConfig?: () => LayeredConfigResult;
  /** The retired `apps` section left in the state settings.json. Optional in tests. */
  legacyApps?: () => LegacyAppsSettings | null;
  /**
   * The web entry `legacy-app-services.json` names, in the support directory the
   * service definition sets, or this process's own when null. Optional in tests.
   */
  webEntryConfig?: (supportDirectory: string | null) => LegacyWebEntryConfig;
  /**
   * OPENSCOUT_WEB_SERVER_ENTRY as the runtime itself sees it. Only the runtime
   * supplies this: in a shell, the variable says nothing about the service.
   */
  webEntryEnvironment?: () => string | undefined;
  /** Read-only Browser Companion probe with a short deadline. Optional in tests. */
  browserCompanion?: () => Awaitable<HostBrowserCompanion>;
};

// --- Helpers ----------------------------------------------------------------

function facet(id: HostFacetId, title: string, init: Partial<HostFacet> = {}): HostFacet {
  return {
    id, title, install: "unknown", run: "unknown", verdict: "ok", source: null, version: null, build: null, path: null,
    bundles: [], processes: [], service: null, ownership: [], findings: [], summary: "", details: {},
    ...init,
  };
}

function notApplicable(id: HostFacetId, title: string, reason: string): HostFacet {
  return facet(id, title, { install: "not-applicable", run: "not-applicable", summary: reason });
}

function addFinding(target: HostFacet, finding: Omit<HostFinding, "facet" | "actions"> & { actions?: Omit<HostAction, "facet">[] }): void {
  target.findings.push({
    ...finding,
    facet: target.id,
    actions: (finding.actions ?? []).map((action) => ({ ...action, facet: target.id })),
  });
}

/** argv[0] of a process whose executable is `<…>/Contents/MacOS/<name>`, exact even with spaces in the path. */
export function bundleExecutablePath(record: ProcessRecord, executableName: string): string | null {
  const marker = `/Contents/MacOS/${executableName}`;
  let from = 0;
  for (;;) {
    const at = record.args.indexOf(marker, from);
    if (at < 0) return null;
    const end = at + marker.length;
    if (end === record.args.length || record.args[end] === " ") {
      const candidate = record.args.slice(0, end);
      return candidate.startsWith("/") ? candidate : null;
    }
    from = at + 1;
  }
}

/** A path inside a checkout's build output. Repair never deletes or moves anything here. */
export function isCheckoutBuildPath(path: string): boolean {
  return path.includes("/dist/");
}

/** The `.app` bundle an executable path lives in. */
export function bundlePathOfExecutable(executable: string): string {
  const at = executable.lastIndexOf("/Contents/MacOS/");
  return at < 0 ? executable : executable.slice(0, at);
}

function superseded(deps: HostInventoryDeps, record: ProcessRecord, binary: string | null, now: number): boolean {
  if (!binary || !Number.isFinite(record.elapsedSeconds)) return false;
  const modifiedAt = deps.fileModifiedAt(binary);
  if (modifiedAt === null) return false;
  // ps reports whole seconds; one second of slack.
  return modifiedAt > now - record.elapsedSeconds * 1_000 + 1_000;
}

function toHostProcess(
  deps: HostInventoryDeps,
  record: ProcessRecord,
  role: string,
  path: string | null,
  installedExecutables: string[] | null,
  now: number,
): HostProcess {
  const fromInstalledCopy = installedExecutables === null
    ? null
    : installedExecutables.some((executable) => argvZeroIs(record, executable));
  return {
    pid: record.pid,
    role,
    path,
    elapsedSeconds: Number.isFinite(record.elapsedSeconds) ? record.elapsedSeconds : null,
    fromInstalledCopy,
    superseded: superseded(deps, record, path, now),
  };
}

/** The checkout a path lives in (`<root>/packages/...` with `<root>/.git`), or null. */
function checkoutRootOf(deps: HostInventoryDeps, path: string | null | undefined): string | null {
  if (!path) return null;
  const at = path.lastIndexOf("/packages/");
  if (at <= 0) return null;
  const root = path.slice(0, at);
  return deps.exists(join(root, ".git")) ? root : null;
}

function hostSourceForPath(deps: HostInventoryDeps, path: string | null | undefined): HostSource | null {
  return managedInstallSourceForPath(path, (candidate) => checkoutRootOf(deps, candidate) !== null);
}

function ownershipRow(record: ManagedInstallRecord, deps: HostInventoryDeps): HostOwnershipRow {
  return {
    id: record.id,
    kind: record.kind,
    name: record.name,
    path: record.targetPath ?? null,
    source: record.source ?? null,
    bundleId: record.bundleId ?? null,
    launchdLabel: record.launchdLabel ?? null,
    version: record.version ?? null,
    installedAt: typeof record.installedAt === "number" ? record.installedAt : null,
    presence: managedInstallPresence(record, deps.exists),
    uninstall: record.uninstall ?? null,
  };
}

function supportDirectoryOf(definition: HostServiceDefinitionFile): string | null {
  const value = definition.environment.OPENSCOUT_SUPPORT_DIRECTORY?.trim() || definition.environment.OPENSCOUT_STATE_DIR?.trim();
  return value ? value : null;
}

type ServiceDefinitionRead = {
  state: HostInstallState;
  definition: HostServiceDefinition | null;
  environment: Record<string, string>;
  /** launchd was asked and could not answer, so whether the job runs is unknown. */
  launchdUnknown: boolean;
};

/**
 * A service definition on disk and launchd's view of it. A definition that is
 * present but cannot be read is `unknown`, never `installed` with no program:
 * only what was read is judged.
 */
async function readServiceDefinition(
  deps: HostInventoryDeps,
  path: string,
  label: string,
): Promise<ServiceDefinitionRead> {
  const present = deps.exists(path);
  if (present === null) return { state: "unknown", definition: null, environment: {}, launchdUnknown: false };
  if (!present) return { state: "missing", definition: null, environment: {}, launchdUnknown: false };
  const file = await deps.readServiceDefinition(path);
  if (!file) return { state: "unknown", definition: null, environment: {}, launchdUnknown: false };
  const job = deps.platform === "darwin" ? await deps.launchdJob(file.label ?? label) : null;
  return {
    state: "installed",
    environment: file.environment,
    definition: {
      path,
      label: file.label,
      programArguments: file.programArguments,
      supportDirectory: supportDirectoryOf(file),
      loaded: job?.loaded ?? null,
      pid: job?.pid ?? null,
      state: job?.state ?? null,
    },
    launchdUnknown: deps.platform === "darwin" && job === null,
  };
}

function versionText(version: string | null, build: string | null): string {
  if (!version) return build ? `build ${build}` : "";
  return build && build !== version ? `${version} (${build})` : version;
}

// --- Facets -----------------------------------------------------------------

async function inspectCli(deps: HostInventoryDeps): Promise<HostFacet> {
  let info: HostCliInfo;
  try {
    info = await deps.cli();
  } catch (error) {
    return facet("cli", "Scout CLI", { run: "not-applicable", summary: `CLI could not be inspected: ${error instanceof Error ? error.message : String(error)}` });
  }
  const resolved = info.realPath ?? info.executable;
  const managed = info.checkout ? "checkout" : hostSourceForPath(deps, resolved);
  // The CLI's managers are npm, bun, brew or a checkout; any other path is unknown.
  const source: HostSource = managed && managed !== "local" ? managed : "unknown";
  return facet("cli", "Scout CLI", {
    install: "installed",
    run: "not-applicable",
    source,
    version: info.version,
    path: resolved,
    summary: `${info.version} from ${source === "unknown" ? resolved : source}`,
    details: { executable: info.executable, commit: info.commit },
  });
}

type RuntimeObservation = {
  runtime: HostFacet;
  /** Variables the service definition sets for the runtime. */
  environment: Record<string, string>;
};

async function inspectRuntime(
  deps: HostInventoryDeps,
  health: HostRuntimeHealth,
  processes: ProcessRecord[] | null,
  cli: HostFacet,
  now: number,
): Promise<RuntimeObservation> {
  const result = facet("runtime", "Runtime service (scoutd and broker)");
  const definitionPath = deps.serviceDefinitionPath;
  const { state, definition, environment, launchdUnknown } = definitionPath
    ? await readServiceDefinition(deps, definitionPath, deps.serviceLabel)
    : { state: "not-applicable" as HostInstallState, definition: null, environment: {}, launchdUnknown: false };
  result.service = definition;
  result.path = definitionPath;

  const program = definition?.programArguments[0] ?? null;
  // Linux package shims may report dev mode. Resolve the actual broker entry point
  // (including explicit Bun invocations) before falling back to the mode hint.
  const args = definition?.programArguments ?? [];
  const entry = args[2] === "broker" ? args[1] : program;
  const resolved = deps.platform === "linux" && entry ? deps.realPath?.(entry) : null;
  const pathSource = hostSourceForPath(deps, resolved ?? program);
  const installed = resolved && (pathSource === "bun" || pathSource === "npm") && resolved.endsWith("/@openscout/scout/bin/openscout-runtime.mjs");
  result.source = (health.mode === "dev" && !installed) || pathSource === "checkout"
    ? "checkout"
    : pathSource ?? (health.mode === "production" ? "release" : null);
  result.version = health.version;
  // A reachable broker with no service definition runs in the foreground: still `missing`.
  result.install = state;

  // The service's own process: the pid launchd reports for this label.
  const launchdPid = definition?.pid ?? null;
  const record = launchdPid !== null ? processes?.find((entry) => entry.pid === launchdPid) ?? null : null;
  if (launchdPid !== null) {
    const expected = program ? [program] : null;
    result.processes.push(record
      ? toHostProcess(deps, record, "scoutd", program && argvZeroIs(record, program) ? program : null, expected, now)
      : { pid: launchdPid, role: "scoutd", path: null, elapsedSeconds: null, fromInstalledCopy: null, superseded: false });
  }

  // Stopped only when both the broker and launchd were heard from.
  result.run = health.reachable || launchdPid !== null ? "running"
    : state === "unknown" || launchdUnknown ? "unknown"
    : "stopped";

  // Findings.
  if (definition?.supportDirectory && resolve(definition.supportDirectory) !== resolve(deps.expectedSupportDirectory)) {
    addFinding(result, {
      code: "runtime.support-directory-drift",
      verdict: "drift",
      message: `The service definition sets OPENSCOUT_SUPPORT_DIRECTORY to ${definition.supportDirectory}, but this CLI uses ${deps.expectedSupportDirectory}.`,
      actions: [{ kind: "rewrite-service-definition", target: definition.path, path: definition.path, label: definition.label ?? deps.serviceLabel, command: "scout setup" }],
    });
  }
  if (definition && definition.label && definition.label !== deps.serviceLabel) {
    addFinding(result, {
      code: "runtime.label-mismatch",
      verdict: "attention",
      message: `${definition.path} declares Label ${definition.label}, not ${deps.serviceLabel}.`,
      actions: [{ kind: "rewrite-service-definition", target: definition.path, path: definition.path, command: "scout setup" }],
    });
  }
  if (program && deps.exists(program) === false) {
    addFinding(result, {
      code: "runtime.program-missing",
      verdict: "attention",
      message: `The service definition runs ${program}, which is not on disk.`,
      actions: [{ kind: "reinstall", target: definition!.path, path: definition!.path, command: "scout setup" }],
    });
  }
  const own = result.processes[0];
  if (own && own.path === null && record && program && !record.args.includes(program)) {
    addFinding(result, {
      code: "runtime.running-other-copy",
      verdict: "stale-process",
      message: `launchd's ${deps.serviceLabel} process ${own.pid} does not run ${program}, the program its definition names.`,
      actions: [{ kind: "restart-process", target: `pid:${own.pid}`, pid: own.pid, label: deps.serviceLabel, command: "scout restart" }],
    });
  } else if (own?.superseded) {
    addFinding(result, {
      code: "runtime.superseded",
      verdict: "stale-process",
      message: `scoutd ${own.pid} started before ${own.path} was last rebuilt; it runs older code.`,
      actions: [{ kind: "restart-process", target: `pid:${own.pid}`, pid: own.pid, label: deps.serviceLabel, command: "scout restart" }],
    });
  }
  if (state === "installed" && definition?.loaded === true && !health.reachable && launchdPid === null) {
    addFinding(result, {
      code: "runtime.unreachable",
      verdict: "attention",
      message: `The service is loaded but has no process and the broker did not answer at ${deps.brokerUrl}.`,
      actions: [{ kind: "restart-process", target: deps.serviceLabel, label: deps.serviceLabel, command: "scout restart" }],
    });
  }
  if (health.reachable && health.ok === false) {
    addFinding(result, {
      code: "runtime.unhealthy",
      verdict: "attention",
      message: "The broker answered but reports itself unhealthy.",
      actions: [],
    });
  }

  const versionMatchesCli = health.version && cli.version ? health.version === cli.version : null;
  result.details = {
    brokerUrl: deps.brokerUrl,
    reachable: health.reachable,
    healthOk: health.ok,
    nodeId: health.nodeId,
    commit: health.commit,
    mode: health.mode,
    label: deps.serviceLabel,
    expectedSupportDirectory: deps.expectedSupportDirectory,
    // Reported, not judged: a checkout or a compatible release may differ.
    versionMatchesCli,
    ...(health.error ? { healthError: health.error } : {}),
  };
  const where = result.source ? ` from ${result.source}` : "";
  result.summary = health.reachable
    ? `${health.version ?? "unknown version"}${where}, broker answering${health.nodeId ? ` (node ${health.nodeId})` : ""}`
    : `${result.install === "installed" ? "installed" : result.install}${where}, broker not answering`;
  return { runtime: result, environment };
}

type DesktopObservation = {
  desktop: HostFacet;
  /** The copy the helpers are judged against, or null when there is none. */
  installed: HostBundle | null;
  retiredBundles: HostBundle[];
  foreignBundles: HostBundle[];
  unreadable: boolean;
};

async function inspectDesktop(deps: HostInventoryDeps, processes: ProcessRecord[] | null, now: number): Promise<DesktopObservation> {
  const result = facet("desktop", "Scout Desktop");
  const bundles: HostBundle[] = [];
  const retiredBundles: HostBundle[] = [];
  const foreignBundles: HostBundle[] = [];
  let unreadable = false;
  const executables = new Map<string, string>();

  const roots = [SCOUT_APPLICATIONS_DIRECTORY, join(deps.home, "Applications")];
  const candidates = [...new Set([
    ...scoutDesktopInstallCandidates(deps.home),
    ...roots.flatMap((root) => RETIRED_SCOUT_APP_NAMES.map((name) => join(root, name))),
  ])];
  for (const path of candidates) {
    const present = deps.exists(path);
    if (present === null) { unreadable = true; continue; }
    if (!present) continue;
    const info = await deps.readBundle(path);
    if (!info) { unreadable = true; continue; }
    const kind = classifyScoutBundleId(info.bundleId);
    const bundle: HostBundle = {
      path,
      bundleId: info.bundleId,
      kind,
      version: info.version,
      build: info.build,
      canonical: path === DEFAULT_SCOUT_DESKTOP_APP_PATH,
      legacyFilename: kind === "desktop" && path.endsWith(`/${SCOUT_DESKTOP_LEGACY_APP_NAME}`),
    };
    executables.set(path, join(path, "Contents", "MacOS", info.executable ?? SCOUT_DESKTOP_EXECUTABLE_NAME));
    if (kind === "desktop") bundles.push(bundle);
    else if (kind === "retired-swift-app" || kind === "retired-menu") retiredBundles.push(bundle);
    else foreignBundles.push(bundle);
  }

  const installed = bundles.find((bundle) => bundle.canonical) ?? bundles[0] ?? null;
  result.bundles = bundles;
  result.install = installed ? "installed" : unreadable ? "unknown" : "missing";
  result.path = installed?.path ?? null;
  result.version = installed?.version ?? null;
  result.build = installed?.build ?? null;

  // Running copies, from any of the bundles found, or any other Scout Desktop.
  const known = bundles.map((bundle) => executables.get(bundle.path)!);
  const installedExecutable = installed ? executables.get(installed.path)! : null;
  if (processes) {
    for (const record of processes) {
      if (record.args.includes("/Library/Developer/CoreSimulator/Devices/")) continue;
      // Helpers (Electron's `Scout Helper`, ScoutDesk, ScoutComputer, ScoutMenu) are not the app.
      if (classifyScoutProcessCommand(record.args)) continue;
      const knownPath = known.find((executable) => argvZeroIs(record, executable));
      // A desktop main process elsewhere: `<…>.app/Contents/MacOS/Scout` whose bundle is not retired.
      const otherPath = knownPath ? null : bundleExecutablePath(record, SCOUT_DESKTOP_EXECUTABLE_NAME);
      const path = knownPath ?? otherPath;
      if (!path) continue;
      if (otherPath) {
        const bundle = bundlePathOfExecutable(otherPath);
        // Only a top-level bundle is an app copy; anything nested is a helper.
        if (bundle.includes("/Contents/")) continue;
        if (retiredBundles.some((entry) => entry.path === bundle)) continue;
        if (foreignBundles.some((entry) => entry.path === bundle)) continue;
        // Electron helpers live under Contents/Frameworks, never Contents/MacOS; a
        // retired Swift app elsewhere carries ScoutMenu, so it is not Scout Desktop.
        if (deps.exists(join(bundle, RETIRED_SCOUT_MENU_HELPER_RELATIVE)) === true) continue;
      }
      result.processes.push(toHostProcess(deps, record, "desktop", path, installedExecutable ? [installedExecutable] : null, now));
    }
  }
  result.run = processes === null ? "unknown" : result.processes.length ? "running" : "stopped";

  // Findings.
  if (bundles.length > 1) {
    for (const extra of bundles.filter((bundle) => bundle !== installed)) {
      addFinding(result, {
        code: "desktop.duplicate-bundle",
        verdict: "drift",
        message: `A second Scout Desktop is at ${extra.path}${extra.version ? ` (${extra.version})` : ""} beside ${installed!.path}.`,
        actions: [{ kind: "remove-bundle", target: extra.path, path: extra.path, command: "scout desktop install" }],
      });
    }
  } else if (installed?.legacyFilename) {
    addFinding(result, {
      code: "desktop.legacy-filename",
      verdict: "drift",
      message: `Scout Desktop is installed under its earlier name, ${installed.path}.`,
      actions: [{ kind: "reinstall", target: installed.path, path: installed.path, command: "scout desktop install" }],
    });
  }
  for (const foreign of foreignBundles.filter((bundle) => bundle.path.endsWith(`/${SCOUT_DESKTOP_APP_NAME}`))) {
    addFinding(result, {
      code: "desktop.foreign-bundle",
      verdict: "attention",
      message: `${foreign.path} has bundle id ${foreign.bundleId ?? "(none)"}; it is not a Scout app, and Scout Desktop cannot install over it.`,
      actions: [],
    });
  }
  for (const process of result.processes) {
    if (installed && process.fromInstalledCopy === false) {
      addFinding(result, {
        code: "desktop.running-other-copy",
        verdict: "stale-process",
        message: `Scout Desktop ${process.pid} runs from ${bundlePathOfExecutable(process.path!)}, not the installed ${installed.path}.`,
        actions: [{ kind: "restart-process", target: `pid:${process.pid}`, pid: process.pid, path: process.path!, command: "scout desktop restart" }],
      });
    } else if (process.superseded) {
      addFinding(result, {
        code: "desktop.superseded",
        verdict: "stale-process",
        message: `Scout Desktop ${process.pid} started before ${bundlePathOfExecutable(process.path!)} was replaced; it runs the old version.`,
        actions: [{ kind: "restart-process", target: `pid:${process.pid}`, pid: process.pid, path: process.path!, command: "scout desktop restart" }],
      });
    }
  }

  result.details = { copies: bundles.length };
  result.summary = installed
    ? `${versionText(installed.version, installed.build) || "installed"} at ${installed.path}, ${result.run}${bundles.length > 1 ? `; ${bundles.length} copies` : ""}`
    : result.install === "unknown" ? "could not read the installed bundles" : "not installed";
  return { desktop: result, installed, retiredBundles, foreignBundles, unreadable };
}

async function helperBundle(deps: HostInventoryDeps, path: string): Promise<{ state: HostInstallState; info: HostBundleInfo | null }> {
  const present = deps.exists(path);
  if (present === null) return { state: "unknown", info: null };
  if (!present) return { state: "missing", info: null };
  const info = await deps.readBundle(path);
  return { state: info ? "installed" : "unknown", info };
}

async function inspectDesk(deps: HostInventoryDeps, desktop: DesktopObservation, processes: ProcessRecord[] | null, now: number): Promise<HostFacet> {
  const result = facet("desk", "Scout Desk (menu bar helper)");
  const helpers = desktop.installed ? scoutDesktopHelperPaths(desktop.installed.path) : null;
  let installedExecutables: string[] | null = null;
  if (helpers) {
    let found: { path: string; info: HostBundleInfo } | null = null;
    let unknown = false;
    for (const candidate of helpers.deskCandidates) {
      const { state, info } = await helperBundle(deps, candidate);
      if (state === "unknown") unknown = true;
      if (state === "installed" && info) { found = { path: candidate, info }; break; }
    }
    result.install = found ? "installed" : unknown ? "unknown" : "missing";
    if (found) {
      result.path = found.path;
      result.version = found.info.version;
      result.build = found.info.build;
      result.bundles = [{
        path: found.path, bundleId: found.info.bundleId, kind: classifyScoutBundleId(found.info.bundleId),
        version: found.info.version, build: found.info.build, canonical: true, legacyFilename: false,
      }];
      installedExecutables = [join(found.path, "Contents", "MacOS", found.info.executable ?? SCOUT_DESK_EXECUTABLE_NAME), ...helpers.deskExecutables];
    } else {
      installedExecutables = helpers.deskExecutables;
    }
  } else {
    result.install = desktop.desktop.install === "unknown" ? "unknown" : "missing";
  }

  if (processes) {
    for (const record of processes) {
      if (classifyScoutProcessCommand(record.args) !== "desk" || isScoutDeskChildWorkerCommand(record.args)) continue;
      const path = bundleExecutablePath(record, SCOUT_DESK_EXECUTABLE_NAME);
      result.processes.push(toHostProcess(deps, record, "desk", path, installedExecutables && desktop.installed ? installedExecutables : null, now));
    }
  }
  // Scout Desk starts on demand; not running is healthy.
  result.run = processes === null ? "unknown" : result.processes.length ? "running" : "stopped";

  for (const process of result.processes) {
    if (process.fromInstalledCopy === false) {
      addFinding(result, {
        code: "desk.running-other-copy",
        verdict: "stale-process",
        message: `Scout Desk ${process.pid} runs from ${process.path ? bundlePathOfExecutable(process.path) : "another copy"}, not the copy inside ${desktop.installed!.path}.`,
        actions: [{ kind: "restart-process", target: `pid:${process.pid}`, pid: process.pid, ...(process.path ? { path: process.path } : {}) }],
      });
    } else if (process.superseded) {
      addFinding(result, {
        code: "desk.superseded",
        verdict: "stale-process",
        message: `Scout Desk ${process.pid} started before its bundle was replaced; it runs the old version.`,
        actions: [{ kind: "restart-process", target: `pid:${process.pid}`, pid: process.pid, ...(process.path ? { path: process.path } : {}) }],
      });
    }
  }
  if (desktop.installed && result.install === "missing") {
    addFinding(result, {
      code: "desk.helper-missing",
      verdict: "attention",
      message: `${desktop.installed.path} carries no Scout Desk helper.`,
      actions: [{ kind: "reinstall", target: desktop.installed.path, path: desktop.installed.path, command: "scout desktop install --force" }],
    });
  }
  result.summary = result.install === "installed"
    ? `${versionText(result.version, result.build) || "installed"}, ${result.run}`
    : desktop.installed ? `${result.install} in ${desktop.installed.path}` : "no Scout Desktop to carry it";
  return result;
}

async function inspectComputer(deps: HostInventoryDeps, desktop: DesktopObservation, processes: ProcessRecord[] | null, now: number): Promise<HostFacet> {
  const result = facet("computer", "Scout Computer");
  const helpers = desktop.installed ? scoutDesktopHelperPaths(desktop.installed.path) : null;
  if (helpers) {
    const bundle = await helperBundle(deps, helpers.computer);
    result.install = bundle.state;
    if (bundle.info) {
      result.path = helpers.computer;
      result.version = bundle.info.version;
      result.build = bundle.info.build;
      result.bundles = [{
        path: helpers.computer, bundleId: bundle.info.bundleId, kind: classifyScoutBundleId(bundle.info.bundleId),
        version: bundle.info.version, build: bundle.info.build, canonical: true, legacyFilename: false,
      }];
    }
  } else {
    result.install = desktop.desktop.install === "unknown" ? "unknown" : "missing";
  }

  const plistPath = join(deps.home, "Library", "LaunchAgents", `${SCOUT_COMPUTER_LAUNCHD_LABEL}.plist`);
  const { state: plistState, definition, launchdUnknown } = await readServiceDefinition(deps, plistPath, SCOUT_COMPUTER_LAUNCHD_LABEL);
  result.service = definition;

  const installedExecutables = helpers ? [helpers.computerExecutable, helpers.computerAgentExecutable] : null;
  if (processes) {
    for (const record of processes) {
      const kind = classifyScoutProcessCommand(record.args);
      if (kind !== "computer" && kind !== "computer-agent") continue;
      const path = bundleExecutablePath(record, kind === "computer" ? SCOUT_COMPUTER_EXECUTABLE_NAME : SCOUT_COMPUTER_AGENT_EXECUTABLE_NAME);
      result.processes.push(toHostProcess(deps, record, kind, path, installedExecutables, now));
    }
  }

  // Socket-activated: a loaded job with no pid is idle and healthy. Stopped
  // only when the process table, the definition and launchd all answered.
  if (result.processes.length) result.run = "running";
  else if (processes === null || plistState === "unknown" || launchdUnknown) result.run = "unknown";
  else if (definition?.loaded) result.run = "idle";
  else result.run = "stopped";

  // Findings.
  if (definition) {
    if (definition.label && definition.label !== SCOUT_COMPUTER_LAUNCHD_LABEL) {
      addFinding(result, {
        code: "computer.label-mismatch",
        verdict: "attention",
        message: `${plistPath} declares Label ${definition.label}, not ${SCOUT_COMPUTER_LAUNCHD_LABEL}.`,
        actions: [],
      });
    }
    const program = definition.programArguments[0] ?? null;
    if (program && helpers && !program.startsWith(`${helpers.computer}/`)) {
      addFinding(result, {
        code: "computer.plist-outside-bundle",
        verdict: "drift",
        message: `The ${SCOUT_COMPUTER_LAUNCHD_LABEL} launch agent runs ${program}, outside the installed ${helpers.computer}.`,
        actions: [{ kind: "rewrite-service-definition", target: plistPath, path: plistPath, label: SCOUT_COMPUTER_LAUNCHD_LABEL, command: "scout computer start" }],
      });
    } else if (program && !helpers && desktop.desktop.install === "missing") {
      // Orphaned only when Scout Desktop is confirmed absent; an unreadable
      // bundle leaves the helper unknown, and nothing is recommended for it.
      addFinding(result, {
        code: "computer.plist-orphaned",
        verdict: "attention",
        message: `The ${SCOUT_COMPUTER_LAUNCHD_LABEL} launch agent runs ${program}, but no Scout Desktop is installed.`,
        actions: [
          { kind: "unload-launch-agent", target: SCOUT_COMPUTER_LAUNCHD_LABEL, label: SCOUT_COMPUTER_LAUNCHD_LABEL, path: plistPath },
          { kind: "reinstall", target: DEFAULT_SCOUT_DESKTOP_APP_PATH, path: DEFAULT_SCOUT_DESKTOP_APP_PATH, command: "scout desktop install" },
        ],
      });
    }
    if (definition.pid !== null && processes && !processes.some((record) => record.pid === definition.pid)) {
      addFinding(result, {
        code: "computer.stale-pid",
        verdict: "stale-process",
        message: `launchd reports pid ${definition.pid} for ${SCOUT_COMPUTER_LAUNCHD_LABEL}, but no such process is running.`,
        actions: [{ kind: "restart-process", target: SCOUT_COMPUTER_LAUNCHD_LABEL, label: SCOUT_COMPUTER_LAUNCHD_LABEL, pid: definition.pid }],
      });
    }
  }
  for (const process of result.processes) {
    const name = process.role === "computer" ? "ScoutComputer" : "ScoutComputerAgent";
    if (process.path && deps.exists(process.path) === false) {
      addFinding(result, {
        code: "computer.running-deleted-copy",
        verdict: "stale-process",
        message: `${name} ${process.pid} runs ${process.path}, which is no longer on disk.`,
        actions: [{ kind: "restart-process", target: `pid:${process.pid}`, pid: process.pid, path: process.path }],
      });
    } else if (process.fromInstalledCopy === false) {
      addFinding(result, {
        code: "computer.running-other-copy",
        verdict: "stale-process",
        message: `${name} ${process.pid} runs from ${process.path ?? "another copy"}, not the copy inside ${desktop.installed?.path ?? "the installed app"}.`,
        actions: [{ kind: "restart-process", target: `pid:${process.pid}`, pid: process.pid, ...(process.path ? { path: process.path } : {}) }],
      });
    } else if (process.superseded) {
      addFinding(result, {
        code: "computer.superseded",
        verdict: "stale-process",
        message: `${name} ${process.pid} started before its bundle was replaced; it runs the old version.`,
        actions: [{ kind: "restart-process", target: `pid:${process.pid}`, pid: process.pid, ...(process.path ? { path: process.path } : {}) }],
      });
    }
  }

  result.details = { launchAgent: plistState, socketActivated: result.run === "idle" };
  result.summary = result.install === "installed"
    ? `${versionText(result.version, result.build) || "installed"}, ${result.run === "idle" ? "idle (socket-activated)" : result.run}`
    : desktop.installed ? `${result.install} in ${desktop.installed.path}` : "no Scout Desktop to carry it";
  return result;
}

export const WEB_ENTRY_VARIABLE = "OPENSCOUT_WEB_SERVER_ENTRY";

type WebEntry = {
  /** The entry the runtime starts, or null when none is configured. */
  selected: string | null;
  /** `override` when the environment chooses the entry, else where the configured entry lives. */
  provenance: HostWebProvenance | null;
  /** Where the selected entry lives, whichever setting chose it. */
  kind: Exclude<HostWebProvenance, "override"> | null;
  /** The variable's value. Empty turns web off; undefined means it is not set. */
  environment: string | undefined;
  /** The service definition sets the variable, rather than the runtime's own environment. */
  fromDefinition: boolean;
  config: LegacyWebEntryConfig | null;
  conflict: boolean;
};

/** Whether a web server entry is an installed app's, a checkout's, or neither. */
export function webEntryKind(deps: HostInventoryDeps, path: string): NonNullable<WebEntry["kind"]> {
  if (/\.app\/Contents\/Resources\/scout-web\//.test(path)) return "bundled";
  return checkoutRootOf(deps, path) ? "checkout" : "external";
}

/** The same precedence as the runtime: a variable that is set wins, even when it is empty. */
function webEntry(deps: HostInventoryDeps, serviceEnvironment: Record<string, string>, supportDirectory: string | null): WebEntry {
  const defined = serviceEnvironment[WEB_ENTRY_VARIABLE];
  const environment = (defined ?? deps.webEntryEnvironment?.())?.trim();
  const config = deps.webEntryConfig?.(supportDirectory) ?? null;
  const selected = (environment === undefined ? config?.entry : environment) || null;
  const kind = selected ? webEntryKind(deps, selected) : null;
  const same = (left: string, right: string) => resolve(left) === resolve(right)
    || (deps.realPath?.(left) ?? left) === (deps.realPath?.(right) ?? right);
  return {
    selected,
    provenance: environment === undefined ? kind : "override",
    kind,
    environment,
    fromDefinition: defined !== undefined,
    config,
    conflict: Boolean(environment && config?.entry && !same(environment, config.entry)),
  };
}

function inspectWeb(
  deps: HostInventoryDeps,
  health: HostRuntimeHealth,
  observation: RuntimeObservation,
  processes: ProcessRecord[] | null,
): HostFacet {
  const { runtime } = observation;
  const result = facet("web", "Scout web");
  const entry = webEntry(deps, observation.environment, runtime.service?.supportDirectory ?? null);
  const service = health.services.web ?? null;
  const records = (processes ?? []).filter((record) => record.command === "scout-web" || record.command.endsWith("/scout-web"));
  result.processes = records.map((record) => ({
    pid: record.pid, role: "web", path: null,
    elapsedSeconds: Number.isFinite(record.elapsedSeconds) ? record.elapsedSeconds : null,
    fromInstalledCopy: null, superseded: false,
  }));
  result.install = runtime.install === "not-applicable" ? "not-applicable" : runtime.install;
  if (service) {
    result.run = service.state === "running" || service.state === "starting" ? "running" : service.state === "unknown" ? "unknown" : "stopped";
    if (service.expected && (service.state === "stopped" || service.state === "unavailable" || service.healthy === false)) {
      addFinding(result, {
        code: "web.down",
        verdict: "attention",
        message: `The broker expects the web server but reports it ${service.healthy === false ? "unhealthy" : service.state}.`,
        actions: [{ kind: "restart-process", target: "web", command: "scout restart" }],
      });
    }
  } else {
    result.run = processes === null ? "unknown" : records.length ? "running" : "stopped";
  }
  result.path = entry.selected;
  if (entry.kind === "checkout") result.source = "checkout";
  if (entry.kind) result.owner = entry.kind === "external" ? "independent" : entry.kind;
  if (entry.conflict) {
    const definition = entry.fromDefinition ? runtime.service : null;
    addFinding(result, {
      code: "web.provenance-conflict",
      verdict: "drift",
      message: `The runtime starts ${entry.environment} from ${definition ? definition.path : "its environment"} (${WEB_ENTRY_VARIABLE}), but ${entry.config!.path} names ${entry.config!.entry}. The environment wins. Compare them with \`scout server status\`, then keep one with \`scout server use bundled\` or \`scout server use checkout\`.`,
      actions: [{
        kind: "review-config",
        target: WEB_ENTRY_VARIABLE,
        path: definition?.path ?? entry.config!.path,
        ...(definition ? { label: definition.label ?? deps.serviceLabel } : {}),
        command: "scout server status",
      }],
    });
  }
  const details: HostWebDetails = {
    url: service?.url ?? null,
    observedBy: service ? "broker" : "process-table",
    provenance: entry.provenance,
    entry: entry.selected,
    entryKind: entry.kind,
    environmentEntry: entry.environment ?? null,
    ...(deps.webEntryEnvironment ? { runtimeEnvironmentEntry: deps.webEntryEnvironment()?.trim() ?? null } : {}),
    configEntry: entry.config?.entry ?? null,
    configPath: entry.config?.path ?? null,
    ...(entry.config?.error ? { configError: entry.config.error } : {}),
  };
  result.details = details;
  result.summary = `${result.run}${service?.url ? ` at ${service.url}` : ""}${entry.provenance ? `, ${entry.provenance} entry` : ""}`;
  return result;
}

function inspectPairing(processes: ProcessRecord[] | null, runtime: HostFacet): HostFacet {
  const result = facet("pairing", "Phone pairing");
  const records = (processes ?? []).filter((record) => record.args.includes("pairing-runtime-controller"));
  result.processes = records.map((record) => ({
    pid: record.pid, role: "pairing", path: null,
    elapsedSeconds: Number.isFinite(record.elapsedSeconds) ? record.elapsedSeconds : null,
    fromInstalledCopy: null, superseded: false,
  }));
  result.install = runtime.install === "not-applicable" ? "not-applicable" : runtime.install;
  result.run = processes === null ? "unknown" : records.length ? "running" : "stopped";
  result.details = { controllers: records.length };
  result.summary = records.length ? `${records.length} controller${records.length === 1 ? "" : "s"} running` : result.run;
  return result;
}

/** Optional on every host: an extension that is not staged, or a bridge that is off, is not a problem. */
async function inspectBrowserCompanion(deps: HostInventoryDeps): Promise<HostFacet> {
  const title = "Browser Companion";
  if (!deps.browserCompanion) return notApplicable("browser-companion", title, "browser companion probe not supplied");
  const probe = await deps.browserCompanion();
  const { bridge } = probe;
  return facet("browser-companion", title, {
    install: probe.staged ? "installed" : "missing",
    run: bridge.running ? "running" : "stopped",
    version: probe.version,
    path: probe.staged ? probe.directory : null,
    summary: `extension ${probe.staged ? "staged" : "not staged"}, bridge ${bridge.running ? `answering with ${bridge.connections.length} connection(s)` : "not answering"}`,
    details: {
      directory: probe.directory,
      staged: probe.staged,
      bridgeUrl: probe.bridgeUrl,
      bridgeReachable: bridge.running,
      connections: bridge.connections,
      roles: bridge.roles,
      unassigned: bridge.unassigned,
    },
  });
}

async function inspectRetired(deps: HostInventoryDeps, desktop: DesktopObservation, processes: ProcessRecord[] | null): Promise<HostFacet> {
  const result = facet("retired", "Retired Scout parts");
  let unknown = desktop.unreadable;
  result.bundles = desktop.retiredBundles;
  for (const bundle of desktop.retiredBundles) {
    addFinding(result, {
      code: "retired.bundle-present",
      verdict: "retired-present",
      message: `${bundle.path} is a retired Scout app (${bundle.bundleId}).`,
      actions: [{ kind: "remove-bundle", target: bundle.path, path: bundle.path, command: "scout uninstall" }],
    });
  }

  // Retired processes: ScoutMenu anywhere, and the Swift Scout.app's main process.
  const retiredExecutables = desktop.retiredBundles.map((bundle) => join(bundle.path, "Contents", "MacOS", "Scout"));
  if (processes) {
    for (const record of processes) {
      const isMenu = classifyScoutProcessCommand(record.args) === "retired-menu";
      const swift = retiredExecutables.find((executable) => argvZeroIs(record, executable));
      if (!isMenu && !swift) continue;
      const path = swift ?? bundleExecutablePath(record, RETIRED_SCOUT_MENU_EXECUTABLE_NAME);
      const bundleId = path ? (await deps.readBundle(bundlePathOfExecutable(path)))?.bundleId ?? null : null;
      result.processes.push({
        pid: record.pid, role: isMenu ? "retired-menu" : "retired-swift-app", path,
        elapsedSeconds: Number.isFinite(record.elapsedSeconds) ? record.elapsedSeconds : null,
        fromInstalledCopy: null, superseded: false, bundleId,
      });
      addFinding(result, {
        code: "retired.process-running",
        verdict: "retired-present",
        message: `${isMenu ? "ScoutMenu" : "The retired Swift Scout.app"} is running (pid ${record.pid}).`,
        actions: [{
          kind: "quit-process", target: `pid:${record.pid}`, pid: record.pid, ...(path ? { path } : {}),
          // Repair stops a checkout build's copy only when the operator says so.
          ...(path && isCheckoutBuildPath(path) ? { command: "scout doctor --fix --yes" } : {}),
        }],
      });
    }
  } else {
    unknown = true;
  }

  // Retired launch agents: a file name nominates, the Label decides.
  const agentsDirectory = join(deps.home, "Library", "LaunchAgents");
  const names = deps.listDirectory(agentsDirectory);
  const agents: Array<{ label: string; path: string; loaded: boolean | null }> = [];
  if (names === null) unknown = true;
  for (const name of names ?? []) {
    if (!name.endsWith(".plist")) continue;
    if (!isRetiredScoutLaunchdLabel(name.slice(0, -".plist".length))) continue;
    const path = join(agentsDirectory, name);
    const label = (await deps.readServiceDefinition(path))?.label ?? null;
    if (!label) { unknown = true; continue; }
    if (!isRetiredScoutLaunchdLabel(label)) continue;
    const job = await deps.launchdJob(label);
    agents.push({ label, path, loaded: job?.loaded ?? null });
    addFinding(result, {
      code: job?.loaded ? "retired.launch-agent-loaded" : "retired.launch-agent-present",
      verdict: "retired-present",
      message: `${path} is a retired Scout launch agent (${label})${job?.loaded ? ", and it is loaded" : ""}.`,
      actions: [
        { kind: "unload-launch-agent", target: label, label, path, loaded: job?.loaded ?? null },
      ],
    });
  }

  const present = desktop.retiredBundles.length + agents.length;
  result.install = present ? "installed" : unknown ? "unknown" : "missing";
  result.run = result.processes.length ? "running" : processes === null ? "unknown" : "stopped";
  result.details = { launchAgents: agents };
  result.summary = present || result.processes.length
    ? `${desktop.retiredBundles.length} bundle(s), ${agents.length} launch agent(s), ${result.processes.length} process(es)`
    : unknown ? "could not check every location" : "none";
  return result;
}

function inspectIdentity(deps: HostInventoryDeps): HostFacet {
  const title = "Host identity (~/.openscout/identity)";
  if (!deps.nodeIdentity) return notApplicable("identity", title, "identity probe not supplied");
  const report = deps.nodeIdentity();
  const result = facet("identity", title, {
    owner: "bundled",
    install: report.error ? "unknown" : report.path ? "installed" : "missing",
    run: "not-applicable",
    path: report.path,
    details: {
      canonicalDirectory: report.home.directory,
      canonical: report.home.canonical,
      keyId: report.keyId,
      fingerprint: report.fingerprint,
      pendingAdoption: report.pendingAdoption,
      conflictingLegacyFiles: report.conflictingLegacyFiles,
      duplicateLegacyFiles: report.duplicateLegacyFiles,
    },
  });
  if (report.error) {
    addFinding(result, {
      code: "identity.unreadable",
      verdict: "attention",
      message: `Host identity is unreadable: ${report.error}`,
      actions: [{ kind: "reinstall", target: report.path ?? report.home.directory, command: "scout doctor --detail" }],
    });
    result.summary = `unreadable (${report.error})`;
    return result;
  }
  if (!report.path) {
    result.summary = "not created yet (created on first broker start)";
    return result;
  }
  for (const conflict of report.conflictingLegacyFiles) {
    addFinding(result, {
      code: "identity.legacy-conflict",
      verdict: "attention",
      message: `Conflicting legacy identity at ${conflict} holds a different key than ${report.path}.`,
      actions: [{
        kind: "quarantine-identity-file",
        target: conflict,
        path: conflict,
        command: "scout doctor --fix --yes --force",
      }],
    });
  }
  for (const duplicate of report.duplicateLegacyFiles) {
    addFinding(result, {
      code: "identity.legacy-copy",
      verdict: "drift",
      message: `Duplicate legacy identity at ${duplicate} matches ${report.path}; keep one copy in ${report.home.directory}.`,
      actions: [{
        kind: "quarantine-identity-file",
        target: duplicate,
        path: duplicate,
        command: "scout doctor --fix --yes --force",
      }],
    });
  }
  result.summary = `${report.fingerprint ?? "present"} in ${report.home.directory}`;
  return result;
}

function inspectAccount(deps: HostInventoryDeps): HostFacet {
  const title = "Cloud account";
  if (!deps.localAccount) return notApplicable("account", title, "account probe not supplied");
  const record = deps.localAccount();
  if (!record) {
    return facet("account", title, {
      owner: "cloud-paired",
      install: "missing",
      run: "not-applicable",
      summary: "not signed in (run scout auth login)",
      details: { signedIn: false },
    });
  }
  return facet("account", title, {
    owner: "cloud-paired",
    install: "installed",
    run: "not-applicable",
    details: {
      signedIn: true,
      login: record.login,
      plan: record.plan,
      accountKeyPresent: record.accountKey.present,
      hostEnrolled: record.host.enrolled,
    },
    summary: record.login
      ? `signed in as @${record.login}${record.plan ? ` (${record.plan})` : ""}`
      : "signed in",
  });
}

function inspectMesh(deps: HostInventoryDeps, manifest: HostManifest): HostFacet {
  const title = "Cloud MCP bridge (mesh extension)";
  if (!deps.meshBridge) return notApplicable("mesh", title, "mesh bridge probe not supplied");
  const probe = deps.meshBridge();
  const bundledExpected = manifest.bundledExtensions.mesh;
  const expected: HostExpectedState = {
    version: bundledExpected?.version ?? manifest.cliVersion,
    digest: bundledExpected?.treeDigest ?? null,
  };
  const owner: HostFacetOwner = probe.overrideBin ? "checkout" : "bundled";
  const ext = probe.extension;
  const enabled = probe.desired.run || probe.desired.reason === "legacy-launch-agent";

  const result = facet("mesh", title, {
    owner,
    expected,
    install: ext.state === "ready" ? "installed" : ext.state === "absent" ? "missing" : "unknown",
    run: enabled ? (ext.state === "ready" ? "running" : "stopped") : "stopped",
    version: ext.state === "ready" ? (ext.extension.version ?? null) : null,
    path: ext.state === "ready" ? ext.command : probe.overrideBin,
    details: {
      enabled,
      desiredReason: probe.desired.run ? "ready" : probe.desired.reason,
      extensionState: ext.state,
      extensionDigest: ext.state === "ready" ? ext.digest : null,
      expectedDigest: expected.digest,
      overrideBin: probe.overrideBin,
      credentialOk: probe.credentialCheck.ok,
      credentialDetail: probe.credentialCheck.detail,
    },
  });

  if (!probe.credentialCheck.ok) {
    addFinding(result, {
      code: "mesh.bridge-config-invalid",
      verdict: "attention",
      message: probe.credentialCheck.detail,
      actions: [{
        kind: "reinstall",
        target: "mcp-bridge.json",
        command: "scout mesh bridge connect",
      }],
    });
  }

  if (enabled && ext.state === "absent" && !probe.overrideBin) {
    addFinding(result, {
      code: "extension.mesh.missing",
      verdict: "attention",
      message: "Cloud MCP bridge is configured, but the mesh extension is not installed.",
      actions: [{
        kind: "reconcile-extension",
        target: "mesh",
        command: "scout setup",
      }],
    });
  } else if (enabled && ext.state === "refused") {
    addFinding(result, {
      code: "extension.mesh.refused",
      verdict: "attention",
      message: `Cloud MCP bridge extension was refused (${ext.reason}).`,
      actions: [{
        kind: "reconcile-extension",
        target: "mesh",
        command: "scout setup",
      }],
    });
  } else if (ext.state === "ready" && expected.digest && ext.digest !== expected.digest && !probe.overrideBin) {
    addFinding(result, {
      code: "extension.mesh.digest-drift",
      verdict: enabled ? "attention" : "drift",
      message: `Installed mesh extension (${ext.digest.slice(0, 12)}) does not match this Scout CLI build (${expected.digest.slice(0, 12)}).`,
      actions: [{
        kind: "reconcile-extension",
        target: "mesh",
        command: "scout update",
      }],
    });
  }

  result.summary = ext.state === "ready"
    ? `v${ext.extension.version ?? "?"} (${ext.digest.slice(0, 12)})${enabled ? ", bridge enabled" : ", bridge not configured"}`
    : probe.overrideBin
      ? `override ${probe.overrideBin}`
      : enabled ? `missing (${ext.state})` : "not configured";
  return result;
}

function inspectSharedMcp(deps: HostInventoryDeps): HostFacet {
  const title = "Shared MCP server";
  if (!deps.sharedMcp) return notApplicable("shared-mcp", title, "shared-mcp probe not supplied");
  const probe = deps.sharedMcp();
  if (!probe.optIn) {
    return facet("shared-mcp", title, {
      owner: "bundled",
      install: "missing",
      run: "stopped",
      path: probe.path,
      summary: "off (per-session stdio MCP)",
      details: { status: "off" },
    });
  }
  const profile = probe.optIn.profile ?? "default";
  return facet("shared-mcp", title, {
    owner: "bundled",
    install: "installed",
    run: probe.optIn.state === "draining" ? "stopped" : "idle",
    path: probe.path,
    summary: `${probe.optIn.state} (${probe.optIn.url}, profile: ${profile})`,
    details: { status: probe.optIn.state, url: probe.optIn.url, port: probe.optIn.port, profile },
  });
}

function configIssueCommand(code: LayeredConfigIssueCode): string {
  switch (code) {
    case "config.untrusted-definition":
      return "scout config show --effective --json";
    case "config.invalid":
    case "config.project-disallowed-key":
    case "config.secret-in-project":
    case "config.symlink-rejected":
      return "scout config show --effective";
  }
}

function inspectConfig(deps: HostInventoryDeps): HostFacet {
  const title = "Layered configuration";
  if (!deps.layeredConfig) return notApplicable("config", title, "layered config probe not supplied");
  const resolved = deps.layeredConfig();
  const activeFiles = [
    resolved.files.global,
    resolved.files.project,
    resolved.files.projectLocal,
  ].filter((file): file is string => Boolean(file));

  const result = facet("config", title, {
    owner: "bundled",
    install: activeFiles.length > 0 ? "installed" : "missing",
    run: "not-applicable",
    path: resolved.files.project ?? resolved.files.global ?? null,
    details: {
      projectRoot: resolved.projectRoot,
      files: resolved.files,
      effectiveKeys: Object.keys(resolved.effective).sort(),
      issueCount: resolved.issues.length,
    },
  });

  for (const issue of resolved.issues) {
    const verdict: Exclude<HostVerdict, "ok"> = issue.code === "config.untrusted-definition" ? "drift" : "attention";
    const target = issue.key ? `${issue.layer}:${issue.key}` : (issue.file ?? issue.layer);
    addFinding(result, {
      code: issue.code,
      verdict,
      message: issue.message,
      actions: [{
        kind: "review-config",
        target,
        ...(issue.file ? { path: issue.file } : {}),
        command: configIssueCommand(issue.code),
      }],
    });
  }

  result.summary = resolved.issues.length > 0
    ? `${resolved.issues.length} issue(s) across ${activeFiles.length} layer file(s)${resolved.projectRoot ? ` (project ${resolved.projectRoot})` : ""}`
    : activeFiles.length > 0
      ? `${activeFiles.length} layer file(s) active${resolved.projectRoot ? ` (project ${resolved.projectRoot})` : ""}`
      : "defaults only (no settings.json files)";
  return result;
}

/**
 * The runtime used to keep the Swift ScoutMenu.app running, as `apps` in the
 * state settings.json said. Nothing reads that section now, and the next
 * settings write drops it. Scout Desktop starts its own menu bar helper.
 */
async function inspectLegacyApps(deps: HostInventoryDeps, config: HostFacet): Promise<void> {
  // The section never had an effect off macOS, where setup wrote it too.
  if (deps.platform !== "darwin") return;
  const apps = deps.legacyApps?.();
  if (!apps) return;
  const report = (code: string, key: string, message: string) => addFinding(config, {
    code,
    verdict: "drift",
    message,
    actions: [{ kind: "review-config", target: key, path: apps.path, command: "scout setup" }],
  });
  if (apps.menuEnabled) {
    report("config.retired-menu-setting", "apps.menu.enabled",
      `${apps.path} still sets apps.menu.enabled, which kept the retired ScoutMenu.app running. Scout ignores it: Scout Desktop starts Scout Desk itself.`);
  }
  if (apps.scoutAppPath) {
    const kind = classifyScoutBundleId((await deps.readBundle(apps.scoutAppPath))?.bundleId);
    if (kind === "retired-swift-app" || kind === "retired-menu"
      || deps.exists(join(apps.scoutAppPath, RETIRED_SCOUT_MENU_HELPER_RELATIVE)) === true) {
      report("config.retired-app-path", "apps.scoutAppPath",
        `${apps.path} still sets apps.scoutAppPath to ${apps.scoutAppPath}, a retired Scout app. Scout ignores it.`);
    }
  }
}

function selectHostNextAction(findings: readonly HostFinding[]): HostNextAction | null {
  if (findings.length === 0) return null;
  const sorted = [...findings].sort((a, b) => VERDICT_RANK[b.verdict] - VERDICT_RANK[a.verdict]);
  const top = sorted[0]!;
  const action = top.actions[0];
  const requiresOperator = action?.kind === "quarantine-identity-file"
    || action?.kind === "rewrite-service-definition"
    || action?.kind === "remove-bundle"
    || action?.kind === "review-config";
  return {
    code: top.code,
    facet: top.facet,
    verdict: top.verdict,
    summary: top.message,
    command: action?.command ?? (requiresOperator ? "scout doctor --fix --dry-run" : "scout doctor --fix"),
    requiresOperator,
  };
}

function attachOwnership(facets: Record<HostFacetId, HostFacet>, rows: HostOwnershipRow[], deps: HostInventoryDeps): void {
  for (const row of rows) {
    let target: HostFacet | null = null;
    if (row.kind === "app") {
      const kind = classifyScoutBundleId(row.bundleId);
      target = kind === "desktop" ? facets.desktop : kind === "retired-swift-app" || kind === "retired-menu" ? facets.retired : null;
    } else if (row.kind === "launch-agent") {
      target = row.launchdLabel === deps.serviceLabel ? facets.runtime
        : row.launchdLabel === SCOUT_COMPUTER_LAUNCHD_LABEL ? facets.computer
        : row.launchdLabel && isRetiredScoutLaunchdLabel(row.launchdLabel) ? facets.retired
        : null;
    }
    if (!target) continue;
    target.ownership.push(row);
    if (row.presence === "missing") {
      addFinding(target, {
        code: `${target.id}.ledger-target-missing`,
        verdict: "drift",
        message: `Scout recorded installing ${row.path}, but it is not there now.`,
        actions: [{ kind: "forget-ledger-row", target: row.id }],
      });
    }
    // Provenance from the ledger, when the row names what is installed now.
    if (row.presence === "installed" && row.path === target.path && row.source && !target.source) {
      target.source = row.source as HostSource;
    }
  }
}

// --- Assembly ---------------------------------------------------------------

/** Never throws: every probe failure becomes `unknown`. */
export async function inspectHostInventory(deps: HostInventoryDeps): Promise<HostInventory> {
  const now = deps.now();
  const safe = async <T>(read: () => Awaitable<T>, fallback: T): Promise<T> => {
    try { return await read(); } catch { return fallback; }
  };
  const [processes, health, ledgerRows, manifest, cli, browserCompanion] = await Promise.all([
    safe(() => deps.processes(), null),
    deps.runtimeHealth().catch((error): HostRuntimeHealth => ({
      reachable: false, ok: null, nodeId: null, version: null, commit: null, mode: null, services: {},
      error: error instanceof Error ? error.message : String(error),
    })),
    deps.ledger().catch(() => null),
    safe(() => deps.hostManifest?.() ?? loadScoutHostManifest(), null).then((loaded) => loaded ?? loadScoutHostManifest()),
    safe(() => inspectCli(deps), facet("cli", "Scout CLI")),
    safe(() => inspectBrowserCompanion(deps), facet("browser-companion", "Browser Companion")),
  ]);

  cli.owner = cli.source === "checkout" ? "checkout" : "bundled";
  cli.expected = { version: manifest.cliVersion, digest: null };
  const observation = await safe<RuntimeObservation>(
    () => inspectRuntime(deps, health, processes, cli, now),
    { runtime: facet("runtime", "Runtime service (scoutd and broker)"), environment: {} },
  );
  const { runtime } = observation;
  runtime.owner = runtime.source === "checkout" ? "checkout" : "bundled";
  runtime.expected = { version: manifest.cliVersion, digest: null };
  const identity = await safe(() => inspectIdentity(deps), facet("identity", "Host identity (~/.openscout/identity)"));
  const account = await safe(() => inspectAccount(deps), facet("account", "Cloud account"));
  const mesh = await safe(() => inspectMesh(deps, manifest), facet("mesh", "Cloud MCP bridge (mesh extension)"));
  const sharedMcp = await safe(() => inspectSharedMcp(deps), facet("shared-mcp", "Shared MCP server"));
  const config = await safe(() => inspectConfig(deps), facet("config", "Layered configuration"));
  await safe(() => inspectLegacyApps(deps, config), undefined);
  let desktop: HostFacet;
  let desk: HostFacet;
  let computer: HostFacet;
  let retired: HostFacet;
  if (deps.platform === "darwin") {
    const found = await safe(() => inspectDesktop(deps, processes, now), null);
    desktop = found?.desktop ?? facet("desktop", "Scout Desktop");
    [desk, computer, retired] = await Promise.all([
      safe(async () => found ? inspectDesk(deps, found, processes, now) : null, null),
      safe(async () => found ? inspectComputer(deps, found, processes, now) : null, null),
      safe(async () => found ? inspectRetired(deps, found, processes) : null, null),
    ]).then(([deskFacet, computerFacet, retiredFacet]) => [
      deskFacet ?? facet("desk", "Scout Desk (menu bar helper)"),
      computerFacet ?? facet("computer", "Scout Computer"),
      retiredFacet ?? facet("retired", "Retired Scout parts"),
    ] as const);
  } else {
    const reason = "macOS app bundles and launchd do not apply on this platform";
    desktop = notApplicable("desktop", "Scout Desktop", reason);
    desk = notApplicable("desk", "Scout Desk (menu bar helper)", reason);
    computer = notApplicable("computer", "Scout Computer", reason);
    retired = notApplicable("retired", "Retired Scout parts", reason);
  }
  const web = await safe(() => inspectWeb(deps, health, observation, processes), facet("web", "Scout web"));
  const pairing = await safe(() => inspectPairing(processes, runtime), facet("pairing", "Phone pairing"));

  const facets: Record<HostFacetId, HostFacet> = {
    cli,
    runtime,
    identity,
    account,
    mesh,
    "shared-mcp": sharedMcp,
    config,
    desktop,
    desk,
    computer,
    web,
    pairing,
    "browser-companion": browserCompanion,
    retired,
  };
  const rows = (ledgerRows ?? []).map((record) => ownershipRow(record, deps));
  attachOwnership(facets, rows, deps);

  for (const entry of Object.values(facets)) {
    entry.verdict = worstHostVerdict(entry.findings.map((finding) => finding.verdict));
    if (!entry.summary) entry.summary = "could not be inspected";
  }
  const findings = HOST_FACET_IDS.flatMap((id) => facets[id].findings);
  const seen = new Set<string>();
  const actions = findings.flatMap((finding) => finding.actions).filter((action) => {
    const key = `${action.facet}\0${action.kind}\0${action.target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const unknown = HOST_FACET_IDS.filter((id) => facets[id].install === "unknown" || facets[id].run === "unknown");

  return {
    schema: HOST_INVENTORY_SCHEMA,
    observedAt: now,
    platform: deps.platform,
    arch: deps.arch,
    verdict: worstHostVerdict(findings.map((finding) => finding.verdict)),
    complete: unknown.length === 0 && ledgerRows !== null,
    unknown,
    manifest: {
      cliVersion: manifest.cliVersion,
      coreToolCatalogDigest: manifest.coreToolCatalogDigest,
      source: manifest.source,
    },
    nextAction: selectHostNextAction(findings),
    facets,
    findings,
    actions,
    ledger: { path: deps.ledgerPath, readable: ledgerRows !== null, rows },
  };
}
