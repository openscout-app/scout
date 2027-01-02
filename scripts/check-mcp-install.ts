#!/usr/bin/env bun
/**
 * Offline validation gate for Scout's MCP installation routes.
 *
 * Cross-checks:
 *   1. Package identity (`@openscout/scout`, `mcpName`, `bin.scout`, packed dirs)
 *   2. Release lockstep across manifests, product version, docs.json, bun.lock, and server.json
 *   3. `packages/cli/server.json` stdio package + candidate Streamable HTTP remote (`https://mcp.openscout.app`)
 *      using the real `parseMcpCommandOptions` launcher parser and strict ordered argv checks
 *   4. Generated plugin configs in `plugins/` (read-only), passing post-`mcp` argv and explicit env
 *      through `parseMcpCommandOptions` while keeping Hosted Chat (`https://chat.openscout.app/mcp`) separate
 *   5. Shipped `@openscout/scout@0.8.4` compatibility reported separately from current checkout results
 *
 * Usage:
 *   bun scripts/check-mcp-install.ts [--root <dir>] [--server-json <path>] [--shipped-cli <path>] [--strict-shipped] [--json]
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { CANONICAL_MCP_AUDIENCE } from "../packages/protocol/src/workload-grant.ts";
import { parseMcpCommandOptions } from "../packages/cli/src/cli/commands/mcp.ts";
import { describeLocalMcpProfile } from "../packages/cli/src/mcp/local-tool-profile.ts";
import {
  SCOUT_ARTIFACTS_APP_URI,
  SCOUT_BOARD_APP_URI,
  SCOUT_DECISION_APP_URI,
  SCOUT_FLIGHT_TAIL_APP_URI,
  SCOUT_RADAR_APP_URI,
  SCOUT_ROOMS_APP_URI,
  SCOUT_SHOW_PREVIEW_APP_URI,
  SCOUT_VIEW_APP_URI,
  SCOUT_VIEWPORT_APP_URI,
  SCOUT_HANDOFF_APP_URI,
  SCOUT_VERIFICATION_APP_URI,
  SCOUT_WORK_APP_URI,
} from "../packages/cli/src/mcp/mcp-apps.ts";

export const CANONICAL_REMOTE_MCP_URL = CANONICAL_MCP_AUDIENCE;
export const HOSTED_CHAT_MCP_URL = "https://chat.openscout.app/mcp";
export const CANONICAL_REMOTE_TRANSPORT = "streamable-http";
export const CANONICAL_STDIO_PACKAGE = "@openscout/scout";
export const CANONICAL_STDIO_MCP_NAME = "io.github.openscout-app/scout";
export const CANONICAL_STDIO_RUNTIME_HINT = "bunx";
export const CANONICAL_REGISTRY_BASE_URL = "https://registry.npmjs.org";
export const CANONICAL_BIN_NAME = "scout";
export const CANONICAL_BIN_PATH = "./bin/scout";

export const RELEASE_MANIFEST_DIRS = [
  ".",
  "packages/agent-sessions",
  "packages/cli",
  "packages/protocol",
  "packages/runtime",
  "packages/session-trace",
  "packages/pairing",
] as const;

export const PRODUCT_VERSION_SOURCE = "packages/cli/src/lib/shared/product.ts";
export const DOCS_VERSION_SOURCE = "docs.json";
export const REGISTRY_SERVER_SOURCE = "packages/cli/server.json";
export const LOCKFILE_SOURCE = "bun.lock";

const HARDCODED_VERSION_PATTERN = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;

const CHECKOUT_UI_APP_URIS = [
  SCOUT_FLIGHT_TAIL_APP_URI,
  SCOUT_ARTIFACTS_APP_URI,
  SCOUT_SHOW_PREVIEW_APP_URI,
  SCOUT_RADAR_APP_URI,
  SCOUT_ROOMS_APP_URI,
  SCOUT_VIEWPORT_APP_URI,
  SCOUT_DECISION_APP_URI,
  SCOUT_BOARD_APP_URI,
  SCOUT_WORK_APP_URI,
  SCOUT_HANDOFF_APP_URI,
  SCOUT_VERIFICATION_APP_URI,
  SCOUT_VIEW_APP_URI,
] as const;

/**
 * Published `@openscout/scout@0.8.4` baseline from tag `v0.8.4` and the December
 * registry snapshot. Used to separate current-checkout capabilities from what the
 * released package actually accepts offline without hitting any network registry.
 */
export const SHIPPED_RELEASE_BASELINE = {
  version: "0.8.4",
  registrySnapshotTransports: ["stdio"] as readonly string[],
  defaultToolCount: 71,
  uiResourceCount: 7,
  standaloneOnlyProfiles: ["full", "computer"] as readonly string[],
  supportedGroups: [
    "routing",
    "aliases",
    "sessions",
    "mailbox",
    "chat",
    "terminals",
    "git",
    "memory",
    "work",
    "integrations",
    "operator",
    "board",
    "apps",
  ] as readonly string[],
} as const;

export interface ShippedBaseline {
  readonly version: string;
  readonly registrySnapshotTransports: readonly string[];
  readonly defaultToolCount: number;
  readonly uiResourceCount: number;
  readonly standaloneOnlyProfiles: readonly string[];
  readonly supportedGroups: readonly string[];
}

export interface RegistryArgumentDescriptor {
  type?: unknown;
  name?: unknown;
  value?: unknown;
}

export interface RegistryEnvironmentDescriptor {
  name?: unknown;
  value?: unknown;
  default?: unknown;
}

export interface RegistryPackageDescriptor {
  registryType?: unknown;
  registryBaseUrl?: unknown;
  identifier?: unknown;
  version?: unknown;
  runtimeHint?: unknown;
  packageArguments?: unknown;
  environmentVariables?: unknown;
  transport?: { type?: unknown } | unknown;
}

export interface RegistryRemoteDescriptor {
  type?: unknown;
  url?: unknown;
  [key: string]: unknown;
}

export interface RegistryServerDescriptor {
  $schema?: unknown;
  name?: unknown;
  title?: unknown;
  description?: unknown;
  version?: unknown;
  packages?: unknown;
  remotes?: unknown;
  [key: string]: unknown;
}

export interface CliPackageManifest {
  name?: unknown;
  version?: unknown;
  mcpName?: unknown;
  bin?: unknown;
  files?: unknown;
}

export interface RegistryValidationResult {
  ok: boolean;
  name: string | null;
  version: string | null;
  stdioLauncher: string | null;
  stdioArgv: string[];
  postMcpArgs: string[];
  resolvedProfile: string | null;
  remoteUrl: string | null;
  remoteTransport: string | null;
  remoteAuth: "oauth" | null;
  remotePublicationStatus: "candidate_unpublished" | null;
  errors: string[];
}

export interface ReleaseLockstepResult {
  ok: boolean;
  expectedVersion: string | null;
  checked: Record<string, string>;
  errors: string[];
}

export interface PackageIdentityResult {
  ok: boolean;
  name: string | null;
  mcpName: string | null;
  version: string | null;
  bin: string | null;
  errors: string[];
}

export interface PluginConfigEntryReport {
  target: string;
  file: string;
  hostedChatUrl: string | null;
  localCommand: string | null;
  localArgv: string[];
  postMcpArgs: string[];
  envProfile: string | null;
  effectiveProfile: string | null;
  checkoutResolvedProfile: string | null;
  checkoutToolCount: number | null;
  errors: string[];
}

export interface PluginValidationResult {
  ok: boolean;
  hostedChatUrl: string | null;
  entries: PluginConfigEntryReport[];
  errors: string[];
}

export interface ProfileCompatibilityEntry {
  source: string;
  profile: string;
  checkoutAccepted: boolean;
  checkoutResolvedProfile: string | null;
  checkoutToolCount: number | null;
  shippedCompatible: boolean;
  unsupportedOnShipped: string[];
  detail: string;
}

export interface ShippedCompatibilityReport {
  mode: "baseline" | "cli-probe";
  version: string | null;
  defaultToolCount: number | null;
  uiResourceCount: number | null;
  registrySnapshotTransports: readonly string[];
  remoteCandidatePublished: boolean;
  releaseDrift: string[];
  profileCompatibility: ProfileCompatibilityEntry[];
  incompatibilities: ProfileCompatibilityEntry[];
}

