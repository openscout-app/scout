import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ScoutMeshBridgeConfigFile {
  relayUrl: string;
  token?: string;
  tokenKeychainService?: string;
  /** Mode-0600 token file. Used off darwin, where the macOS keychain is unavailable. */
  tokenFile?: string;
  sender?: string;
  node?: string;
  tools?: string[] | "core";
  dir?: string;
}

export const MESH_BRIDGE_TOKEN_FILENAME = "mcp-bridge.token";

export function meshBridgeTokenFilePath(supportDirectory: string): string {
  return join(supportDirectory, MESH_BRIDGE_TOKEN_FILENAME);
}

type KeychainSpawn = (command: string[]) => {
  exitCode: number | null;
  stdout: { toString(): string };
};

/**
 * Read a mesh-bridge token only from a regular mode-0600 file owned by this
 * user. Open with O_NOFOLLOW and read that descriptor so a symlink cannot be
 * swapped in between the check and the read.
 */
export function readMode0600TokenFile(path: string): string | null {
  const noFollow = constants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | noFollow);
    const stats = fstatSync(fd);
    if (!stats.isFile() || (stats.mode & 0o777) !== 0o600) return null;
    if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return null;
    const value = readFileSync(fd, "utf8").trim();
    return value || null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // closeSync throws if the descriptor was already released.
      }
    }
  }
}

export function readKeychainSecret(
  service: string,
  spawn: KeychainSpawn = (command) => Bun.spawnSync(command),
): string | null {
  if (process.platform !== "darwin") return null;
  const result = spawn(["security", "find-generic-password", "-s", service, "-w"]);
  if (result.exitCode !== 0) return null;
  const value = result.stdout.toString().trim();
  return value || null;
}

export function resolveBridgeTokenFromConfig(
  config: ScoutMeshBridgeConfigFile,
  options: { supportDirectory?: string } = {},
): string | null {
  if (config.token?.trim()) return config.token.trim();
  if (process.platform === "darwin") {
    if (config.tokenKeychainService?.trim()) {
      return readKeychainSecret(config.tokenKeychainService.trim());
    }
    return null;
  }
  const tokenPath = config.tokenFile?.trim()
    || (options.supportDirectory ? meshBridgeTokenFilePath(options.supportDirectory) : "");
  if (!tokenPath) return null;
  return readMode0600TokenFile(tokenPath);
}
