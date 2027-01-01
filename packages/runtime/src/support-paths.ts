import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import { deriveOpenScoutInstanceLayout, isProdOpenScoutInstance, resolveOpenScoutInstanceName } from "./instance.js";
import { resolveOpenScoutToolDir, scoutHomeReadPath } from "./scout-home.js";

// Store identity, not a caller-supplied path: exact resumes must keep using
// the rollout's original home even if both generations exist.
export const CODEX_BACKGROUND_HOMES = ["codex-background-home.noindex", "codex-background-home"] as const;
export type CodexBackgroundHome = typeof CODEX_BACKGROUND_HOMES[number];

export type OpenScoutSupportPaths = {
  supportDirectory: string;
  logsDirectory: string;
  appLogsDirectory: string;
  brokerLogsDirectory: string;
  runtimeDirectory: string;
  catalogDirectory: string;
  relayAgentsDirectory: string;
  settingsPath: string;
  harnessCatalogPath: string;
  relayAgentsRegistryPath: string;
  managedInstallsPath: string;
  hostInfoPath: string;
  relayHubDirectory: string;
  controlHome: string;
  knowledgeDirectory: string;
  knowledgeQmdDirectory: string;
  knowledgeSqlitePath: string;
  desktopStatusPath: string;
  workspaceStatePath: string;
  cutoverMarkerPath: string;
};

const OPENSCOUT_RPC_CUTOVER_MARKER = "rpc-runtime-cutover-v1";

/**
 * True when this process is a test run. NODE_ENV=test is the primary signal,
 * but bun test does not override a preset NODE_ENV (a dev shell exporting
 * NODE_ENV=development silently disarmed the old check), so also recognize
 * the runner by its entrypoint: under bun test the main module is always a
 * test file.
 */
export function isTestRunnerProcess(): boolean {
  if (process.env.NODE_ENV === "test") return true;
  const entry = typeof Bun !== "undefined" ? Bun.main : process.argv[1] ?? "";
  return /[._](test|spec)\.[cm]?[jt]sx?$/.test(entry);
}

