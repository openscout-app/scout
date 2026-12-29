import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

import {
  ANTIGRAVITY_CLI_MANIFEST_BASE,
  antigravityCliTarget,
  parseAntigravityCliRelease,
  type AntigravityCliReleaseAsset,
} from "./release-manifest.js";

const execFileAsync = promisify(execFile);

const MIN_ACP_VERSION: readonly [number, number, number] = [1, 5, 1];
const LOCAL_PROBE_CACHE_TTL_MS = 5_000;
const MANIFEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;
const LOCK_WAIT_TIMEOUT_MS = 2 * 60_000;
const LOCK_POLL_MS = 250;
const RELEASE_RECORD_FILE = ".install-complete.json";

export interface ResolvedAntigravityExecutable {
  readonly executablePath: string;
  readonly source: "override" | "local" | "managed";
  readonly version: string | null;
}

interface InstalledReleaseRecord {
  readonly releaseId: string;
  readonly version: string;
  readonly executable: {
    readonly name: string;
    readonly bytes: number;
  };
}

type ProbeCacheEntry = {
  executablePath: string;
  mtimeMs: number;
  checkedAt: number;
  version: string | null;
  supportsAcp: boolean;
};

const probeCache = new Map<string, ProbeCacheEntry>();

export function clearAntigravityProbeCache(): void {
  probeCache.clear();
}

function parseSemverTriplet(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const match = /(\d+)\.(\d+)\.(\d+)/u.exec(raw);
  if (!match) return null;
  return [
    Number.parseInt(match[1]!, 10),
    Number.parseInt(match[2]!, 10),
    Number.parseInt(match[3]!, 10),
  ];
}

function versionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i++) {
    if (actual[i]! !== minimum[i]!) return actual[i]! > minimum[i]!;
  }
  return true;
}

function resolveOpenscoutHome(env: NodeJS.ProcessEnv): string {
  const explicit = env.OPENSCOUT_HOME?.trim();
  if (explicit) return explicit;
  const support = env.OPENSCOUT_SUPPORT_DIRECTORY?.trim();
  if (support) return support;
  const home = env.HOME?.trim() || homedir();
  return join(home, ".openscout");
}

export function resolveManagedAntigravityDirectory(options: {
  env?: NodeJS.ProcessEnv;
  baseDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
} = {}): string {
  const env = options.env ?? process.env;
  const baseDir = options.baseDir ?? resolveOpenscoutHome(env);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  return join(baseDir, "tools", "antigravity-acp", `${platform}-${arch}`);
}

