import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  isMeshBridgeToken,
  readMeshBridgeConfigSnapshot,
  validateMeshBridgeConfig,
} from "@openscout/runtime/mesh-bridge-config";
import {
  resolveOpenScoutStateDirectory,
  resolveOpenScoutSupportPaths,
} from "@openscout/runtime/support-paths";
import { execSystemFile } from "@openscout/runtime/system-probes";

function readMode0600TokenFileSync(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  const noFollow = fsConstants.O_NOFOLLOW;
  if (typeof noFollow !== "number" || noFollow === 0) return null;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow | fsConstants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 8_194 || (info.mode & 0o077) !== 0) return null;
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) return null;
    const token = readFileSync(fd, "utf8").trim();
    return isMeshBridgeToken(token) ? token : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

async function readKeychainSecretAsync(service: string): Promise<string | null> {
  try {
    const result = await execSystemFile(
      "security",
      ["find-generic-password", "-s", service, "-w"],
      { timeoutMs: 4_000, probeId: "pairing.relay-keychain" },
    );
    const value = result.stdout.trim();
    return isMeshBridgeToken(value) ? value : null;
  } catch {
    return null;
  }
}

export async function resolveManagedRelayCredential(
  supportDirectory: string,
  home: string,
  readKeychain: (service: string) => Promise<string | null> = readKeychainSecretAsync,
): Promise<string | null> {
  // 1. Standard runtime mcp-bridge.json config (inline token, macOS Keychain, or mode-0600 token file).
  const bridgeConfigPath = join(supportDirectory, "mcp-bridge.json");
  if (existsSync(bridgeConfigPath)) {
    try {
      const snapshot = readMeshBridgeConfigSnapshot(bridgeConfigPath);
      const validated = validateMeshBridgeConfig(snapshot.value, supportDirectory);
      if (validated.token) return validated.token;
      if (process.platform === "darwin" && validated.tokenKeychainService) {
        const secret = await readKeychain(validated.tokenKeychainService);
        if (secret) return secret;
      }
      const fromFile = readMode0600TokenFileSync(validated.tokenFile);
      if (fromFile) return fromFile;
    } catch {
      // Ignore invalid or unreadable bridge config and try direct token files below.
    }
  }

  // 2. Direct mode-0600 token file in support directory or ~/.openscout/mesh/.
  for (const candidate of [
    join(supportDirectory, "mcp-bridge.token"),
    join(home, ".openscout", "mesh", "bridge.token"),
    join(home, ".openscout", "mesh", "mcp-bridge.token"),
  ]) {
    const token = readMode0600TokenFileSync(candidate);
    if (token) return token;
  }
  return null;
}

export async function loadManagedRelayCredential(
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const dir = resolveOpenScoutStateDirectory(env) || resolveOpenScoutSupportPaths().supportDirectory;
  return resolveManagedRelayCredential(dir, env.HOME?.trim() || homedir());
}