function envPathFrom(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function hasEffectiveTestIsolation(isolationEnvKey: string, env: Record<string, string | undefined> = process.env): boolean {
  if (envPathFrom(env, isolationEnvKey)) return true;
  if (!isProdOpenScoutInstance(resolveOpenScoutInstanceName(env))) return true;
  if (isolationEnvKey === "OPENSCOUT_SUPPORT_DIRECTORY") {
    return Boolean(
      envPathFrom(env, "OPENSCOUT_STATE_DIR")
      || envPathFrom(env, "OPENSCOUT_HOME")
      || envPathFrom(env, "SCOUT_HOME"),
    );
  }
  if (isolationEnvKey === "OPENSCOUT_HOME") {
    return Boolean(
      envPathFrom(env, "SCOUT_HOME")
      || envPathFrom(env, "OPENSCOUT_SCOUT_HOME"),
    );
  }
  return false;
}

/**
 * Tests must never touch real user data. Every writer of OpenScout user state
 * calls this first: under a test runner the write is refused unless an
 * isolation env var (or non-prod OPENSCOUT_INSTANCE) redirects it to a temp
 * directory. This exists because an unisolated test once persisted its fake
 * temp-home workspaceRoots into the operator's real settings.json.
 */
export function assertTestIsolatedUserData(operation: string, isolationEnvKey: string): void {
  if (!isTestRunnerProcess()) return;
  if (hasEffectiveTestIsolation(isolationEnvKey)) return;
  throw new Error(
    `Refusing to ${operation} under a test runner without ${isolationEnvKey} set. `
      + "Tests must isolate OpenScout user data in a temp directory (see prepareHome in onboarding.test.ts).",
  );
}

/**
 * Durable support directory when OPENSCOUT_SUPPORT_DIRECTORY is unset, for
 * the current OPENSCOUT_INSTANCE. Prod on Darwin stays
 * ~/Library/Application Support/OpenScout; prod elsewhere uses
 * ${XDG_DATA_HOME:-~/.local/share}/openscout. A non-prod instance uses
 * ~/.openscout/instances/<name>/support on every platform.
 */
export function defaultOpenScoutSupportDirectory(home = homedir()): string {
  return deriveOpenScoutInstanceLayout({ home }).supportDirectory;
}

/** Control-plane home when OPENSCOUT_CONTROL_HOME is unset, for the current instance. */
export function defaultOpenScoutControlHome(home = homedir()): string {
  return deriveOpenScoutInstanceLayout({ home }).controlHome;
}

function envPath(key: string): string | undefined {
  const value = process.env[key]?.trim();
  return value ? value : undefined;
}

/**
 * OPENSCOUT_HOME (config.json, user.json, skills/, artifacts/, reports/, .<tool>/):
 * ~/.openscout for prod, the instance root otherwise.
 * Accepts deprecated aliases SCOUT_HOME and OPENSCOUT_SCOUT_HOME.
 */
export function resolveOpenScoutHome(): string {
  return envPath("OPENSCOUT_HOME")
    ?? envPath("SCOUT_HOME")
    ?? envPath("OPENSCOUT_SCOUT_HOME")
    ?? deriveOpenScoutInstanceLayout().openscoutHome;
}

/**
 * OPENSCOUT_STATE_DIR (alias OPENSCOUT_SUPPORT_DIRECTORY): Scout-owned state.
 * Resolves to ~/.openscout/state on prod (or <OPENSCOUT_HOME>/state when an
 * explicit home is set), and <instanceRoot>/support for non-prod instances.
 */
export function resolveOpenScoutStateDirectory(env: Record<string, string | undefined> = process.env): string {
  const explicitState = envPathFrom(env, "OPENSCOUT_STATE_DIR")
    ?? envPathFrom(env, "OPENSCOUT_SUPPORT_DIRECTORY");
  if (explicitState) return explicitState;
  const layout = deriveOpenScoutInstanceLayout({ env, home: env.HOME?.trim() || homedir() });
  if (layout.isProd) {
    const explicitHome = envPathFrom(env, "OPENSCOUT_HOME") ?? envPathFrom(env, "SCOUT_HOME");
    if (explicitHome) return join(explicitHome, "state");
  }
  return layout.supportDirectory;
}

/** Rebuildable cache directory: OPENSCOUT_CACHE_DIR, default <home>/cache. */
export function resolveOpenScoutCacheDirectory(env: Record<string, string | undefined> = process.env): string {
  return envPathFrom(env, "OPENSCOUT_CACHE_DIR") ?? join(resolveOpenScoutHomeForEnv(env), "cache");
}

/** Sibling tool dot-folder under the resolved home (<home>/.<tool>). */
export function resolveOpenScoutToolDirectory(tool: string, env: Record<string, string | undefined> = process.env): string {
  const home = resolveOpenScoutHomeForEnv(env);
  return resolveOpenScoutToolDir(tool, { env: { ...env, OPENSCOUT_HOME: home } });
}

/**
 * Dual-location read resolver for operator config files (config.json, user.json, etc.):
 * checks <home>/<name> first, falling back to legacy ~/.scout/<name> only when
 * no explicit home override is set on prod.
 */
export function resolveOpenScoutConfigReadPath(
  filename: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const home = env.HOME?.trim() || homedir();
  const layout = deriveOpenScoutInstanceLayout({ env, home });
  if (!layout.isProd) {
    return join(layout.openscoutHome, filename);
  }
  return scoutHomeReadPath(filename, { home, env });
}

/**
 * OPENSCOUT_SCOUT_HOME: legacy `~/.scout` class of state (local edge, CLI logs,
 * CLI mtime cache). ~/.scout for prod, the instance root otherwise.
 */
export function resolveOpenScoutScoutHome(): string {
  return envPath("OPENSCOUT_SCOUT_HOME") ?? deriveOpenScoutInstanceLayout().scoutHome;
}

/**
 * Pairing bridge state (Noise static key, trusted peers, runtime.json, logs,
 * attachments). OPENSCOUT_PAIRING_HOME wins, then the legacy SCOUT_PAIRING_HOME
 * and OPENSCOUT_PAIRING_DIR spellings, then <OPENSCOUT_STATE_DIR>/pairing, then
 * <scout home>/pairing for an explicit OPENSCOUT_SCOUT_HOME, then
 * <OPENSCOUT_SUPPORT_DIRECTORY>/pairing, then the instance default
 * (~/.openscout/state/pairing for prod).
 */
export function resolveOpenScoutPairingHome(): string {
  return resolveOpenScoutPairingHomeForEnv(process.env);
}

/** resolveOpenScoutHome for an explicit env (HOME honoured from that env). */
export function resolveOpenScoutHomeForEnv(env: Record<string, string | undefined>): string {
  const explicit = envPathFrom(env, "OPENSCOUT_HOME")
    ?? envPathFrom(env, "SCOUT_HOME")
    ?? envPathFrom(env, "OPENSCOUT_SCOUT_HOME");
  if (explicit) return explicit;
  return deriveOpenScoutInstanceLayout({ env, home: env.HOME?.trim() || homedir() }).openscoutHome;
}

/** resolveOpenScoutPairingHome for an explicit env (HOME honoured from that env). */
export function resolveOpenScoutPairingHomeForEnv(env: Record<string, string | undefined>): string {
  const explicit = envPathFrom(env, "OPENSCOUT_PAIRING_HOME")
    ?? envPathFrom(env, "SCOUT_PAIRING_HOME")
    ?? envPathFrom(env, "OPENSCOUT_PAIRING_DIR");
  if (explicit) return explicit;
  const explicitRoot = envPathFrom(env, "OPENSCOUT_STATE_DIR")
    ?? envPathFrom(env, "OPENSCOUT_SCOUT_HOME")
    ?? envPathFrom(env, "OPENSCOUT_SUPPORT_DIRECTORY");
  if (explicitRoot) return join(explicitRoot, "pairing");
  const layout = deriveOpenScoutInstanceLayout({ env, home: env.HOME?.trim() || homedir() });
  if (layout.isProd) {
    const explicitHome = envPathFrom(env, "OPENSCOUT_HOME") ?? envPathFrom(env, "SCOUT_HOME");
    if (explicitHome) return join(explicitHome, "state", "pairing");
  }
  return layout.pairingHome;
}

/** Local edge (Caddy) state: <state>/local-edge on prod, or <scout home>/local-edge when overridden. */
export function resolveOpenScoutLocalEdgeDirectory(): string {
  const explicitScoutHome = envPath("OPENSCOUT_SCOUT_HOME");
  if (explicitScoutHome) return join(explicitScoutHome, "local-edge");
  if (isProdOpenScoutInstance(resolveOpenScoutInstanceName())) {
    return join(resolveOpenScoutStateDirectory(), "local-edge");
  }
  return deriveOpenScoutInstanceLayout().localEdgeDirectory;
}

export function resolveOpenScoutSupportPaths(): OpenScoutSupportPaths {
  const home = process.env.HOME?.trim() || homedir();
  const layout = deriveOpenScoutInstanceLayout({ env: process.env, home });
  const supportDirectory = resolveOpenScoutStateDirectory();
  const logsDirectory = join(supportDirectory, "logs");
  const runtimeDirectory = join(supportDirectory, "runtime");
  const catalogDirectory = join(supportDirectory, "catalog");
  const explicitControlHome = envPath("OPENSCOUT_CONTROL_HOME");
  const controlHome = explicitControlHome
    ?? (layout.isProd ? join(supportDirectory, "control-plane") : layout.controlHome);
  const knowledgeDirectory = join(controlHome, "knowledge");

  return {
    supportDirectory,
    logsDirectory,
    appLogsDirectory: join(logsDirectory, "app"),
    brokerLogsDirectory: join(logsDirectory, "broker"),
    runtimeDirectory,
    catalogDirectory,
    relayAgentsDirectory: join(runtimeDirectory, "agents"),
    settingsPath: join(supportDirectory, "settings.json"),
    harnessCatalogPath: join(catalogDirectory, "harness-catalog.json"),
    relayAgentsRegistryPath: join(supportDirectory, "relay-agents.json"),
    managedInstallsPath: join(supportDirectory, "managed-installs.json"),
    hostInfoPath: join(supportDirectory, ".host-info"),
    relayHubDirectory: envPath("OPENSCOUT_RELAY_HUB")
      ?? (layout.isProd ? join(supportDirectory, "relay") : layout.relayHub),
    controlHome,
    knowledgeDirectory,
    knowledgeQmdDirectory: join(knowledgeDirectory, "qmd"),
    knowledgeSqlitePath: join(knowledgeDirectory, "knowledge.sqlite"),
    desktopStatusPath: join(supportDirectory, "agent-status.json"),
    workspaceStatePath: join(supportDirectory, "workspace-state.json"),
    cutoverMarkerPath: join(supportDirectory, OPENSCOUT_RPC_CUTOVER_MARKER),
  };
}

/**
 * Base directory for control-plane archive output (gzip JSONL exports written
 * before pruning). Sits next to the control-plane home so an overridden
 * OPENSCOUT_CONTROL_HOME keeps archives on the same volume.
 */
export function controlPlaneArchiveDirectory(): string {
  const { controlHome } = resolveOpenScoutSupportPaths();
  return join(dirname(controlHome), "work-archives", "control-plane");
}

export function localAgentRuntimeDirectory(agentId: string): string {
  return join(resolveOpenScoutSupportPaths().relayAgentsDirectory, agentId);
}

export function localAgentLogsDirectory(agentId: string): string {
  return join(localAgentRuntimeDirectory(agentId), "logs");
}

export function relayAgentRuntimeDirectory(agentId: string): string {
  return localAgentRuntimeDirectory(agentId);
}

export function relayAgentLogsDirectory(agentId: string): string {
  return localAgentLogsDirectory(agentId);
}

export function ensureOpenScoutCleanSlateSync(): void {
  assertTestIsolatedUserData("initialize the OpenScout support directory", "OPENSCOUT_SUPPORT_DIRECTORY");
  const paths = resolveOpenScoutSupportPaths();
  if (existsSync(paths.cutoverMarkerPath)) {
    return;
  }

  // Keep the compatibility marker without discarding durable state or files
  // already opened by the supervisor before the broker's first startup.
  mkdirSync(paths.supportDirectory, { recursive: true });
  writeFileSync(paths.cutoverMarkerPath, `${Date.now()}\n`, "utf8");
}

/** Read a key file. Never prints it. The local admin key is explicit opt-in only and never created at broker startup. */
export function readLocalAdminKey(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 256 || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid()))
      throw new Error("local administration key requires an owner-only regular file");
    const value = readFileSync(fd, "utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("local administration key must be 32 random bytes in lowercase hex");
    return value;
  } finally { closeSync(fd); }
}