export interface McpInstallCheckReport {
  ok: boolean;
  strictShipped: boolean;
  checkout: {
    ok: boolean;
    version: string | null;
    defaultToolCount: number;
    uiResourceCount: number;
    releaseLockstep: ReleaseLockstepResult;
    packageIdentity: PackageIdentityResult;
    registry: RegistryValidationResult;
    plugins: PluginValidationResult;
    errors: string[];
  };
  shipped: ShippedCompatibilityReport;
}

export interface CheckMcpInstallOptions {
  repoRoot?: string;
  serverJsonPath?: string;
  shippedCliPath?: string;
  strictShipped?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function lockfileWorkspaceVersion(lockfileText: string, relativePath: string): string | null {
  const marker = `    "${relativePath}": {`;
  const start = lockfileText.indexOf(marker);
  if (start < 0) return null;
  const nextWorkspace = lockfileText.indexOf('\n    "', start + marker.length);
  const end = nextWorkspace >= 0 ? nextWorkspace : lockfileText.length;
  const block = lockfileText.slice(start, end);
  const match = /"version"\s*:\s*"([^"]+)"/.exec(block);
  return match?.[1] ?? null;
}

export function reconstructPackageArgv(packageArguments: unknown): {
  argv: string[];
  errors: string[];
} {
  const errors: string[] = [];
  const argv: string[] = [];

  if (!Array.isArray(packageArguments) || packageArguments.length === 0) {
    return {
      argv,
      errors: ["server.json stdio package must declare a non-empty ordered packageArguments array starting with positional \"mcp\"."],
    };
  }

  for (const [index, rawArg] of packageArguments.entries()) {
    if (!isRecord(rawArg)) {
      errors.push(`packageArguments[${index}] must be an object.`);
      continue;
    }
    const arg = rawArg as RegistryArgumentDescriptor;
    if (arg.type === "positional") {
      if (typeof arg.value !== "string" || arg.value.trim().length === 0) {
        errors.push(`packageArguments[${index}] positional argument requires a non-empty string value.`);
        continue;
      }
      argv.push(arg.value);
      continue;
    }
    if (arg.type === "named") {
      if (typeof arg.name !== "string" || !arg.name.startsWith("-")) {
        errors.push(`packageArguments[${index}] named argument requires a flag name starting with "-".`);
        continue;
      }
      argv.push(arg.name);
      if (arg.value !== undefined) {
        if (typeof arg.value !== "string") {
          errors.push(`packageArguments[${index}] named argument "${arg.name}" value must be a string when present.`);
          continue;
        }
        argv.push(arg.value);
      }
      continue;
    }
    errors.push(`packageArguments[${index}] has unsupported argument type ${JSON.stringify(arg.type)}.`);
  }

  if (errors.length === 0 && argv[0] !== "mcp") {
    errors.push(
      `server.json packageArguments must place positional "mcp" first before any flags; got [${argv.map((part) => JSON.stringify(part)).join(", ")}].`,
    );
  }

  return { argv, errors };
}

function extractExplicitPackageEnv(environmentVariables: unknown): {
  env: Record<string, string>;
  errors: string[];
} {
  const env: Record<string, string> = {};
  const errors: string[] = [];
  if (environmentVariables === undefined) return { env, errors };
  if (!Array.isArray(environmentVariables)) {
    return { env, errors: ["server.json package environmentVariables must be an array when present."] };
  }
  for (const [index, rawEntry] of environmentVariables.entries()) {
    if (!isRecord(rawEntry)) {
      errors.push(`package.environmentVariables[${index}] must be an object.`);
      continue;
    }
    const entry = rawEntry as RegistryEnvironmentDescriptor;
    if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
      errors.push(`package.environmentVariables[${index}] requires a non-empty string name.`);
      continue;
    }
    const staticValue = typeof entry.value === "string"
      ? entry.value
      : typeof entry.default === "string"
        ? entry.default
        : undefined;
    if (staticValue !== undefined) {
      env[entry.name] = staticValue;
    }
  }
  return { env, errors };
}

/**
 * Returns the raw profile selection a launcher makes, mirroring
 * `selectedLocalMcpProfile`: an explicit `--profile` flag wins over
 * `OPENSCOUT_MCP_PROFILE`. Returns null when neither is set (the default profile).
 */
export function selectedProfileValue(postMcpArgs: readonly string[], env: Record<string, string>): string | null {
  let flagValue: string | null = null;
  for (let index = 0; index < postMcpArgs.length; index += 1) {
    const arg = postMcpArgs[index]!;
    if (arg === "--profile" && index + 1 < postMcpArgs.length) {
      flagValue = postMcpArgs[index + 1]!;
      index += 1;
    } else if (arg.startsWith("--profile=")) {
      flagValue = arg.slice("--profile=".length);
    }
  }
  return flagValue ?? env.OPENSCOUT_MCP_PROFILE ?? null;
}

const FORBIDDEN_REMOTE_FIELDS = [
  "identifier",
  "registryType",
  "registryBaseUrl",
  "runtimeHint",
  "packageArguments",
  "command",
  "args",
] as const;

