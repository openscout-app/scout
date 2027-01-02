export function normalizeCliBinaryMtimeMs(value: number): number {
  return Math.floor(value);
}

export function shouldEnsureBrokerUptodateForCommand(command: string | null, args: string[] = []): boolean {
  if (!command || command === "doctor" || command === "quarantine" || command === "deputy" || command === "work-retry" || command === "hooks" || command === "uninstall" || args.includes("--help") || args.includes("-h")) return false;
  // Radar and local proposals never require a restart or a CLI checkpoint.
  if (command === "memory" && (args[0] === "radar" || args[0] === "dream" || args[0] === "proposals")) return false;
  // Read-only roster/live inspection must not restart what it is observing.
  if (command === "who" || command === "check" || command === "recent" || command === "where" || command === "locate" || command === "route" || command === "hosts" || command === "whoami" || command === "here" || command === "extensions") return false;
  // scout-base supervises the mesh bridge; a bridge (re)start that restarts the
  // broker service would take down its own supervisor.
  // Guest administration is HTTP-only and must not manage the broker lifecycle.
  if (command === "mesh" && (args[0] === "bridge" || args[0] === "guests")) return false;
  // Local-only knowledge search does not need broker maintenance, and the web
  // download commands only restart the web server, never the broker. Signing
  // in only talks to the download host.
  if (command === "web" || command === "auth") return false;
  // Reporting or choosing the web server must not restart the runtime it describes.
  if (command === "server" && (args[0] === "status" || args[0] === "use")) return false;
  // Preview and manage existing cards against the selected runtime, never restart it to add support.
  if (command === "show" && args.some(arg => arg === "--remove" || arg === "--restore" || arg === "--dry-run")) return false;
  // A one-shot prompt runs a harness CLI directly; it only reads quota gauges.
  if (command === "prompt") return false;
  // Editing personal files, reading catalogs and previewing a run never dispatch work.
  if (command === "skills" || (command === "run" && args.includes("--dry-run"))) return false;
  // A restart could end the session a play continues. Preview, run and status use the runtime as it is.
  if (command === "play") return false;
  // The work cutover reads the stores directly; restarting the broker would move the snapshot it inspects.
  if (command === "work" && args[0] === "cutover") return false;
  // The Linux updater owns the stop/migrate/restart sequence, including inactive services.
  if (process.platform === "linux" && (command === "update" || command === "install")) return false;
  // Opening or checking the desktop app and read-only update/install checks must never auto-restart the broker.
  if (command === "desktop" || command === "app") {
    const verb = args.find((arg) => !arg.startsWith("-"));
    if (!verb || verb === "open" || verb === "status" || args.includes("--check") || args.includes("--dry-run") || args.includes("-n")) {
      return false;
    }
  }
  if (command === "deliver" || command === "version") return false;
  if (
    (command === "update" || command === "install")
    && (args.includes("--check") || args.includes("--dry-run") || args.includes("-n"))
  ) {
    return false;
  }
  // Settings, home layout, and local scope commands operate on local files/caches and must never restart the broker.
  if (command === "settings" || command === "home" || command === "scope" || command === "storage") return false;
  // Worktree GC only reads the broker to protect running sessions.
  if (command === "worktree") return false;
  // Session Hub commands and the foreground runner do not need the broker.
  if (command === "hub" && ["status", "join", "leave", "hooks", "runner"].includes(args.find((arg) => !arg.startsWith("-")) ?? "status")) return false;
  return command !== "chat" && command !== "status" && command !== "report" && command !== "feedback" && command !== "mcp" && command !== "statusline" && command !== "permission-hook" && command !== "hook" && command !== "search" && command !== "query";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function firstNonEmptyString(values: unknown[]): string | null {
  for (const value of values) {
    const stringValue = readNonEmptyString(value);
    if (stringValue) {
      return stringValue;
    }
  }
  return null;
}

export type ScoutBuildIdentity = {
  display: string | null;
  packageName: string | null;
  version: string | null;
  commit: string | null;
  buildId: string | null;
};

function emptyBuildIdentity(): ScoutBuildIdentity {
  return {
    display: null,
    packageName: null,
    version: null,
    commit: null,
    buildId: null,
  };
}

function buildIdentityHasComparableValue(identity: ScoutBuildIdentity): boolean {
  return Boolean(identity.version || identity.commit || identity.buildId);
}

function buildIdentityHasAnyValue(identity: ScoutBuildIdentity): boolean {
  return Boolean(identity.display || buildIdentityHasComparableValue(identity));
}

function readBuildIdentityRecord(record: Record<string, unknown>): ScoutBuildIdentity {
  const packageName = firstNonEmptyString([record.packageName, record.name]);
  const version = firstNonEmptyString([
    record.version,
    record.appVersion,
    record.runtimeVersion,
    record.cliVersion,
    record.scoutVersion,
  ]);
  const commit = firstNonEmptyString([
    record.commit,
    record.gitSha,
    record.gitSHA,
    record.sha,
  ]);
  const buildId = firstNonEmptyString([
    record.buildId,
    record.buildID,
    record.id,
  ]);
  const display = firstNonEmptyString([
    record.identity,
    record.buildIdentity,
    record.runtimeBuild,
    record.scoutBuild,
    buildId,
    commit,
    version,
  ]);

  return {
    display,
    packageName,
    version,
    commit,
    buildId,
  };
}

function readBuildIdentity(value: unknown): ScoutBuildIdentity {
  const direct = readNonEmptyString(value);
  if (direct) {
    return {
      ...emptyBuildIdentity(),
      display: direct,
      version: direct,
    };
  }
  if (isRecord(value)) {
    return readBuildIdentityRecord(value);
  }
  return emptyBuildIdentity();
}

function mergeBuildIdentity(primary: ScoutBuildIdentity, fallback: ScoutBuildIdentity): ScoutBuildIdentity {
  return {
    display: primary.display ?? fallback.display,
    packageName: primary.packageName ?? fallback.packageName,
    version: primary.version ?? fallback.version,
    commit: primary.commit ?? fallback.commit,
    buildId: primary.buildId ?? fallback.buildId,
  };
}

function extractBuildIdentityFromRecord(record: Record<string, unknown>): ScoutBuildIdentity {
  const healthRecord = isRecord(record.health) ? record.health : null;
  const statusRecord = isRecord(record.status) ? record.status : null;
  const healthBuild = healthRecord && isRecord(healthRecord.build) ? readBuildIdentityRecord(healthRecord.build) : null;
  if (healthBuild && buildIdentityHasAnyValue(healthBuild)) {
    return healthBuild;
  }

  if (statusRecord) {
    const statusIdentity = extractBuildIdentityFromRecord(statusRecord);
    if (buildIdentityHasAnyValue(statusIdentity)) {
      return statusIdentity;
    }
  }

  const buildIdentity = readBuildIdentity(record.build);
  const inlineIdentity = readBuildIdentityRecord(record);
  const merged = mergeBuildIdentity(buildIdentity, inlineIdentity);
  return buildIdentityHasAnyValue(merged) ? merged : emptyBuildIdentity();
}

export function extractBuildIdentityPartsFromScoutdPayload(payload: unknown): ScoutBuildIdentity {
  if (!isRecord(payload)) {
    return emptyBuildIdentity();
  }
  return extractBuildIdentityFromRecord(payload);
}

export function extractBuildIdentityFromScoutdPayload(payload: unknown): string | null {
  return extractBuildIdentityPartsFromScoutdPayload(payload).display;
}

export function resolveCurrentCliBuildIdentity(
  env: Record<string, string | undefined>,
  fallbackVersion: string,
): string | null {
  return firstNonEmptyString([
    env.OPENSCOUT_BUILD_ID,
    env.SCOUT_BUILD_ID,
    env.SCOUT_APP_VERSION,
    fallbackVersion,
  ]);
}

export function resolveCurrentCliBuildIdentityParts(
  env: Record<string, string | undefined>,
  fallbackVersion: string,
): ScoutBuildIdentity {
  const buildId = firstNonEmptyString([env.OPENSCOUT_BUILD_ID, env.SCOUT_BUILD_ID]);
  const commit = firstNonEmptyString([
    env.OPENSCOUT_BUILD_COMMIT,
    env.OPENSCOUT_BUILD_SHA,
    env.GIT_COMMIT,
    env.GIT_SHA,
  ]);
  const version = firstNonEmptyString([
    env.SCOUT_APP_VERSION,
    env.OPENSCOUT_VERSION,
    env.npm_package_version,
    fallbackVersion,
  ]);

  return {
    display: buildId ?? commit ?? version,
    packageName: null,
    version,
    commit,
    buildId,
  };
}

function normalizeBuildIdentity(input: ScoutBuildIdentity | string | null): ScoutBuildIdentity {
  if (typeof input === "string") {
    return readBuildIdentity(input);
  }
  return input ?? emptyBuildIdentity();
}

export function canCompareBrokerBuildIdentity(
  currentIdentity: ScoutBuildIdentity | string | null,
  runningIdentity: ScoutBuildIdentity | string | null,
): boolean {
  const current = normalizeBuildIdentity(currentIdentity);
  const running = normalizeBuildIdentity(runningIdentity);
  return Boolean(
    (current.buildId && running.buildId)
      || (current.commit && running.commit)
      || (current.version && running.version),
  );
}

export function shouldRestartBrokerForBuildIdentity(
  currentIdentity: ScoutBuildIdentity | string | null,
  runningIdentity: ScoutBuildIdentity | string | null,
): boolean {
  const current = normalizeBuildIdentity(currentIdentity);
  const running = normalizeBuildIdentity(runningIdentity);
  if (current.buildId && running.buildId) {
    return current.buildId !== running.buildId;
  }
  if (current.commit && running.commit) {
    return current.commit !== running.commit;
  }
  if (current.version && running.version) {
    return current.version !== running.version;
  }
  return false;
}