/**
 * Operator attribution key that the runtime creates on start when it is
 * missing (and `scout setup` creates too). The runtime verifies
 * operator-only requests with it; only the operator's own surfaces (scout-web,
 * pairing) receive its path, and they read it into memory at startup and drop
 * the variable, so agents they spawn never inherit it.
 */
export const OPERATOR_ATTRIBUTION_KEY_FILE_NAME = "operator-attribution.key";

/**
 * How the runtime hands the key path to scout-web and pairing. Deliberately not
 * OPENSCOUT_ATTRIBUTION_KEY_FILE: the broker client signs with that variable
 * whenever it is set, so a surface that never adopts the key would pass it to
 * every agent it spawns. Only adoptBrokerAttributionKey reads this one.
 */
export const OPERATOR_ATTRIBUTION_HANDOFF_ENV = "OPENSCOUT_OPERATOR_ATTRIBUTION_HANDOFF_FILE";

export function defaultOperatorAttributionKeyFile(supportDirectory: string): string {
  return join(supportDirectory, "runtime", OPERATOR_ATTRIBUTION_KEY_FILE_NAME);
}

/** Explicit OPENSCOUT_ATTRIBUTION_KEY_FILE first, then the default key when it exists. Creates nothing itself. */
export function resolveOperatorAttributionKeyFile(
  env: Record<string, string | undefined>,
  supportDirectory: string,
): { file: string; explicit: boolean } | undefined {
  const explicit = env.OPENSCOUT_ATTRIBUTION_KEY_FILE?.trim();
  if (explicit) return { file: explicit, explicit: true };
  const fallback = defaultOperatorAttributionKeyFile(supportDirectory);
  return existsSync(fallback) ? { file: fallback, explicit: false } : undefined;
}

/** Setup and runtime orientation share the same local guide, including in a bundled CLI. */
const SETUP_MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const SCOUT_SKILL_REPO_ROOT = resolve(SETUP_MODULE_DIRECTORY, "..", "..", "..");

export function resolveScoutSkillSourcePath(skillId: string = "scout"): string | null {
  const home = process.env.HOME?.trim() || homedir();
  const candidates = [
    // Bundled inside published @openscout/scout (packages/cli/dist/../skills/<id>/SKILL.md)
    resolve(SETUP_MODULE_DIRECTORY, "..", "skills", skillId, "SKILL.md"),
    // Canonical monorepo checkout (.agents/skills/<id>/SKILL.md)
    join(SCOUT_SKILL_REPO_ROOT, ".agents", "skills", skillId, "SKILL.md"),
    // Built monorepo CLI package (packages/cli/skills/<id>/SKILL.md)
    join(SCOUT_SKILL_REPO_ROOT, "packages", "cli", "skills", skillId, "SKILL.md"),
    // Legacy docs path fallback
    join(SCOUT_SKILL_REPO_ROOT, "docs", "skills", skillId, "SKILL.md"),
    join(home, ".agents", "skills", skillId, "SKILL.md"),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}