export function validateRegistryServerDescriptor(
  serverInput: unknown,
  pkgInput: unknown,
  options: { defaultCurrentDirectory?: string; shippedBaseline?: ShippedBaseline } = {},
): RegistryValidationResult {
  const errors: string[] = [];
  const defaultCurrentDirectory = options.defaultCurrentDirectory ?? "/tmp";
  const shippedBaseline = options.shippedBaseline ?? SHIPPED_RELEASE_BASELINE;

  if (!isRecord(serverInput)) {
    return {
      ok: false,
      name: null,
      version: null,
      stdioLauncher: null,
      stdioArgv: [],
      postMcpArgs: [],
      resolvedProfile: null,
      remoteUrl: null,
      remoteTransport: null,
      remoteAuth: null,
      remotePublicationStatus: null,
      errors: ["server.json root must be a JSON object."],
    };
  }
  if (!isRecord(pkgInput)) {
    return {
      ok: false,
      name: null,
      version: null,
      stdioLauncher: null,
      stdioArgv: [],
      postMcpArgs: [],
      resolvedProfile: null,
      remoteUrl: null,
      remoteTransport: null,
      remoteAuth: null,
      remotePublicationStatus: null,
      errors: ["packages/cli/package.json root must be a JSON object."],
    };
  }

  const server = serverInput as RegistryServerDescriptor;
  const pkg = pkgInput as CliPackageManifest;
  const expectedName = typeof pkg.mcpName === "string" ? pkg.mcpName : CANONICAL_STDIO_MCP_NAME;
  const expectedPkgName = typeof pkg.name === "string" ? pkg.name : CANONICAL_STDIO_PACKAGE;
  const expectedVersion = typeof pkg.version === "string" ? pkg.version : null;

  if (
    typeof server.$schema !== "string"
    || !server.$schema.startsWith("https://static.modelcontextprotocol.io/schemas/")
    || !server.$schema.endsWith("/server.schema.json")
  ) {
    errors.push(`server.json $schema must reference the official HTTPS server.schema.json, got ${JSON.stringify(server.$schema)}.`);
  }

  const serverName = typeof server.name === "string" ? server.name : null;
  if (serverName !== expectedName) {
    errors.push(`server.json name ${JSON.stringify(serverName)} does not match packages/cli/package.json mcpName ${JSON.stringify(expectedName)}.`);
  }

  const serverVersion = typeof server.version === "string" ? server.version : null;
  if (!serverVersion || (expectedVersion && serverVersion !== expectedVersion)) {
    errors.push(`server.json version ${JSON.stringify(serverVersion)} does not match packages/cli/package.json version ${JSON.stringify(expectedVersion)}.`);
  }

  let stdioLauncher: string | null = null;
  let stdioArgv: string[] = [];
  let postMcpArgs: string[] = [];
  let resolvedProfile: string | null = null;

  if (!Array.isArray(server.packages) || server.packages.length === 0) {
    errors.push("server.json must declare packages[] with the @openscout/scout npm stdio launcher.");
  } else {
    const matchingPackages = server.packages.filter(
      (entry): entry is RegistryPackageDescriptor => isRecord(entry) && entry.identifier === expectedPkgName,
    );
    if (matchingPackages.length === 0) {
      const identifiers = server.packages
        .map((entry) => (isRecord(entry) ? entry.identifier : undefined))
        .filter((value) => value !== undefined);
      errors.push(
        `server.json packages[] must include identifier ${JSON.stringify(expectedPkgName)}, found ${JSON.stringify(identifiers)}.`,
      );
    } else {
      if (matchingPackages.length > 1) {
        errors.push(`server.json packages[] has duplicate ${expectedPkgName} entries (${matchingPackages.length}).`);
      }
      for (const [index, entry] of server.packages.entries()) {
        const identifier = isRecord(entry) ? entry.identifier : undefined;
        if (identifier !== expectedPkgName) {
          errors.push(
            `server.json packages[${index}] identifier ${JSON.stringify(identifier)} is not the exact package ${JSON.stringify(expectedPkgName)}; the registry entry must publish only the Scout CLI launcher.`,
          );
        }
      }
      const stdioPkg = matchingPackages[0]!;
      if (stdioPkg.registryType !== "npm") {
        errors.push(`server.json stdio package registryType must be "npm", got ${JSON.stringify(stdioPkg.registryType)}.`);
      }
      if (stdioPkg.registryBaseUrl !== CANONICAL_REGISTRY_BASE_URL) {
        errors.push(
          `server.json stdio package registryBaseUrl must be ${JSON.stringify(CANONICAL_REGISTRY_BASE_URL)}, got ${JSON.stringify(stdioPkg.registryBaseUrl)}.`,
        );
      }
      if (expectedVersion && stdioPkg.version !== expectedVersion) {
        errors.push(
          `server.json stdio package version ${JSON.stringify(stdioPkg.version)} does not match ${JSON.stringify(expectedVersion)}.`,
        );
      }
      if (stdioPkg.runtimeHint !== CANONICAL_STDIO_RUNTIME_HINT) {
        errors.push(
          `server.json stdio package runtimeHint must be ${JSON.stringify(CANONICAL_STDIO_RUNTIME_HINT)}, got ${JSON.stringify(stdioPkg.runtimeHint)}.`,
        );
      }
      const transportType = isRecord(stdioPkg.transport) ? stdioPkg.transport.type : undefined;
      if (transportType !== "stdio") {
        errors.push(`server.json stdio package transport.type must be "stdio", got ${JSON.stringify(transportType)}.`);
      }

      const parsedArgs = reconstructPackageArgv(stdioPkg.packageArguments);
      errors.push(...parsedArgs.errors);
      stdioArgv = parsedArgs.argv;

      const envExtracted = extractExplicitPackageEnv(stdioPkg.environmentVariables);
      errors.push(...envExtracted.errors);

      if (parsedArgs.errors.length === 0 && envExtracted.errors.length === 0) {
        postMcpArgs = stdioArgv.slice(1);
        try {
          const parsed = parseMcpCommandOptions(postMcpArgs, defaultCurrentDirectory, envExtracted.env);
          resolvedProfile = parsed.profile?.name ?? "default";
        } catch (error) {
          errors.push(`server.json stdio launcher arguments failed real CLI parser: ${(error as Error).message}`);
        }
        // The registry entry pins an exact package version. When that version is the
        // shipped release, the launcher must work on the shipped grammar, not only
        // on the checkout's newer profile parser.
        const selectedProfile = selectedProfileValue(postMcpArgs, envExtracted.env);
        if (selectedProfile !== null && stdioPkg.version === shippedBaseline.version) {
          const shipped = evaluateShippedProfileCompatibility(selectedProfile, shippedBaseline);
          if (!shipped.compatible) {
            errors.push(
              `server.json stdio launcher pins ${expectedPkgName}@${shippedBaseline.version} but selects profile ${JSON.stringify(selectedProfile)}, which that release rejects: ${shipped.detail}`,
            );
          }
        }
        const versionSegment = typeof stdioPkg.version === "string" ? stdioPkg.version : "unknown";
        const hintSegment = typeof stdioPkg.runtimeHint === "string" ? stdioPkg.runtimeHint : "unknown";
        stdioLauncher = `${hintSegment} ${expectedPkgName}@${versionSegment} ${stdioArgv.join(" ")}`;
      }
    }
  }

  let remoteUrl: string | null = null;
  let remoteTransport: string | null = null;
  let remoteAuth: "oauth" | null = null;
  let remotePublicationStatus: "candidate_unpublished" | null = null;

  if (!Array.isArray(server.remotes) || server.remotes.length === 0) {
    errors.push(
      `server.json must declare remotes[] with Streamable HTTP remote ${CANONICAL_REMOTE_MCP_URL} (candidate).`,
    );
  } else {
    if (server.remotes.length !== 1) {
      errors.push(`server.json remotes[] must contain exactly 1 canonical remote entry, got ${server.remotes.length}.`);
    }
    const seenUrls = new Set<string>();
    for (const [index, rawRemote] of server.remotes.entries()) {
      if (!isRecord(rawRemote)) {
        errors.push(`server.json remotes[${index}] must be an object.`);
        continue;
      }
      const remote = rawRemote as RegistryRemoteDescriptor;
      for (const forbidden of FORBIDDEN_REMOTE_FIELDS) {
        if (forbidden in remote) {
          errors.push(`server.json remotes[${index}] must not declare local package field "${forbidden}" (remote uses OAuth, not a local package).`);
        }
      }
      const type = typeof remote.type === "string" ? remote.type : null;
      const url = typeof remote.url === "string" ? remote.url : null;
      if (index === 0) {
        remoteTransport = type;
        remoteUrl = url;
      }
      if (type !== CANONICAL_REMOTE_TRANSPORT) {
        errors.push(
          `server.json remotes[${index}].type must be ${JSON.stringify(CANONICAL_REMOTE_TRANSPORT)}, got ${JSON.stringify(type)}.`,
        );
      }
      if (!url) {
        errors.push(`server.json remotes[${index}].url must be a non-empty HTTPS URL.`);
        continue;
      }
      if (seenUrls.has(url)) {
        errors.push(`server.json remotes[] contains duplicate url ${JSON.stringify(url)}.`);
      }
      seenUrls.add(url);

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        errors.push(`server.json remotes[${index}].url is not a valid URL: ${JSON.stringify(url)}.`);
        continue;
      }
      if (parsedUrl.protocol !== "https:") {
        errors.push(`server.json remotes[${index}].url must use https:, got ${JSON.stringify(url)}.`);
      }
      if (parsedUrl.hostname === "chat.openscout.app" || url === HOSTED_CHAT_MCP_URL) {
        errors.push(
          `server.json remotes[${index}].url must not substitute Hosted Chat (${HOSTED_CHAT_MCP_URL}) as the general MCP gateway; use ${CANONICAL_REMOTE_MCP_URL}.`,
        );
      } else if (url !== CANONICAL_REMOTE_MCP_URL) {
        errors.push(
          `server.json remotes[${index}].url must be canonical ${CANONICAL_REMOTE_MCP_URL}, got ${JSON.stringify(url)}.`,
        );
      }
    }

    if (remoteTransport === CANONICAL_REMOTE_TRANSPORT && remoteUrl === CANONICAL_REMOTE_MCP_URL) {
      remoteAuth = "oauth";
      remotePublicationStatus = "candidate_unpublished";
    }
  }

  return {
    ok: errors.length === 0,
    name: serverName,
    version: serverVersion,
    stdioLauncher,
    stdioArgv,
    postMcpArgs,
    resolvedProfile,
    remoteUrl,
    remoteTransport,
    remoteAuth,
    remotePublicationStatus,
    errors,
  };
}