function findExecutableOnPath(binaryName: string, env: NodeJS.ProcessEnv): string | null {
  const rawPath = env.PATH ?? "";
  for (const dir of rawPath.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = join(trimmed, binaryName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function runClosedStdinProbe(
  executablePath: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  maxBytes: number,
  timeoutMs = 5_000,
): Promise<{ exitCode: number; output: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(executablePath, [...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error("probe timeout"));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      if (totalBytes >= maxBytes) return;
      const slice = chunk.subarray(0, maxBytes - totalBytes);
      chunks.push(slice);
      totalBytes += slice.byteLength;
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        output: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

async function probeAntigravityBinary(
  executablePath: string,
  env: NodeJS.ProcessEnv,
  options: { now?: number; requireSemver?: boolean } = {},
): Promise<{ version: string | null; supportsAcp: boolean }> {
  const now = options.now ?? Date.now();
  const requireSemver = Boolean(options.requireSemver);
  const info = await stat(executablePath).catch(() => null);
  if (!info?.isFile()) return { version: null, supportsAcp: false };
  if (process.platform !== "win32" && (info.mode & 0o111) === 0) {
    return { version: null, supportsAcp: false };
  }

  const cacheKey = `${executablePath}:${requireSemver ? "strict" : "local"}`;
  const cached = probeCache.get(cacheKey);
  if (
    cached
    && cached.mtimeMs === info.mtimeMs
    && now - cached.checkedAt < LOCAL_PROBE_CACHE_TTL_MS
  ) {
    return { version: cached.version, supportsAcp: cached.supportsAcp };
  }

  const probeEnv: NodeJS.ProcessEnv = {
    ...env,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  let version: string | null = null;
  let supportsAcp = false;
  try {
    const versionRes = await runClosedStdinProbe(executablePath, ["--version"], probeEnv, 16 * 1024);
    if (versionRes.exitCode === 0) {
      const trimmedVersion = versionRes.output.trim();
      const triplet = parseSemverTriplet(trimmedVersion);
      if (triplet && versionAtLeast(triplet, MIN_ACP_VERSION)) {
        version = triplet.join(".");
        const helpRes = await runClosedStdinProbe(executablePath, ["acp", "--help"], probeEnv, 32 * 1024);
        supportsAcp =
          helpRes.exitCode === 0
          && (helpRes.output.includes("--stdio") || (!requireSemver && helpRes.output.trim() === ""));
      } else if (!triplet && !requireSemver && trimmedVersion === "") {
        // Stdin-driven ACP JSON-RPC wrapper or shim placed explicitly on local PATH / ~/.local/bin/agy.
        supportsAcp = true;
      }
    }
  } catch {
    version = null;
    supportsAcp = false;
  }

  probeCache.set(cacheKey, {
    executablePath,
    mtimeMs: info.mtimeMs,
    checkedAt: now,
    version,
    supportsAcp,
  });
  return { version, supportsAcp };
}

async function isSymbolicLink(targetPath: string): Promise<boolean> {
  const info = await lstat(targetPath).catch(() => null);
  return Boolean(info?.isSymbolicLink());
}

async function resolveInstalledManagedExecutable(
  managedDirectory: string,
  platform: NodeJS.Platform,
): Promise<ResolvedAntigravityExecutable | null> {
  if (await isSymbolicLink(managedDirectory)) return null;
  const activePath = join(managedDirectory, "active.json");
  const rawActive = await readFile(activePath, "utf8").catch(() => null);
  if (!rawActive || rawActive.length > 8 * 1024) return null;

  let releaseId = "";
  try {
    const parsed = JSON.parse(rawActive) as { releaseId?: unknown };
    releaseId = typeof parsed.releaseId === "string" ? parsed.releaseId.trim() : "";
  } catch {
    return null;
  }
  if (!/^[a-f0-9]{64}$/u.test(releaseId)) return null;

  const versionsDir = join(managedDirectory, "versions");
  const versionDir = join(versionsDir, releaseId);
  if ((await isSymbolicLink(versionsDir)) || (await isSymbolicLink(versionDir))) return null;

  const recordPath = join(versionDir, RELEASE_RECORD_FILE);
  if (await isSymbolicLink(recordPath)) return null;
  const rawRecord = await readFile(recordPath, "utf8").catch(() => null);
  if (!rawRecord || rawRecord.length > 8 * 1024) return null;

  let record: InstalledReleaseRecord;
  try {
    record = JSON.parse(rawRecord) as InstalledReleaseRecord;
  } catch {
    return null;
  }
  if (
    record.releaseId !== releaseId
    || typeof record.version !== "string"
    || typeof record.executable?.name !== "string"
    || typeof record.executable?.bytes !== "number"
  ) {
    return null;
  }

  const executablePath = join(versionDir, record.executable.name);
  if (await isSymbolicLink(executablePath)) return null;
  const info = await stat(executablePath).catch(() => null);
  if (!info?.isFile() || info.size !== record.executable.bytes) return null;
  if (platform !== "win32" && (info.mode & 0o111) === 0) return null;

  return {
    executablePath,
    source: "managed",
    version: record.version,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function withExclusiveInstallLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`, "utf8");
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      try {
        const raw = await readFile(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown; at?: unknown };
        const holderPid = typeof parsed.pid === "number" ? parsed.pid : -1;
        const heldAt = typeof parsed.at === "number" ? parsed.at : 0;
        if (!isPidAlive(holderPid) || (heldAt > 0 && Date.now() - heldAt > DOWNLOAD_TIMEOUT_MS)) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // Might be half-written; wait briefly and retry.
      }
      if (Date.now() >= deadline) {
        throw new Error(
          "Timed out waiting for another Antigravity CLI download to finish. Retry the ask in a moment.",
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}

async function writeAtomicJson(targetPath: string, payload: unknown, mode = 0o600): Promise<void> {
  const tempPath = `${targetPath}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode });
  await rename(tempPath, targetPath);
}

async function downloadAndVerifyArchive(
  asset: AntigravityCliReleaseAsset,
  archivePath: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<void> {
  const response = await fetchImpl(asset.url, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(
      `Could not download Antigravity CLI ${asset.version} from Google (HTTP ${response.status}). Check network connectivity or install 'agy' manually.`,
    );
  }

  const hash = createHash("sha512");
  let downloadedBytes = 0;
  const out = createWriteStream(archivePath, { mode: 0o600 });

  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      const buffer = Buffer.from(chunk);
      downloadedBytes += buffer.byteLength;
      if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
        throw new Error("Antigravity CLI download exceeded maximum allowed size (512 MiB).");
      }
      hash.update(buffer);
      if (!out.write(buffer)) {
        await new Promise<void>((resolve, reject) => {
          out.once("drain", resolve);
          out.once("error", reject);
        });
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  } catch (error) {
    out.destroy();
    await unlink(archivePath).catch(() => undefined);
    throw error;
  }

  const actualSha512 = hash.digest("hex").toLowerCase();
  if (actualSha512 !== asset.sha512) {
    await unlink(archivePath).catch(() => undefined);
    throw new Error(
      `Antigravity CLI ${asset.version} failed SHA-512 checksum verification. Nothing was installed.`,
    );
  }
}

async function extractTarExecutable(
  archivePath: string,
  executableName: string,
  destinationFile: string,
  tarCommand = "tar",
): Promise<void> {
  const listRes = await execFileAsync(tarCommand, ["-tzf", archivePath], {
    timeout: 30_000,
    maxBuffer: 64 * 1024,
  });
  const typesRes = await execFileAsync(tarCommand, ["-tvzf", archivePath], {
    timeout: 30_000,
    maxBuffer: 64 * 1024,
  });
  const entries = String(listRes.stdout ?? "").trim().split(/\r?\n/u).filter(Boolean);
  const typeLines = String(typesRes.stdout ?? "").trim().split(/\r?\n/u).filter(Boolean);
  if (
    entries.length !== 1
    || entries[0] !== executableName
    || typeLines.length !== 1
    || !typeLines[0]!.startsWith("-")
  ) {
    throw new Error(
      "The downloaded Antigravity archive did not contain a single regular executable. Nothing was installed.",
    );
  }

  await new Promise<void>((resolve, reject) => {
    const child = spawn(tarCommand, ["-xOzf", archivePath, executableName], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = createWriteStream(destinationFile, { mode: 0o700 });
    let bytes = 0;
    let stderr = "";
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      child.kill();
      out.destroy();
      reject(err);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_EXECUTABLE_BYTES) {
        fail(new Error("Extracted Antigravity executable exceeded maximum allowed size."));
        return;
      }
      out.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8").slice(0, 2048);
    });
    child.on("error", (err) => fail(err));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        fail(new Error(`Failed to extract Antigravity archive (tar exited ${code}): ${stderr.trim()}`));
        return;
      }
      out.end((err?: Error | null) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      });
    });
  });
}

