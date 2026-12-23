import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SCOUT_APP_VERSION } from "../lib/shared/product.ts";

export type ScoutBuildIdentity = {
  version: string | null;
  commit: string | null;
  builtAt: string | null;
  stale: boolean;
};

export type ScoutVersionInfo = {
  ok: true;
  schema: "scout.version/v1";
  version: string;
  commit: string | null;
  source: "checkout" | "package";
  executable: string;
  build?: ScoutBuildIdentity;
};

function readJsonFile(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function readRefFromPackedRefs(packedRefsPath: string, refName: string): string | null {
  if (!existsSync(packedRefsPath)) return null;
  try {
    const lines = readFileSync(packedRefsPath, "utf8").split("\n");
    for (const line of lines) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const [sha, ref] = line.trim().split(/\s+/);
      if (ref === refName && sha && /^[0-9a-f]{40}$/i.test(sha)) return sha;
    }
  } catch {
    return null;
  }
  return null;
}

/** Read the checked-out git HEAD commit without spawning git. Supports worktrees. */
export function readGitHeadCommit(startDirectory: string): string | null {
  let current = resolve(startDirectory);
  for (let depth = 0; depth < 6; depth += 1) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      try {
        let gitDir = dotGit;
        if (statSync(dotGit).isFile()) {
          const pointer = readFileSync(dotGit, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/.exec(pointer);
          if (!match) return null;
          gitDir = resolve(current, match[1]!.trim());
        }
        const headText = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
        if (/^[0-9a-f]{40}$/i.test(headText)) return headText;
        const refMatch = /^ref:\s*(.+)$/.exec(headText);
        if (!refMatch) return null;
        const refName = refMatch[1]!.trim();
        const directRef = join(gitDir, refName);
        if (existsSync(directRef)) {
          const sha = readFileSync(directRef, "utf8").trim();
          if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
        }
        const commonDirFile = join(gitDir, "commondir");
        const commonDir = existsSync(commonDirFile)
          ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim())
          : gitDir;
        const commonRef = join(commonDir, refName);
        if (existsSync(commonRef)) {
          const sha = readFileSync(commonRef, "utf8").trim();
          if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
        }
        return readRefFromPackedRefs(join(commonDir, "packed-refs"), refName);
      } catch {
        return null;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/** Locate the @openscout/scout package root from either src/cli/ or dist/. */
export function resolveCliPackageRoot(fromUrl: string = import.meta.url): string | null {
  let current = dirname(fileURLToPath(fromUrl));
  for (let depth = 0; depth < 5; depth += 1) {
    const pkg = readJsonFile(join(current, "package.json"));
    if (pkg && typeof pkg.version === "string") {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function resolveCliVersionString(options: {
  packageDirectory?: string | null;
  fallbackVersion?: string;
} = {}): string {
  const packageDirectory = options.packageDirectory === undefined
    ? resolveCliPackageRoot()
    : options.packageDirectory;
  const pkg = packageDirectory ? readJsonFile(join(packageDirectory, "package.json")) : null;
  const pkgVersion = typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : null;
  if (pkgVersion) return pkgVersion;
  const manifest = packageDirectory ? readJsonFile(join(packageDirectory, "dist", "build-manifest.json")) : null;
  const manifestVersion = typeof manifest?.version === "string" && manifest.version.trim() ? manifest.version.trim() : null;
  return manifestVersion ?? options.fallbackVersion ?? SCOUT_APP_VERSION;
}

export function resolveCliVersionInfo(options: {
  packageDirectory?: string | null;
  executable?: string;
  fallbackVersion?: string;
} = {}): ScoutVersionInfo {
  const packageDirectory = options.packageDirectory === undefined
    ? resolveCliPackageRoot()
    : options.packageDirectory;
  const pkg = packageDirectory ? readJsonFile(join(packageDirectory, "package.json")) : null;
  const manifest = packageDirectory ? readJsonFile(join(packageDirectory, "dist", "build-manifest.json")) : null;
  const pkgVersion = typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : null;
  const manifestVersion = typeof manifest?.version === "string" && manifest.version.trim() ? manifest.version.trim() : null;
  const version = pkgVersion ?? manifestVersion ?? options.fallbackVersion ?? SCOUT_APP_VERSION;

  const isCheckout = Boolean(
    packageDirectory && (
      existsSync(join(packageDirectory, "src", "main.ts"))
      || existsSync(resolve(packageDirectory, "../../.git"))
    ),
  );
  const source: "checkout" | "package" = isCheckout ? "checkout" : "package";
  const manifestCommit = typeof manifest?.commit === "string" && manifest.commit.trim() ? manifest.commit.trim() : null;
  const manifestBuiltAt = typeof manifest?.builtAt === "string" && manifest.builtAt.trim() ? manifest.builtAt.trim() : null;
  const commit = isCheckout && packageDirectory
    ? (readGitHeadCommit(packageDirectory) ?? manifestCommit)
    : manifestCommit;
  const build: ScoutBuildIdentity | undefined = manifest
    ? {
        version: manifestVersion,
        commit: manifestCommit,
        builtAt: manifestBuiltAt,
        stale: isCheckout && (
          (manifestVersion !== null && manifestVersion !== version)
          || (manifestCommit !== null && commit !== null && manifestCommit !== commit)
        ),
      }
    : undefined;

  return {
    ok: true,
    schema: "scout.version/v1",
    version,
    commit,
    source,
    executable: options.executable ?? process.argv[1] ?? process.execPath,
    ...(build ? { build } : {}),
  };
}