export function checkPackageIdentity(repoRoot: string): PackageIdentityResult {
  const errors: string[] = [];
  const cliDir = join(repoRoot, "packages/cli");
  const pkgPath = join(cliDir, "package.json");
  if (!existsSync(pkgPath)) {
    return { ok: false, name: null, mcpName: null, version: null, bin: null, errors: ["Missing packages/cli/package.json."] };
  }

  const pkg = readJsonFile(pkgPath) as CliPackageManifest;
  const name = typeof pkg.name === "string" ? pkg.name : null;
  const mcpName = typeof pkg.mcpName === "string" ? pkg.mcpName : null;
  const version = typeof pkg.version === "string" ? pkg.version : null;
  const binRecord = isRecord(pkg.bin) ? pkg.bin : null;
  const bin = binRecord && typeof binRecord[CANONICAL_BIN_NAME] === "string"
    ? (binRecord[CANONICAL_BIN_NAME] as string)
    : null;

  if (name !== CANONICAL_STDIO_PACKAGE) {
    errors.push(`packages/cli/package.json name must be ${JSON.stringify(CANONICAL_STDIO_PACKAGE)}, got ${JSON.stringify(name)}.`);
  }
  if (mcpName !== CANONICAL_STDIO_MCP_NAME) {
    errors.push(`packages/cli/package.json mcpName must be ${JSON.stringify(CANONICAL_STDIO_MCP_NAME)}, got ${JSON.stringify(mcpName)}.`);
  }
  if (!version) {
    errors.push("packages/cli/package.json version must be a non-empty string.");
  }
  if (bin !== CANONICAL_BIN_PATH) {
    errors.push(`packages/cli/package.json bin.scout must be ${JSON.stringify(CANONICAL_BIN_PATH)}, got ${JSON.stringify(bin)}.`);
  } else {
    const resolvedBin = resolve(cliDir, bin);
    if (!existsSync(resolvedBin)) {
      errors.push(`packages/cli/package.json bin.scout target is missing on disk: ${bin}.`);
    }
    const launcherMjs = resolve(cliDir, "bin/scout.mjs");
    if (!existsSync(launcherMjs)) {
      errors.push("packages/cli/bin/scout.mjs entrypoint is missing on disk.");
    }
  }
  const files = Array.isArray(pkg.files) ? pkg.files : [];
  for (const requiredDir of ["bin", "dist"]) {
    if (!files.includes(requiredDir)) {
      errors.push(`packages/cli/package.json files[] must include ${JSON.stringify(requiredDir)}.`);
    }
  }

  return {
    ok: errors.length === 0,
    name,
    mcpName,
    version,
    bin,
    errors,
  };
}

