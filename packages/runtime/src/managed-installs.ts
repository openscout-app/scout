import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { assertTestIsolatedUserData, resolveOpenScoutSupportPaths } from "./support-paths.js";

export type ManagedInstallKind =
  | "skill"
  | "mcp"
  | "statusline"
  | "hook"
  | "config"
  | "service"
  | "binary"
  /** A macOS app bundle Scout installed, such as /Applications/Scout.app. */
  | "app"
  /** A launchd launch agent (or systemd user unit) Scout wrote. */
  | "launch-agent";

/** Where an installed part came from. */
export type ManagedInstallSource =
  | "release"
  | "checkout"
  | "npm"
  | "brew"
  | "bun"
  | "local";

export const MANAGED_INSTALL_SOURCES: readonly ManagedInstallSource[] = ["release", "checkout", "npm", "brew", "bun", "local"];

export type ManagedInstallStatus =
  | "active"
  | "disabled"
  | "missing"
  | "error";

export type ManagedInstallRecord = {
  id: string;
  kind: ManagedInstallKind;
  owner: "openscout" | "hudsonkit" | string;
  name: string;
  title: string;
  status: ManagedInstallStatus;
  harness?: string;
  provider?: string;
  targetPath?: string;
  sourcePath?: string;
  backupPath?: string;
  version?: string;
  /** Provenance of the installed part. Recorded for `app` and `launch-agent` rows. */
  source?: ManagedInstallSource;
  /** CFBundleIdentifier of an `app` row. */
  bundleId?: string;
  /** launchd label (or systemd unit name) of a `launch-agent` row. */
  launchdLabel?: string;
  installedAt: number;
  updatedAt: number;
  lastVerifiedAt?: number;
  uninstall?: {
    strategy: "delete-target" | "restore-backup" | "manual";
    command?: string;
    notes?: string;
  };
  metadata?: Record<string, unknown>;
};

export type ManagedInstallsFile = {
  version: 1;
  updatedAt: number;
  installs: ManagedInstallRecord[];
};

function emptyManagedInstallsFile(now = Date.now()): ManagedInstallsFile {
  return {
    version: 1,
    updatedAt: now,
    installs: [],
  };
}

function stableInstallId(input: {
  kind: ManagedInstallKind;
  owner: string;
  name: string;
  harness?: string;
  provider?: string;
  targetPath?: string;
}): string {
  const key = [
    input.owner,
    input.kind,
    input.name,
    input.harness ?? "",
    input.provider ?? "",
    input.targetPath ?? "",
  ].join("\0");
  return `install.${createHash("sha256").update(key).digest("hex").slice(0, 18)}`;
}

function normalizeManagedInstallsFile(value: unknown): ManagedInstallsFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return emptyManagedInstallsFile();
  }
  const candidate = value as Partial<ManagedInstallsFile>;
  const installs = Array.isArray(candidate.installs)
    ? candidate.installs.filter((entry): entry is ManagedInstallRecord =>
        Boolean(entry)
        && typeof entry === "object"
        && !Array.isArray(entry)
        && typeof (entry as ManagedInstallRecord).id === "string"
        && typeof (entry as ManagedInstallRecord).kind === "string"
        && typeof (entry as ManagedInstallRecord).name === "string",
      )
    : [];
  return {
    version: 1,
    updatedAt: typeof candidate.updatedAt === "number" ? candidate.updatedAt : Date.now(),
    installs,
  };
}

/** Parse a ledger document. Unknown kinds and fields are kept; malformed rows are dropped. */
export function parseManagedInstallsFile(value: unknown): ManagedInstallsFile {
  return normalizeManagedInstallsFile(value);
}