async function unlockDirectoryTree(dirPath: string, platform: NodeJS.Platform): Promise<void> {
  if (platform === "win32") return;
  await chmod(dirPath, 0o700).catch(() => undefined);
}

/**
 * Provisions Google's official SHA-512-verified Antigravity CLI binary on demand
 * into `~/.openscout/tools/antigravity-acp/<platform>-<arch>/versions/<releaseId>/`.
 */
export async function provisionManagedAntigravityExecutable(options: {
  env?: NodeJS.ProcessEnv;
  baseDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  musl?: boolean;
  fetchImpl?: typeof globalThis.fetch;
  releaseAsset?: AntigravityCliReleaseAsset;
  validateBinary?: (executablePath: string, expectedVersion: string) => Promise<void>;
  tarCommand?: string;
} = {}): Promise<ResolvedAntigravityExecutable> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const musl =
    options.musl
    ?? (platform === "linux"
      && existsSync(arch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1"));
  const target = antigravityCliTarget(platform, arch, musl);
  if (!target) {
    throw new Error(
      `Automatic Antigravity CLI provisioning is not supported on ${platform}/${arch}. Install 'agy' manually.`,
    );
  }

  const managedDirectory = resolveManagedAntigravityDirectory({
    env,
    baseDir: options.baseDir,
    platform,
    arch,
  });
  if (await isSymbolicLink(managedDirectory)) {
    throw new Error(
      "The managed Antigravity runtime directory is a symbolic link. Remove it before retrying.",
    );
  }
  await mkdir(managedDirectory, { recursive: true, mode: 0o700 });
  const versionsDir = join(managedDirectory, "versions");
  await mkdir(versionsDir, { recursive: true, mode: 0o700 });

  const lockPath = join(managedDirectory, ".install.lock");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return await withExclusiveInstallLock(lockPath, async () => {
    const already = await resolveInstalledManagedExecutable(managedDirectory, platform);
    if (already && (!options.releaseAsset || already.version === options.releaseAsset.version)) {
      return already;
    }

    let asset = options.releaseAsset ?? null;
    if (!asset) {
      const manifestUrl = `${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`;
      let manifestJson: unknown;
      try {
        const res = await fetchImpl(manifestUrl, {
          signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        manifestJson = await res.json();
      } catch (error) {
        throw new Error(
          `Could not fetch the Antigravity CLI release manifest from Google (${error instanceof Error ? error.message : String(error)}). Install 'agy' manually or check network connectivity.`,
        );
      }
      asset = parseAntigravityCliRelease(manifestJson, platform, arch, musl);
      if (!asset) {
        throw new Error(
          "The Antigravity CLI release manifest returned an invalid or untrusted download URL. Nothing was installed.",
        );
      }
    }

    const finalVersionDir = join(versionsDir, asset.releaseId);
    const stagingBase = join(managedDirectory, `.staging-${asset.releaseId.slice(0, 12)}-${randomBytes(4).toString("hex")}`);
    const stagingVersionDir = join(stagingBase, "release");
    const archivePath = join(stagingBase, asset.format === "executable" ? asset.executable.name : "archive.tar.gz");
    await mkdir(stagingVersionDir, { recursive: true, mode: 0o700 });

    try {
      await downloadAndVerifyArchive(asset, archivePath, fetchImpl);

      const stagedExecutable = join(stagingVersionDir, asset.executable.name);
      if (asset.format === "executable") {
        await copyFile(archivePath, stagedExecutable);
      } else {
        await extractTarExecutable(archivePath, asset.executable.name, stagedExecutable, options.tarCommand);
      }
      if (platform !== "win32") {
        await chmod(stagedExecutable, 0o755);
      }

      if (options.validateBinary) {
        await options.validateBinary(stagedExecutable, asset.version);
      } else {
        const probed = await probeAntigravityBinary(stagedExecutable, env, { requireSemver: true });
        if (!probed.supportsAcp) {
          throw new Error(
            `Provisioned Antigravity CLI ${asset.version} failed its 'acp --help' self-check.`,
          );
        }
      }

      const exeStat = await stat(stagedExecutable);
      const record: InstalledReleaseRecord = {
        releaseId: asset.releaseId,
        version: asset.version,
        executable: {
          name: asset.executable.name,
          bytes: exeStat.size,
        },
      };
      const stagedRecordPath = join(stagingVersionDir, RELEASE_RECORD_FILE);
      await writeFile(stagedRecordPath, `${JSON.stringify(record, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });

      // Lock files read-only BEFORE rename; lock the directory (0o500) AFTER
      // rename because macOS requires write permission on a moved directory to
      // update its `..` entry during cross-parent rename.
      if (platform !== "win32") {
        await chmod(stagedExecutable, 0o555);
        await chmod(stagedRecordPath, 0o400);
      }

      if (existsSync(finalVersionDir)) {
        await unlockDirectoryTree(finalVersionDir, platform);
        await rm(finalVersionDir, { recursive: true, force: true });
      }
      await rename(stagingVersionDir, finalVersionDir);
      if (platform !== "win32") {
        await chmod(finalVersionDir, 0o500);
      }

      await writeAtomicJson(join(managedDirectory, "active.json"), {
        releaseId: asset.releaseId,
      });

      return {
        executablePath: join(finalVersionDir, asset.executable.name),
        source: "managed",
        version: asset.version,
      };
    } finally {
      await unlockDirectoryTree(stagingVersionDir, platform).catch(() => undefined);
      await rm(stagingBase, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

/**
 * Resolves the Antigravity CLI executable for headless ACP sessions:
 *   1. Explicit override (`OPENSCOUT_AGY_BIN` / `AGY_BIN` / explicit path)
 *   2. Compatible local user install (`~/.local/bin/agy` or `$PATH` `agy`, >= 1.5.1, cached 5s)
 *   3. Existing managed install under `~/.openscout/tools/antigravity-acp/`
 *   4. On-demand SHA-512-verified download from Google's release manifest on first headless ask
 */
export async function resolveAntigravityExecutable(options: {
  explicitCommand?: string | null;
  env?: NodeJS.ProcessEnv;
  baseDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  allowAutoProvision?: boolean;
  fetchImpl?: typeof globalThis.fetch;
  releaseAsset?: AntigravityCliReleaseAsset;
  validateBinary?: (executablePath: string, expectedVersion: string) => Promise<void>;
  tarCommand?: string;
} = {}): Promise<ResolvedAntigravityExecutable> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  const envOverride = env.OPENSCOUT_AGY_BIN?.trim() || env.AGY_BIN?.trim();
  const explicit = options.explicitCommand?.trim();
  if (explicit && explicit !== "agy") {
    return { executablePath: explicit, source: "override", version: null };
  }
  if (envOverride) {
    return { executablePath: envOverride, source: "override", version: null };
  }

  const home = env.HOME?.trim() || homedir();
  const binaryName = platform === "win32" ? "agy.exe" : "agy";
  const localCandidates = [
    join(home, ".local", "bin", binaryName),
    findExecutableOnPath(binaryName, env),
  ].filter((entry): entry is string => Boolean(entry));

  const seen = new Set<string>();
  for (const candidate of localCandidates) {
    const resolvedDir = dirname(candidate);
    if (seen.has(candidate) || !resolvedDir) continue;
    seen.add(candidate);
    const probed = await probeAntigravityBinary(candidate, env);
    if (probed.supportsAcp) {
      return {
        executablePath: candidate,
        source: "local",
        version: probed.version,
      };
    }
  }

  const managedDirectory = resolveManagedAntigravityDirectory({
    env,
    baseDir: options.baseDir,
    platform,
    arch,
  });
  const managed = await resolveInstalledManagedExecutable(managedDirectory, platform);
  if (managed) return managed;

  const autoProvisionAllowed =
    options.allowAutoProvision !== false
    && env.OPENSCOUT_AGY_DISABLE_AUTO_PROVISION?.trim() !== "1";
  if (!autoProvisionAllowed) {
    throw new Error(
      "Antigravity CLI ('agy' >= 1.5.1) is not installed on this machine, and automatic provisioning is disabled.",
    );
  }

  return await provisionManagedAntigravityExecutable({
    env,
    baseDir: options.baseDir,
    platform,
    arch,
    fetchImpl: options.fetchImpl,
    releaseAsset: options.releaseAsset,
    validateBinary: options.validateBinary,
    tarCommand: options.tarCommand,
  });
}