export function checkReleaseVersionLockstep(
  repoRoot: string,
  options: { serverJsonPath?: string } = {},
): ReleaseLockstepResult {
  const errors: string[] = [];
  const checked: Record<string, string> = {};
  const cliPkgPath = join(repoRoot, "packages/cli/package.json");
  if (!existsSync(cliPkgPath)) {
    return { ok: false, expectedVersion: null, checked, errors: ["Missing packages/cli/package.json."] };
  }

  const cliPkg = readJsonFile(cliPkgPath) as CliPackageManifest;
  const expectedVersion = typeof cliPkg.version === "string" ? cliPkg.version : null;
  if (!expectedVersion) {
    return { ok: false, expectedVersion: null, checked, errors: ["packages/cli/package.json has no version string."] };
  }

  for (const relDir of RELEASE_MANIFEST_DIRS) {
    const relPath = relDir === "." ? "package.json" : `${relDir}/package.json`;
    const fullPath = join(repoRoot, relPath);
    if (!existsSync(fullPath)) {
      errors.push(`Missing release manifest: ${relPath}.`);
      continue;
    }
    const manifest = readJsonFile(fullPath) as { version?: unknown };
    const version = typeof manifest.version === "string" ? manifest.version : "<missing>";
    checked[relPath] = version;
    if (version !== expectedVersion) {
      errors.push(`Release version drift in ${relPath}: got ${version}, expected ${expectedVersion}.`);
    }
  }

  const productPath = join(repoRoot, PRODUCT_VERSION_SOURCE);
  if (!existsSync(productPath)) {
    errors.push(`Missing product version source: ${PRODUCT_VERSION_SOURCE}.`);
  } else {
    const productText = readFileSync(productPath, "utf8");
    const hardcoded = HARDCODED_VERSION_PATTERN.exec(productText);
    if (hardcoded) {
      checked[PRODUCT_VERSION_SOURCE] = `hardcoded(${hardcoded[1]})`;
      errors.push(`${PRODUCT_VERSION_SOURCE} must derive SCOUT_APP_VERSION from package.json without hardcoded ${hardcoded[1]}.`);
    } else {
      checked[PRODUCT_VERSION_SOURCE] = expectedVersion;
    }
  }

  const docsPath = join(repoRoot, DOCS_VERSION_SOURCE);
  if (!existsSync(docsPath)) {
    errors.push(`Missing docs version source: ${DOCS_VERSION_SOURCE}.`);
  } else {
    const docs = readJsonFile(docsPath) as { version?: unknown };
    const version = typeof docs.version === "string" ? docs.version : "<missing>";
    checked[DOCS_VERSION_SOURCE] = version;
    if (version !== expectedVersion) {
      errors.push(`Release version drift in ${DOCS_VERSION_SOURCE}: got ${version}, expected ${expectedVersion}.`);
    }
  }

  const serverPath = options.serverJsonPath ? resolve(options.serverJsonPath) : join(repoRoot, REGISTRY_SERVER_SOURCE);
  if (!existsSync(serverPath)) {
    errors.push(`Missing registry descriptor: ${serverPath}.`);
  } else {
    const server = readJsonFile(serverPath) as RegistryServerDescriptor;
    const serverVersion = typeof server.version === "string" ? server.version : "<missing>";
    checked[REGISTRY_SERVER_SOURCE] = serverVersion;
    if (serverVersion !== expectedVersion) {
      errors.push(`Release version drift in ${REGISTRY_SERVER_SOURCE}: got ${serverVersion}, expected ${expectedVersion}.`);
    }
    const pkgEntry = Array.isArray(server.packages)
      ? server.packages.find((entry) => isRecord(entry) && entry.identifier === CANONICAL_STDIO_PACKAGE)
      : undefined;
    const pkgVersion = isRecord(pkgEntry) && typeof pkgEntry.version === "string" ? pkgEntry.version : "<missing>";
    checked[`${REGISTRY_SERVER_SOURCE}:${CANONICAL_STDIO_PACKAGE}`] = pkgVersion;
    if (pkgVersion !== expectedVersion) {
      errors.push(
        `Release version drift in ${REGISTRY_SERVER_SOURCE} package ${CANONICAL_STDIO_PACKAGE}: got ${pkgVersion}, expected ${expectedVersion}.`,
      );
    }
  }

  const lockPath = join(repoRoot, LOCKFILE_SOURCE);
  if (!existsSync(lockPath)) {
    errors.push(`Missing lockfile: ${LOCKFILE_SOURCE}.`);
  } else {
    const lockText = readFileSync(lockPath, "utf8");
    for (const relDir of RELEASE_MANIFEST_DIRS.filter((dir) => dir !== ".")) {
      const version = lockfileWorkspaceVersion(lockText, relDir) ?? "<missing>";
      checked[`${LOCKFILE_SOURCE}:${relDir}`] = version;
      if (version !== expectedVersion) {
        errors.push(`Release version drift in ${LOCKFILE_SOURCE} workspace ${relDir}: got ${version}, expected ${expectedVersion}.`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    expectedVersion,
    checked,
    errors,
  };
}

interface ExtractedPluginConfig {
  target: string;
  file: string;
  hostedChatOnly?: boolean;
  hostedChatUrl: string | null;
  localLauncher: {
    command: string | null;
    args: string[];
    env: Record<string, string>;
  } | null;
  parseErrors: string[];
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function extractStandardMcpServersConfig(
  target: string,
  file: string,
  raw: unknown,
  options: { hostedChatOnly?: boolean } = {},
): ExtractedPluginConfig {
  const parseErrors: string[] = [];
  if (!isRecord(raw) || !isRecord(raw.mcpServers)) {
    return {
      target,
      file,
      hostedChatOnly: options.hostedChatOnly,
      hostedChatUrl: null,
      localLauncher: null,
      parseErrors: [`${file}: expected top-level mcpServers object.`],
    };
  }

  const servers = raw.mcpServers;
  const hosted = isRecord(servers["scout-chat-hosted"]) ? servers["scout-chat-hosted"] : null;
  const hostedChatUrl = hosted && typeof hosted.url === "string" ? hosted.url : null;
  if (!hostedChatUrl) {
    parseErrors.push(`${file}: missing mcpServers["scout-chat-hosted"].url.`);
  }

  if (options.hostedChatOnly) {
    if ("scout-local" in servers) {
      parseErrors.push(`${file}: Antigravity companion plugin must not register a duplicate scout-local MCP server.`);
    }
    return {
      target,
      file,
      hostedChatOnly: true,
      hostedChatUrl,
      localLauncher: null,
      parseErrors,
    };
  }

  const local = isRecord(servers["scout-local"]) ? servers["scout-local"] : null;
  if (!local) {
    parseErrors.push(`${file}: missing mcpServers["scout-local"] entry.`);
    return { target, file, hostedChatUrl, localLauncher: null, parseErrors };
  }

  const command = typeof local.command === "string" ? local.command : null;
  const args = Array.isArray(local.args) && local.args.every((item) => typeof item === "string")
    ? (local.args as string[])
    : [];
  if (!Array.isArray(local.args) || !local.args.every((item) => typeof item === "string")) {
    parseErrors.push(`${file}: mcpServers["scout-local"].args must be a string array.`);
  }

  return {
    target,
    file,
    hostedChatUrl,
    localLauncher: {
      command,
      args,
      env: asStringRecord(local.env),
    },
    parseErrors,
  };
}

function extractPluginConfig(repoRoot: string, target: string, relFile: string): ExtractedPluginConfig {
  const fullPath = join(repoRoot, relFile);
  if (!existsSync(fullPath)) {
    return {
      target,
      file: relFile,
      hostedChatUrl: null,
      localLauncher: null,
      parseErrors: [`Missing generated plugin config: ${relFile}.`],
    };
  }

  if (relFile === "plugins/antigravity/mcp_config.json") {
    return extractStandardMcpServersConfig(target, relFile, readJsonFile(fullPath), { hostedChatOnly: true });
  }

  if (relFile === "plugins/claude-desktop/manifest.json") {
    const raw = readJsonFile(fullPath);
    const parseErrors: string[] = [];
    if (!isRecord(raw) || !isRecord(raw.server) || !isRecord(raw.server.mcp_config)) {
      return {
        target,
        file: relFile,
        hostedChatUrl: null,
        localLauncher: null,
        parseErrors: [`${relFile}: expected server.mcp_config object.`],
      };
    }
    if (raw.server.type !== "binary") {
      parseErrors.push(`${relFile}: server.type must be "binary", got ${JSON.stringify(raw.server.type)}.`);
    }
    if (raw.server.entry_point !== CANONICAL_BIN_NAME) {
      parseErrors.push(`${relFile}: server.entry_point must be ${JSON.stringify(CANONICAL_BIN_NAME)}, got ${JSON.stringify(raw.server.entry_point)}.`);
    }
    const cfg = raw.server.mcp_config;
    const command = typeof cfg.command === "string" ? cfg.command : null;
    const args = Array.isArray(cfg.args) && cfg.args.every((item) => typeof item === "string")
      ? (cfg.args as string[])
      : [];
    if (!Array.isArray(cfg.args) || !cfg.args.every((item) => typeof item === "string")) {
      parseErrors.push(`${relFile}: server.mcp_config.args must be a string array.`);
    }
    return {
      target,
      file: relFile,
      hostedChatUrl: null,
      localLauncher: { command, args, env: asStringRecord(cfg.env) },
      parseErrors,
    };
  }

  if (relFile === "plugins/codex/config.toml") {
    const raw = Bun.TOML.parse(readFileSync(fullPath, "utf8"));
    const parseErrors: string[] = [];
    if (!isRecord(raw) || !isRecord(raw.mcp_servers)) {
      return {
        target,
        file: relFile,
        hostedChatUrl: null,
        localLauncher: null,
        parseErrors: [`${relFile}: expected [mcp_servers] table.`],
      };
    }
    const servers = raw.mcp_servers;
    const hosted = isRecord(servers["scout-chat-hosted"]) ? servers["scout-chat-hosted"] : null;
    const hostedChatUrl = hosted && typeof hosted.url === "string" ? hosted.url : null;
    if (!hostedChatUrl) parseErrors.push(`${relFile}: missing [mcp_servers.scout-chat-hosted].url.`);

    const local = isRecord(servers["scout-local"]) ? servers["scout-local"] : null;
    if (!local) {
      parseErrors.push(`${relFile}: missing [mcp_servers.scout-local] table.`);
      return { target, file: relFile, hostedChatUrl, localLauncher: null, parseErrors };
    }
    const command = typeof local.command === "string" ? local.command : null;
    const args = Array.isArray(local.args) && local.args.every((item) => typeof item === "string")
      ? (local.args as string[])
      : [];
    if (!Array.isArray(local.args) || !local.args.every((item) => typeof item === "string")) {
      parseErrors.push(`${relFile}: [mcp_servers.scout-local].args must be a string array.`);
    }
    return {
      target,
      file: relFile,
      hostedChatUrl,
      localLauncher: { command, args, env: asStringRecord(local.env) },
      parseErrors,
    };
  }

  if (relFile === "plugins/opencode/opencode.json") {
    const raw = readJsonFile(fullPath);
    const parseErrors: string[] = [];
    if (!isRecord(raw) || !isRecord(raw.mcp)) {
      return {
        target,
        file: relFile,
        hostedChatUrl: null,
        localLauncher: null,
        parseErrors: [`${relFile}: expected top-level mcp object.`],
      };
    }
    const hosted = isRecord(raw.mcp["scout-chat-hosted"]) ? raw.mcp["scout-chat-hosted"] : null;
    const hostedChatUrl = hosted && typeof hosted.url === "string" ? hosted.url : null;
    if (!hostedChatUrl) parseErrors.push(`${relFile}: missing mcp["scout-chat-hosted"].url.`);
    if (hosted && hosted.type !== "remote") {
      parseErrors.push(`${relFile}: mcp["scout-chat-hosted"].type must be "remote", got ${JSON.stringify(hosted.type)}.`);
    }

    const local = isRecord(raw.mcp["scout-local"]) ? raw.mcp["scout-local"] : null;
    if (!local) {
      parseErrors.push(`${relFile}: missing mcp["scout-local"] entry.`);
      return { target, file: relFile, hostedChatUrl, localLauncher: null, parseErrors };
    }
    if (local.type !== "local") {
      parseErrors.push(`${relFile}: mcp["scout-local"].type must be "local", got ${JSON.stringify(local.type)}.`);
    }
    const cmdArr = Array.isArray(local.command) && local.command.every((item) => typeof item === "string")
      ? (local.command as string[])
      : [];
    if (cmdArr.length === 0) {
      parseErrors.push(`${relFile}: mcp["scout-local"].command must be a non-empty string array.`);
    }
    return {
      target,
      file: relFile,
      hostedChatUrl,
      localLauncher: {
        command: cmdArr[0] ?? null,
        args: cmdArr.slice(1),
        env: asStringRecord(local.environment),
      },
      parseErrors,
    };
  }

  if (relFile === "plugins/hermes/config.yaml") {
    const raw = Bun.YAML.parse(readFileSync(fullPath, "utf8"));
    const parseErrors: string[] = [];
    if (!isRecord(raw) || !isRecord(raw.mcp_servers)) {
      return {
        target,
        file: relFile,
        hostedChatUrl: null,
        localLauncher: null,
        parseErrors: [`${relFile}: expected top-level mcp_servers mapping.`],
      };
    }
    const servers = raw.mcp_servers;
    const hosted = isRecord(servers.scout_chat_hosted) ? servers.scout_chat_hosted : null;
    const hostedChatUrl = hosted && typeof hosted.url === "string" ? hosted.url : null;
    if (!hostedChatUrl) parseErrors.push(`${relFile}: missing mcp_servers.scout_chat_hosted.url.`);

    const local = isRecord(servers.scout_local) ? servers.scout_local : null;
    if (!local) {
      parseErrors.push(`${relFile}: missing mcp_servers.scout_local mapping.`);
      return { target, file: relFile, hostedChatUrl, localLauncher: null, parseErrors };
    }
    const command = typeof local.command === "string" ? local.command : null;
    const args = Array.isArray(local.args) && local.args.every((item) => typeof item === "string")
      ? (local.args as string[])
      : [];
    if (!Array.isArray(local.args) || !local.args.every((item) => typeof item === "string")) {
      parseErrors.push(`${relFile}: mcp_servers.scout_local.args must be a string list.`);
    }
    return {
      target,
      file: relFile,
      hostedChatUrl,
      localLauncher: { command, args, env: asStringRecord(local.env) },
      parseErrors,
    };
  }

  return extractStandardMcpServersConfig(target, relFile, readJsonFile(fullPath));
}

const GENERATED_PLUGIN_CONFIGS: readonly { target: string; file: string; expectsHostedChat: boolean }[] = [
  { target: "antigravity", file: "plugins/antigravity/mcp_config.json", expectsHostedChat: true },
  { target: "claude-code", file: "plugins/claude-code/.mcp.json", expectsHostedChat: true },
  { target: "claude-desktop", file: "plugins/claude-desktop/claude_desktop_config.json", expectsHostedChat: true },
  { target: "claude-desktop", file: "plugins/claude-desktop/manifest.json", expectsHostedChat: false },
  { target: "t3-code", file: "plugins/t3-code/settings.json", expectsHostedChat: true },
  { target: "cursor", file: "plugins/cursor/mcp.json", expectsHostedChat: true },
  { target: "codex", file: "plugins/codex/.mcp.json", expectsHostedChat: true },
  { target: "codex", file: "plugins/codex/config.toml", expectsHostedChat: true },
  { target: "opencode", file: "plugins/opencode/opencode.json", expectsHostedChat: true },
  { target: "hermes", file: "plugins/hermes/config.yaml", expectsHostedChat: true },
];

export function validateGeneratedPluginConfigs(repoRoot: string): PluginValidationResult {
  const errors: string[] = [];
  const entries: PluginConfigEntryReport[] = [];

  let sharedHostedChatUrl: string | null = null;
  let sharedProfiles: Record<string, string> = {};
  const sharedManifestPath = join(repoRoot, "plugins/shared/manifest.json");
  if (!existsSync(sharedManifestPath)) {
    errors.push("Missing plugins/shared/manifest.json.");
  } else {
    const shared = readJsonFile(sharedManifestPath);
    if (isRecord(shared)) sharedProfiles = asStringRecord(shared.profiles);
    if (!isRecord(shared) || typeof shared.hostedChatUrl !== "string") {
      errors.push("plugins/shared/manifest.json must declare hostedChatUrl.");
    } else {
      sharedHostedChatUrl = shared.hostedChatUrl;
      if (sharedHostedChatUrl !== HOSTED_CHAT_MCP_URL) {
        errors.push(
          `plugins/shared/manifest.json hostedChatUrl must remain ${HOSTED_CHAT_MCP_URL}, got ${JSON.stringify(sharedHostedChatUrl)}.`,
        );
      }
    }
  }

  const indexProfilesByTarget = new Map<string, string>();
  const indexPath = join(repoRoot, "plugins/manifest.index.json");
  if (!existsSync(indexPath)) {
    errors.push("Missing plugins/manifest.index.json.");
  } else {
    const index = readJsonFile(indexPath);
    if (!isRecord(index)) {
      errors.push("plugins/manifest.index.json must be a JSON object.");
    } else {
      if (index.hostedChatUrl !== HOSTED_CHAT_MCP_URL) {
        errors.push(
          `plugins/manifest.index.json hostedChatUrl must remain ${HOSTED_CHAT_MCP_URL}, got ${JSON.stringify(index.hostedChatUrl)}.`,
        );
      }
      if (Array.isArray(index.targets)) {
        for (const target of index.targets) {
          if (isRecord(target) && typeof target.id === "string" && typeof target.profile === "string") {
            // plugins/shared/manifest.json is the generator's source of truth; a generated
            // index that disagrees with it is stale and must be rebuilt, not trusted.
            const sourceProfile = typeof target.profileKind === "string" ? sharedProfiles[target.profileKind] : undefined;
            if (sourceProfile === undefined) {
              errors.push(
                `plugins/manifest.index.json target ${target.id} profileKind ${JSON.stringify(target.profileKind)} has no profile in plugins/shared/manifest.json.`,
              );
            } else if (sourceProfile !== target.profile) {
              errors.push(
                `plugins/manifest.index.json target ${target.id} profile ${JSON.stringify(target.profile)} is stale; plugins/shared/manifest.json ${target.profileKind} profile is ${JSON.stringify(sourceProfile)}.`,
              );
            }
            indexProfilesByTarget.set(target.id, sourceProfile ?? target.profile);
          }
        }
      }
    }
  }

  for (const spec of GENERATED_PLUGIN_CONFIGS) {
    const extracted = extractPluginConfig(repoRoot, spec.target, spec.file);
    const entryErrors = [...extracted.parseErrors];

    if (spec.expectsHostedChat) {
      if (extracted.hostedChatUrl !== HOSTED_CHAT_MCP_URL) {
        entryErrors.push(
          `${spec.file}: hosted chat URL must be ${HOSTED_CHAT_MCP_URL} (separate from ${CANONICAL_REMOTE_MCP_URL}), got ${JSON.stringify(extracted.hostedChatUrl)}.`,
        );
      }
    }

    let localCommand: string | null = null;
    let localArgv: string[] = [];
    let postMcpArgs: string[] = [];
    let envProfile: string | null = null;
    let effectiveProfile: string | null = null;
    let checkoutResolvedProfile: string | null = null;
    let checkoutToolCount: number | null = null;

    if (extracted.localLauncher) {
      localCommand = extracted.localLauncher.command;
      localArgv = extracted.localLauncher.args;
      envProfile = extracted.localLauncher.env.OPENSCOUT_MCP_PROFILE ?? null;

      if (localCommand !== CANONICAL_BIN_NAME) {
        entryErrors.push(
          `${spec.file}: local launcher command must be ${JSON.stringify(CANONICAL_BIN_NAME)}, got ${JSON.stringify(localCommand)}.`,
        );
      }

      if (localArgv.length === 0 || localArgv[0] !== "mcp") {
        entryErrors.push(
          `${spec.file}: local launcher args must begin with "mcp", got ${JSON.stringify(localArgv)}.`,
        );
      } else {
        postMcpArgs = localArgv.slice(1);
        try {
          const parsed = parseMcpCommandOptions(postMcpArgs, repoRoot, extracted.localLauncher.env);
          const described = describeLocalMcpProfile(parsed.profile?.name, extracted.localLauncher.env);
          checkoutResolvedProfile = described.profile;
          checkoutToolCount = described.toolCount;
        } catch (error) {
          entryErrors.push(`${spec.file}: local launcher failed parseMcpCommandOptions: ${(error as Error).message}`);
        }
      }

      const expectedTargetProfile = indexProfilesByTarget.get(spec.target);
      effectiveProfile = selectedProfileValue(localArgv.slice(1), extracted.localLauncher.env);
      if (expectedTargetProfile === undefined) {
        entryErrors.push(`${spec.file}: target ${spec.target} has no profile in plugins/manifest.index.json.`);
      } else if (effectiveProfile !== expectedTargetProfile) {
        entryErrors.push(
          `${spec.file}: effective profile ${JSON.stringify(effectiveProfile)} (flag over OPENSCOUT_MCP_PROFILE) is stale; generator profile is ${JSON.stringify(expectedTargetProfile)}.`,
        );
      }
    }

    errors.push(...entryErrors);
    entries.push({
      target: spec.target,
      file: spec.file,
      hostedChatUrl: extracted.hostedChatUrl,
      localCommand,
      localArgv,
      postMcpArgs,
      envProfile,
      effectiveProfile,
      checkoutResolvedProfile,
      checkoutToolCount,
      errors: entryErrors,
    });
  }

  return {
    ok: errors.length === 0,
    hostedChatUrl: sharedHostedChatUrl,
    entries,
    errors,
  };
}

/**
 * Evaluates a profile selection against the exact `v0.8.4` shipped grammar:
 *   - `full` only on its own
 *   - `computer` only on its own (non-composable in 0.8.4)
 *   - `default` + zero or more tokens in `SHIPPED_RELEASE_BASELINE.supportedGroups`
 *   - rejects `coordination`, `tasks`, `query`, empty tokens, and composed `computer,...`
 */
export function evaluateShippedProfileCompatibility(
  profile: string,
  baseline: ShippedBaseline = SHIPPED_RELEASE_BASELINE,
): { compatible: boolean; unsupportedTokens: string[]; detail: string } {
  const rawParts = profile.split(",").map((part) => part.trim());
  if (rawParts.some((part) => part.length === 0)) {
    return {
      compatible: false,
      unsupportedTokens: [""],
      detail: `Shipped ${baseline.version} rejects empty profile tokens in "${profile}".`,
    };
  }
  const tokens = new Set(rawParts);

  for (const standalone of baseline.standaloneOnlyProfiles) {
    if (tokens.has(standalone)) {
      if (tokens.size === 1) {
        return {
          compatible: true,
          unsupportedTokens: [],
          detail: `Accepted by shipped ${baseline.version} as a standalone base profile.`,
        };
      }
      const extras = [...tokens].filter((token) => token !== standalone);
      return {
        compatible: false,
        unsupportedTokens: extras,
        detail: `Shipped ${baseline.version} requires "${standalone}" on its own; cannot combine with ${extras.join(", ")}.`,
      };
    }
  }

  tokens.delete("default");
  const supportedGroups = new Set(baseline.supportedGroups);
  const unsupportedTokens = [...tokens].filter((token) => !supportedGroups.has(token)).sort();
  if (unsupportedTokens.length > 0) {
    return {
      compatible: false,
      unsupportedTokens,
      detail: `Shipped ${baseline.version} rejects unsupported profile token(s): ${unsupportedTokens.join(", ")}.`,
    };
  }

  return {
    compatible: true,
    unsupportedTokens: [],
    detail: `Accepted by shipped ${baseline.version}.`,
  };
}

async function probeShippedCli(
  shippedCliPath: string,
  probes: readonly { source: string; profile: string }[],
  repoRoot: string,
): Promise<{
  version: string | null;
  defaultToolCount: number | null;
  results: Map<string, { ok: boolean; exitCode: number; detail: string }>;
}> {
  const run = async (args: string[], envOverrides: Record<string, string> = {}) => {
    const child = Bun.spawn([shippedCliPath, ...args], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "/tmp",
        ...envOverrides,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
  };

  const versionRun = await run(["--version"]);
  const version = versionRun.exitCode === 0 && versionRun.stdout ? versionRun.stdout.split(/\s+/)[0] ?? null : null;

  let defaultToolCount: number | null = null;
  const results = new Map<string, { ok: boolean; exitCode: number; detail: string }>();
  const uniqueProfiles = [...new Set(probes.map((probe) => probe.profile))];

  for (const profile of uniqueProfiles) {
    const describeRun = await run(["mcp", "describe", "--profile", profile, "--json"]);
    if (describeRun.exitCode === 0) {
      let detail = `Shipped CLI accepted --profile ${profile} (exit 0).`;
      try {
        const parsed = JSON.parse(describeRun.stdout) as { toolCount?: unknown };
        if (typeof parsed.toolCount === "number") {
          if (profile === "default") defaultToolCount = parsed.toolCount;
          detail = `Shipped CLI accepted --profile ${profile} (${parsed.toolCount} tools).`;
        }
      } catch {
        // Non-JSON success output still indicates acceptance.
      }
      results.set(profile, { ok: true, exitCode: 0, detail });
      continue;
    }

    // Older shipped CLIs (such as v0.8.4) lack `mcp describe`; fall back to
    // `mcp install --host codex --dry-run`, which validates `--profile` through
    // the exact same profile parser without modifying any host config.
    const describeUnsupported = /unexpected argument|unknown option/i.test(describeRun.stderr || describeRun.stdout);
    if (describeUnsupported) {
      const dryRun = await run(["mcp", "install", "--host", "codex", "--profile", profile, "--dry-run"], {
        HOME: "/nonexistent",
      });
      if (dryRun.exitCode === 0) {
        results.set(profile, {
          ok: true,
          exitCode: 0,
          detail: `Shipped CLI accepted --profile ${profile} via mcp install --dry-run (exit 0).`,
        });
      } else {
        const reason = dryRun.stderr || dryRun.stdout || `exit ${dryRun.exitCode}`;
        results.set(profile, {
          ok: false,
          exitCode: dryRun.exitCode,
          detail: `Shipped CLI exited ${dryRun.exitCode} for profile "${profile}": ${reason}`,
        });
      }
      continue;
    }

    const reason = describeRun.stderr || describeRun.stdout || `exit ${describeRun.exitCode}`;
    results.set(profile, {
      ok: false,
      exitCode: describeRun.exitCode,
      detail: `Shipped CLI exited ${describeRun.exitCode} for profile "${profile}": ${reason}`,
    });
  }

  return { version, defaultToolCount, results };
}

export async function checkMcpInstall(options: CheckMcpInstallOptions = {}): Promise<McpInstallCheckReport> {
  const repoRoot = resolve(options.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  const strictShipped = Boolean(options.strictShipped);
  const serverJsonPath = options.serverJsonPath
    ? resolve(options.serverJsonPath)
    : join(repoRoot, REGISTRY_SERVER_SOURCE);

  const packageIdentity = checkPackageIdentity(repoRoot);
  const releaseLockstep = checkReleaseVersionLockstep(repoRoot, { serverJsonPath });

  let registry: RegistryValidationResult;
  const cliPkgPath = join(repoRoot, "packages/cli/package.json");
  if (!existsSync(serverJsonPath)) {
    registry = {
      ok: false,
      name: null,
      version: null,
      stdioLauncher: null,
      stdioArgv: [],
      postMcpArgs: [],
      resolvedProfile: null,
      remoteUrl: null,
      remoteTransport: null,
      remoteAuth: null,
      remotePublicationStatus: null,
      errors: [`Missing registry descriptor: ${serverJsonPath}.`],
    };
  } else if (!existsSync(cliPkgPath)) {
    registry = {
      ok: false,
      name: null,
      version: null,
      stdioLauncher: null,
      stdioArgv: [],
      postMcpArgs: [],
      resolvedProfile: null,
      remoteUrl: null,
      remoteTransport: null,
      remoteAuth: null,
      remotePublicationStatus: null,
      errors: ["Missing packages/cli/package.json."],
    };
  } else {
    registry = validateRegistryServerDescriptor(readJsonFile(serverJsonPath), readJsonFile(cliPkgPath), {
      defaultCurrentDirectory: repoRoot,
    });
  }

  const plugins = validateGeneratedPluginConfigs(repoRoot);
  const checkoutDefault = describeLocalMcpProfile(undefined, {});
  const checkoutDefaultToolCount = checkoutDefault.toolCount;
  const checkoutUiResourceCount = CHECKOUT_UI_APP_URIS.length;

  const checkoutErrors = [
    ...packageIdentity.errors,
    ...releaseLockstep.errors,
    ...registry.errors,
    ...plugins.errors,
  ];

  // Collect every profile to compare between checkout and shipped 0.8.4.
  const profileProbes: Array<{ source: string; profile: string }> = [
    { source: "packages/cli/server.json (stdio default)", profile: registry.resolvedProfile ?? "default" },
    { source: "shipped-safe subset", profile: "default,chat,routing,operator" },
    { source: "mcp-install UI default", profile: "default,chat,routing,operator,apps" },
    { source: "standalone coordination", profile: "coordination" },
  ];

  const seenPluginProfiles = new Map<string, string[]>();
  for (const entry of plugins.entries) {
    if (!entry.effectiveProfile) continue;
    const files = seenPluginProfiles.get(entry.effectiveProfile) ?? [];
    files.push(entry.file);
    seenPluginProfiles.set(entry.effectiveProfile, files);
  }
  for (const [profile, files] of seenPluginProfiles.entries()) {
    profileProbes.push({ source: `generated plugins (${files.join(", ")})`, profile });
  }

  let shippedMode: "baseline" | "cli-probe" = "baseline";
  let shippedVersion: string | null = SHIPPED_RELEASE_BASELINE.version;
  let shippedDefaultToolCount: number | null = SHIPPED_RELEASE_BASELINE.defaultToolCount;
  let shippedUiResourceCount: number | null = SHIPPED_RELEASE_BASELINE.uiResourceCount;
  let probedResults: Map<string, { ok: boolean; exitCode: number; detail: string }> | null = null;

  if (options.shippedCliPath) {
    shippedMode = "cli-probe";
    const probed = await probeShippedCli(options.shippedCliPath, profileProbes, repoRoot);
    shippedVersion = probed.version;
    shippedDefaultToolCount = probed.defaultToolCount;
    shippedUiResourceCount = null;
    probedResults = probed.results;
  }

  const profileCompatibility: ProfileCompatibilityEntry[] = profileProbes.map((probe) => {
    let checkoutAccepted = false;
    let checkoutResolvedProfile: string | null = null;
    let checkoutToolCount: number | null = null;
    try {
      const parsed = parseMcpCommandOptions([], repoRoot, { OPENSCOUT_MCP_PROFILE: probe.profile });
      const described = describeLocalMcpProfile(parsed.profile?.name, { OPENSCOUT_MCP_PROFILE: probe.profile });
      checkoutAccepted = true;
      checkoutResolvedProfile = described.profile;
      checkoutToolCount = described.toolCount;
    } catch {
      checkoutAccepted = false;
    }

    if (probedResults) {
      const observed = probedResults.get(probe.profile)!;
      const baselineEval = evaluateShippedProfileCompatibility(probe.profile);
      return {
        source: probe.source,
        profile: probe.profile,
        checkoutAccepted,
        checkoutResolvedProfile,
        checkoutToolCount,
        shippedCompatible: observed.ok,
        unsupportedOnShipped: observed.ok ? [] : baselineEval.unsupportedTokens,
        detail: observed.detail,
      };
    }

    const evalResult = evaluateShippedProfileCompatibility(probe.profile);
    return {
      source: probe.source,
      profile: probe.profile,
      checkoutAccepted,
      checkoutResolvedProfile,
      checkoutToolCount,
      shippedCompatible: evalResult.compatible,
      unsupportedOnShipped: evalResult.unsupportedTokens,
      detail: evalResult.detail,
    };
  });

  const incompatibilities = profileCompatibility.filter((entry) => !entry.shippedCompatible);
  const releaseDrift: string[] = [];

  if (packageIdentity.version && shippedVersion && packageIdentity.version === shippedVersion) {
    if (
      shippedDefaultToolCount !== null
      && checkoutDefaultToolCount !== shippedDefaultToolCount
    ) {
      releaseDrift.push(
        `Checkout and shipped CLI both report version ${packageIdentity.version}, while default tools drifted (${checkoutDefaultToolCount} in checkout vs ${shippedDefaultToolCount} in shipped ${shippedVersion}).`,
      );
    }
    if (shippedUiResourceCount !== null && checkoutUiResourceCount !== shippedUiResourceCount) {
      releaseDrift.push(
        `Checkout exposes ${checkoutUiResourceCount} UI app resources vs ${shippedUiResourceCount} in shipped ${shippedVersion}.`,
      );
    }
  }
  if (registry.remoteUrl) {
    releaseDrift.push(
      `Remote ${registry.remoteUrl} (${registry.remoteTransport}, OAuth) is a local registry candidate; the published ${SHIPPED_RELEASE_BASELINE.version} registry snapshot lists stdio only.`,
    );
  }
  for (const incompatible of incompatibilities) {
    releaseDrift.push(
      `${incompatible.source} profile "${incompatible.profile}" is ${incompatible.checkoutAccepted ? "accepted in checkout" : "rejected in checkout"} but rejected by shipped ${shippedVersion ?? SHIPPED_RELEASE_BASELINE.version}: ${incompatible.detail}`,
    );
  }

  const checkoutOk = checkoutErrors.length === 0;
  const ok = checkoutOk && (!strictShipped || incompatibilities.length === 0);

  return {
    ok,
    strictShipped,
    checkout: {
      ok: checkoutOk,
      version: packageIdentity.version,
      defaultToolCount: checkoutDefaultToolCount,
      uiResourceCount: checkoutUiResourceCount,
      releaseLockstep,
      packageIdentity,
      registry,
      plugins,
      errors: checkoutErrors,
    },
    shipped: {
      mode: shippedMode,
      version: shippedVersion,
      defaultToolCount: shippedDefaultToolCount,
      uiResourceCount: shippedUiResourceCount,
      registrySnapshotTransports: SHIPPED_RELEASE_BASELINE.registrySnapshotTransports,
      remoteCandidatePublished: false,
      releaseDrift,
      profileCompatibility,
      incompatibilities,
    },
  };
}

export function formatMcpInstallCheckReport(report: McpInstallCheckReport): string {
  const lines: string[] = [];
  lines.push(`MCP install offline check: ${report.ok ? "PASS" : "FAIL"}`);
  lines.push("");
  lines.push("=== Current Checkout ===");
  lines.push(
    `  Status: ${report.checkout.ok ? "PASS" : "FAIL"} (version ${report.checkout.version ?? "unknown"}, default: ${report.checkout.defaultToolCount} tools / ${report.checkout.uiResourceCount} UI resources)`,
  );
  lines.push(
    `  Package: ${report.checkout.packageIdentity.name ?? "?"} (mcpName=${report.checkout.packageIdentity.mcpName ?? "?"}, bin=${report.checkout.packageIdentity.bin ?? "?"})`,
  );
  lines.push(`  Stdio launcher: ${report.checkout.registry.stdioLauncher ?? "<invalid>"}`);
  lines.push(
    `  Remote candidate: ${report.checkout.registry.remoteUrl ?? "<missing>"} (${report.checkout.registry.remoteTransport ?? "?"}, auth=${report.checkout.registry.remoteAuth ?? "?"}, status=${report.checkout.registry.remotePublicationStatus ?? "?"})`,
  );
  lines.push(`  Hosted Chat (separate): ${report.checkout.plugins.hostedChatUrl ?? "<missing>"}`);
  lines.push(
    `  Generated plugin configs: ${report.checkout.plugins.entries.length} checked (${report.checkout.plugins.ok ? "all parsed cleanly in checkout" : `${report.checkout.plugins.errors.length} error(s)`})`,
  );
  if (report.checkout.errors.length > 0) {
    lines.push("  Checkout errors:");
    for (const error of report.checkout.errors) {
      lines.push(`    - ${error}`);
    }
  }

  lines.push("");
  lines.push(`=== Shipped Package Compatibility (${report.shipped.mode}) ===`);
  lines.push(
    `  Shipped version: ${report.shipped.version ?? "unknown"} (default: ${report.shipped.defaultToolCount ?? "?"} tools${report.shipped.uiResourceCount !== null ? ` / ${report.shipped.uiResourceCount} UI resources` : ""}; registry snapshot: ${report.shipped.registrySnapshotTransports.join(", ")})`,
  );
  lines.push(`  Remote published in registry: ${report.shipped.remoteCandidatePublished ? "yes" : "no (local candidate only)"}`);
  for (const entry of report.shipped.profileCompatibility) {
    const marker = entry.shippedCompatible ? "COMPAT" : "DRIFT ";
    lines.push(
      `  [${marker}] ${entry.profile} — checkout=${entry.checkoutAccepted ? `ok (${entry.checkoutToolCount} tools)` : "fail"}, shipped=${entry.shippedCompatible ? "ok" : "reject"} (${entry.source})`,
    );
  }
  if (report.shipped.releaseDrift.length > 0) {
    lines.push("  Release drift notes:");
    for (const note of report.shipped.releaseDrift) {
      lines.push(`    - ${note}`);
    }
  }
  if (report.strictShipped && report.shipped.incompatibilities.length > 0) {
    lines.push(
      `  Strict shipped gate failed: ${report.shipped.incompatibilities.length} profile(s) are unsupported by shipped ${report.shipped.version ?? SHIPPED_RELEASE_BASELINE.version}.`,
    );
  }

  return lines.join("\n");
}

export async function runCheckMcpInstallCli(
  argv: string[],
  io: { writeOut?: (text: string) => void; writeErr?: (text: string) => void } = {},
): Promise<number> {
  const writeOut = io.writeOut ?? ((text) => console.log(text));
  const writeErr = io.writeErr ?? ((text) => console.error(text));

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        root: { type: "string" },
        "server-json": { type: "string" },
        "shipped-cli": { type: "string" },
        "strict-shipped": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    writeErr(`Invalid arguments: ${(error as Error).message}`);
    return 1;
  }

  if (parsed.values.help) {
    writeOut(
      [
        "Usage: bun scripts/check-mcp-install.ts [--root <dir>] [--server-json <path>] [--shipped-cli <path>] [--strict-shipped] [--json]",
        "",
        "Offline validation gate for Scout MCP installation paths (registry descriptor, release lockstep,",
        "actual CLI launcher parser, generated plugin configs, and separate shipped-release drift reporting).",
      ].join("\n"),
    );
    return 0;
  }

  const report = await checkMcpInstall({
    repoRoot: typeof parsed.values.root === "string" ? parsed.values.root : undefined,
    serverJsonPath: typeof parsed.values["server-json"] === "string" ? parsed.values["server-json"] : undefined,
    shippedCliPath: typeof parsed.values["shipped-cli"] === "string" ? parsed.values["shipped-cli"] : undefined,
    strictShipped: Boolean(parsed.values["strict-shipped"]),
  });

  if (parsed.values.json) {
    writeOut(JSON.stringify(report, null, 2));
  } else {
    const rendered = formatMcpInstallCheckReport(report);
    if (report.ok) writeOut(rendered);
    else writeErr(rendered);
  }

  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  const exitCode = await runCheckMcpInstallCli(process.argv.slice(2));
  process.exit(exitCode);
}
