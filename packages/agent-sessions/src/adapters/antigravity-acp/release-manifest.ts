import { createHash } from "node:crypto";

export const ANTIGRAVITY_CLI_MANIFEST_BASE =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

const SEMVER_RE = /^\d+\.\d+\.\d+$/u;
const SHA512_HEX_RE = /^[a-fA-F0-9]{128}$/u;

export interface AntigravityCliReleaseAsset {
  readonly version: string;
  readonly url: string;
  readonly sha512: string;
  readonly releaseId: string;
  readonly executable: { readonly name: string };
  readonly format: "tar.gz" | "executable";
}

export function antigravityCliTarget(
  platform: NodeJS.Platform,
  arch: string,
  musl = false,
): string | null {
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    return null;
  }
  const os = platform === "win32" ? "windows" : platform;
  const cpu = arch === "x64" ? "amd64" : arch;
  return `${os}_${cpu}${platform === "linux" && musl ? "_musl" : ""}`;
}

export function releaseIdForAsset(version: string, sha512: string): string {
  return createHash("sha256")
    .update(`${version}:${sha512.toLowerCase()}`)
    .digest("hex");
}

/**
 * Validates Google's official Antigravity CLI updater manifest payload,
 * enforcing exact semver, 128-hex SHA-512 digest, and official GCS bucket path
 * structure before any archive is downloaded.
 */
export function parseAntigravityCliRelease(
  value: unknown,
  platform: NodeJS.Platform,
  arch: string,
  musl = false,
): AntigravityCliReleaseAsset | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (antigravityCliTarget(platform, arch, musl) === null) return null;

  const record = value as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version.trim() : "";
  const url = typeof record.url === "string" ? record.url.trim() : "";
  const sha512Raw = typeof record.sha512 === "string" ? record.sha512.trim() : "";

  if (!SEMVER_RE.test(version) || !SHA512_HEX_RE.test(sha512Raw) || !url) {
    return null;
  }

  const os = platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "linux";
  const cpu = arch === "x64" ? "x64" : "arm64";
  const suffix = platform === "linux" && musl ? "_musl" : "";
  const extension = platform === "win32" ? "exe" : "tar.gz";
  const folder = `${platform === "win32" ? "windows" : platform}-${arch === "arm64" ? "arm" : "x64"}${suffix ? "-musl" : ""}`;
  const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-`;
  const rest = url.startsWith(prefix) ? url.slice(prefix.length) : "";
  if (
    !/^\d+\//u.test(rest)
    || rest.replace(/^\d+\//u, "") !== `${folder}/cli_${os}_${cpu}${suffix}.${extension}`
  ) {
    return null;
  }

  const sha512 = sha512Raw.toLowerCase();
  return {
    version,
    url,
    sha512,
    releaseId: releaseIdForAsset(version, sha512),
    executable: { name: platform === "win32" ? "agy.exe" : "antigravity" },
    format: platform === "win32" ? "executable" : "tar.gz",
  };
}