async function readManagedInstallsFile(path = resolveOpenScoutSupportPaths().managedInstallsPath): Promise<ManagedInstallsFile> {
  try {
    return normalizeManagedInstallsFile(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return emptyManagedInstallsFile();
  }
}

/**
 * The ledger for a write that must not lose rows: a missing ledger starts
 * empty, but one that cannot be read or does not parse as a ledger throws
 * rather than being replaced.
 */
async function readManagedInstallsFileStrict(path = resolveOpenScoutSupportPaths().managedInstallsPath): Promise<ManagedInstallsFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return emptyManagedInstallsFile();
    throw error;
  }
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray((value as { installs?: unknown }).installs)) {
    throw new Error(`${path} is not a managed-installs ledger`);
  }
  const file = normalizeManagedInstallsFile(value);
  const raw = value as ManagedInstallsFile;
  if (raw.version !== 1 || raw.installs.length !== file.installs.length) {
    throw new Error(`${path} contains invalid or unsupported ledger data`);
  }
  return { ...raw, ...file };
}

async function writeManagedInstallsFile(file: ManagedInstallsFile, path = resolveOpenScoutSupportPaths().managedInstallsPath): Promise<void> {
  assertTestIsolatedUserData("write the managed-installs registry", "OPENSCOUT_SUPPORT_DIRECTORY");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(file, null, 2) + "\n", "utf8");
}

export async function readManagedInstalls(): Promise<ManagedInstallRecord[]> {
  return (await readManagedInstallsFile()).installs;
}

/**
 * The ledger at `path`, or null when it exists but cannot be read or parsed.
 * A ledger that does not exist yet is empty, not unknown.
 */
export async function readManagedInstallsAt(path: string, strict = false): Promise<ManagedInstallRecord[] | null> {
  try {
    if (strict) return (await readManagedInstallsFileStrict(path)).installs;
    return normalizeManagedInstallsFile(JSON.parse(await readFile(path, "utf8"))).installs;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? [] : null;
  }
}

/** Whether a row's target is on disk now. A row never proves presence by itself. */
export type ManagedInstallPresence = "installed" | "missing" | "unknown";

export function managedInstallPresence(
  record: Pick<ManagedInstallRecord, "targetPath">,
  exists: (path: string) => boolean | null,
): ManagedInstallPresence {
  if (!record.targetPath) return "unknown";
  const present = exists(record.targetPath);
  return present === null ? "unknown" : present ? "installed" : "missing";
}

export type ManagedInstallInput = Omit<ManagedInstallRecord, "id" | "installedAt" | "updatedAt"> & {
  id?: string;
  installedAt?: number;
  updatedAt?: number;
};

/** The ownership row for an app bundle Scout wrote. */
export function managedAppInstall(input: {
  name: string;
  title: string;
  path: string;
  bundleId: string;
  source: ManagedInstallSource;
  version?: string | null;
  metadata?: Record<string, unknown>;
}): ManagedInstallInput {
  return {
    kind: "app",
    owner: "openscout",
    name: input.name,
    title: input.title,
    status: "active",
    targetPath: input.path,
    bundleId: input.bundleId,
    source: input.source,
    ...(input.version ? { version: input.version } : {}),
    // Removing a bundle needs its processes quit first; `scout uninstall`
    // owns that order, so the ledger names the strategy, not a raw delete.
    uninstall: { strategy: "manual", command: "scout uninstall", notes: "Quit the app, then remove the bundle." },
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}

/** The ownership row for a launch agent (or systemd user unit) Scout wrote. */
export function managedLaunchAgentInstall(input: {
  name: string;
  title: string;
  label: string;
  path: string;
  source: ManagedInstallSource;
  version?: string | null;
  uninstallCommand?: string;
  metadata?: Record<string, unknown>;
}): ManagedInstallInput {
  return {
    kind: "launch-agent",
    owner: "openscout",
    name: input.name,
    title: input.title,
    status: "active",
    targetPath: input.path,
    launchdLabel: input.label,
    source: input.source,
    ...(input.version ? { version: input.version } : {}),
    // Deleting a loaded plist leaves the job running: unload first.
    uninstall: { strategy: "manual", command: input.uninstallCommand ?? "scout uninstall", notes: "Unload the job, then remove its definition." },
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}

export async function upsertManagedInstall(
  input: ManagedInstallInput,
  now = Date.now(),
  path?: string,
): Promise<ManagedInstallRecord> {
  return upsertInto(await readManagedInstallsFile(path), input, now, path);
}

async function upsertInto(
  file: ManagedInstallsFile,
  input: ManagedInstallInput,
  now: number,
  path?: string,
): Promise<ManagedInstallRecord> {
  const id = input.id ?? stableInstallId(input);
  const existing = file.installs.find((entry) => entry.id === id);
  const next: ManagedInstallRecord = {
    ...input,
    id,
    installedAt: input.installedAt ?? existing?.installedAt ?? now,
    updatedAt: input.updatedAt ?? now,
  };
  // Reconfirming the same installation is not an update.
  if (existing && input.updatedAt === undefined
    && JSON.stringify(existing) === JSON.stringify({ ...next, updatedAt: existing.updatedAt })) {
    return existing;
  }
  const installs = [
    ...file.installs.filter((entry) => entry.id !== id),
    next,
  ].sort((lhs, rhs) =>
    lhs.kind.localeCompare(rhs.kind)
    || (lhs.harness ?? "").localeCompare(rhs.harness ?? "")
    || lhs.name.localeCompare(rhs.name),
  );
  await writeManagedInstallsFile({
    version: 1,
    updatedAt: now,
    installs,
  }, path);
  return next;
}

/** Forget only the observed missing Scout target, never a replacement row. */
export async function forgetMissingManagedInstall(path: string, id: string, target: string): Promise<void> {
  const file = await readManagedInstallsFileStrict(path);
  const matches = file.installs.filter((row) => row.id === id);
  const row = matches[0];
  if (matches.length !== 1 || !row || row.owner !== "openscout" || row.targetPath !== target
    || (row.kind !== "app" && row.kind !== "launch-agent")) throw new Error("Ledger ownership changed");
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("Ledger target exists");
  await writeManagedInstallsFile({ ...file, updatedAt: Date.now(), installs: file.installs.filter((entry) => entry !== row) }, path);
}

export async function removeManagedInstall(id: string, now = Date.now()): Promise<boolean> {
  const file = await readManagedInstallsFile();
  const installs = file.installs.filter((entry) => entry.id !== id);
  if (installs.length === file.installs.length) {
    return false;
  }
  await writeManagedInstallsFile({
    version: 1,
    updatedAt: now,
    installs,
  });
  return true;
}

/**
 * Record an ownership row without letting the ledger fail the install that
 * wrote the part. Returns null when the row could not be written. A ledger
 * that exists but cannot be read or parsed is left as it is: the row is
 * skipped rather than written over the rows already there.
 */
export async function recordManagedInstall(
  input: ManagedInstallInput,
  now = Date.now(),
  path?: string,
): Promise<ManagedInstallRecord | null> {
  try {
    return await upsertInto(await readManagedInstallsFileStrict(path), input, now, path);
  } catch {
    return null;
  }
}

/**
 * Where a part on disk came from, from its resolved path alone: a global bun
 * or npm install, Homebrew, a source checkout (`isCheckout` answers that), or
 * any other local path. Null when there is no path to judge.
 */
export function managedInstallSourceForPath(
  path: string | null | undefined,
  isCheckout: (path: string) => boolean = () => false,
): ManagedInstallSource | null {
  if (!path) return null;
  if (path.includes("/.bun/install/global/") || path.includes("/install/global/node_modules/@openscout/scout/")) return "bun";
  if (path.includes("/Cellar/") || path.includes("/homebrew/")) return "brew";
  if (path.includes("/lib/node_modules/")) return "npm";
  if (isCheckout(path)) return "checkout";
  return "local";
}
