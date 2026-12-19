import type { RuntimeEnv, RuntimePlatform } from "./portable-types.js";
import { spawn, execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { resolveCodexExecutableCandidateInputs, resolveCodexExecutableInventory, resolveCodexExecutableInventoryAsync, type CodexExecutableCandidate, type CodexExecutableInventory } from "@openscout/agent-sessions/codex-executable";
import type { AgentCapability, AgentHarness } from "@openscout/protocol";

import {
  BUILT_IN_HARNESS_CATALOG,
  CODEX_EXECUTABLE_BINARY_NAME,
  DEFAULT_HARNESS_CATALOG_SUPPORT,
  usesCustomCodexExecutableInventory,
} from "./harness-adapter/catalog-descriptors.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

export const HARNESS_CATALOG_VERSION = 1;

export type HarnessCatalogSupport = {
  install: boolean;
  workspace: boolean;
  collaboration: boolean;
  browser: boolean;
  files: boolean;
  tunnels: boolean;
  onboarding: boolean;
};

export type HarnessRequirement =
  | {
    kind: "env";
    key: string;
    label?: string;
  }
  | {
    kind: "file";
    path: string;
    label?: string;
    fileType?: "file" | "directory" | "any";
  };

export type HarnessInstallSpec = {
  binary?: string;
  requires?: string[];
  macos?: string;
  linux?: string;
  windows?: string;
  verify?: string;
  verifyWin?: string;
};

export type HarnessReadinessConfig = {
  allOf?: HarnessRequirement[];
  anyOf?: HarnessRequirement[];
  healthcheckCommand?: string;
  loginCommand?: string;
  notReadyMessage?: string;
};

export type HarnessSessionDefaults = {
  /** Canonical harness/adapter used when this catalog entry is selected. */
  defaultHarness?: AgentHarness | (string & {});
  defaultTransport: string;
  fallbackTransports?: string[];
};

export type HarnessCatalogEntry = {
  name: string;
  harness: AgentHarness | (string & {});
  aliases?: string[];
  label: string;
  description: string;
  homepage?: string;
  tags: string[];
  featured?: boolean;
  order?: number;
  support: HarnessCatalogSupport;
  install?: HarnessInstallSpec;
  readiness?: HarnessReadinessConfig;
  launch?: {
    args: string[];
  };
  resume?: {
    command: string;
    sessionFlag: string;
    cwdFlag?: string;
  };
  sessionDefaults?: HarnessSessionDefaults;
  resolveEnv?: Array<{ from: string; to: string }>;
  capabilities: AgentCapability[];
  metadata?: Record<string, string | number | boolean | null>;
};

export type HarnessCatalogOverride = Partial<Omit<HarnessCatalogEntry, "support" | "install" | "readiness" | "launch" | "resume" | "sessionDefaults">> & {
  support?: Partial<HarnessCatalogSupport>;
  install?: Partial<HarnessInstallSpec>;
  readiness?: Partial<HarnessReadinessConfig>;
  launch?: Partial<HarnessCatalogEntry["launch"]>;
  resume?: Partial<HarnessCatalogEntry["resume"]>;
  sessionDefaults?: Partial<HarnessSessionDefaults>;
};

export type HarnessCatalogOverrideRecord = {
  version: typeof HARNESS_CATALOG_VERSION;
  entries: Record<string, HarnessCatalogOverride>;
  updatedAt?: string;
};

export type HarnessReadinessState = "ready" | "configured" | "installed" | "missing";

export type HarnessReadinessReport = {
  state: HarnessReadinessState;
  installed: boolean;
  configured: boolean;
  ready: boolean;
  detail: string;
  missing: string[];
  binaryPath: string | null;
  binaryVersion?: string | null;
  binarySource?: string | null;
  binaryCandidates?: HarnessBinaryCandidateReport[];
  loginCommand: string | null;
};

export type HarnessBinaryCandidateReport = {
  path: string;
  source: string;
  executable: boolean;
  version: string | null;
  selected: boolean;
};

export type ResolvedHarnessCatalogEntry = HarnessCatalogEntry & {
  source: "builtin" | "local";
  readinessReport: HarnessReadinessReport;
};

export type HarnessCatalogSnapshot = {
  version: typeof HARNESS_CATALOG_VERSION;
  generatedAt: number;
  entries: ResolvedHarnessCatalogEntry[];
};

export type HarnessCatalogLoadOptions = {
  env?: RuntimeEnv;
  platform?: RuntimePlatform;
  overridePath?: string;
  now?: () => number;
  whichBinary?: (binary: string) => string | null;
  executableExists?: (path: string) => boolean;
  systemPathDirectories?: () => string[];
  requirementExists?: (requirement: Extract<HarnessRequirement, { kind: "file" }>) => boolean;
  runCommand?: (command: string) => boolean;
  /**
   * Readiness from filesystem evidence only: executable presence plus credential
   * env/file presence. Never starts a shell or probes a binary's version.
   * Skips `verify` and `healthcheckCommand`, which run the harness
   * (some ask the provider, e.g. `cursor-agent status`). A harness whose
   * readiness rests on a skipped healthcheck reports `configured`, not ready.
   */
  localOnly?: boolean;
};

/** Async callback additions do not change the synchronous evaluator's contract.
 * Supplied synchronous callbacks still run on the caller's event loop.
 */
export type HarnessCatalogAsyncLoadOptions = Omit<HarnessCatalogLoadOptions, "whichBinary" | "runCommand"> & {
  whichBinary?: (binary: string, context?: { signal?: AbortSignal }) => string | null | Promise<string | null>;
  runCommand?: (command: string, context?: { signal?: AbortSignal }) => boolean | Promise<boolean>;
  signal?: AbortSignal;
};

function expandHomePath(value: string): string {
  const home = process.env.HOME?.trim() || homedir();
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  return value;
}

function defaultWhichBinary(binary: string, platform: RuntimePlatform): string | null {
  try {
    const command = platform === "win32" ? "where" : "sh";
    const args = platform === "win32"
      ? [binary]
      : ["-lc", `command -v ${JSON.stringify(binary)}`];
    const raw = execFileSync(command, args, {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
    return raw.split(/\r?\n/).find(Boolean) ?? null;
  } catch {
    return null;
  }
}

function executableFileExists(path: string, platform: RuntimePlatform): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function macSystemPathDirectories(): string[] {
  let fragments: string[] = [];
  try { fragments = readdirSync("/etc/paths.d").sort().slice(0, 64).map((name) => join("/etc/paths.d", name)); } catch { /* optional */ }
  return ["/etc/paths", ...fragments].flatMap((path) => {
    try {
      const info = statSync(path);
      if (!info.isFile() || info.size > 64 * 1024) return [];
      return readFileSync(path, "utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 256);
    } catch { return []; }
  });
}

function localBinaryPath(
  binary: string,
  env: RuntimeEnv,
  platform: RuntimePlatform,
  executableExists: (path: string) => boolean,
  systemDirectories: string[],
): string | null {
  if (binary.includes("/") || binary.includes("\\")) {
    const path = expandHomePath(binary);
    return executableExists(path) ? path : null;
  }
  const home = env.HOME?.trim() || homedir();
  const directories = [
    ...(env.PATH ?? "").split(platform === "win32" ? ";" : delimiter).filter(Boolean),
    ...systemDirectories,
    join(home, ".local", "bin"), join(home, ".bun", "bin"),
    ...(platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin"]),
  ];
  const extensions = platform === "win32"
    ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
    : [""];
  for (const directory of new Set(directories)) {
    for (const extension of extensions) {
      const path = join(directory, `${binary}${extension}`);
      if (executableExists(path)) return path;
    }
  }
  return null;
}

function defaultRunCommand(command: string, platform: RuntimePlatform): boolean {
  try {
    if (platform === "win32") {
      execFileSync("cmd.exe", ["/d", "/s", "/c", command], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      return true;
    }
    execFileSync("sh", ["-lc", command], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function defaultRequirementExists(requirement: Extract<HarnessRequirement, { kind: "file" }>): boolean {
  const expanded = expandHomePath(requirement.path);
  if (!existsSync(expanded)) return false;
  if (requirement.fileType === "any" || !requirement.fileType) return true;

  try {
    const fileStat = statSync(expanded);
    return requirement.fileType === "directory" ? fileStat.isDirectory() : fileStat.isFile();
  } catch {
    return false;
  }
}

function mergeSupport(
  base: HarnessCatalogSupport,
  override?: Partial<HarnessCatalogSupport>,
): HarnessCatalogSupport {
  return {
    ...base,
    ...(override ?? {}),
  };
}

function mergeInstall(
  base?: HarnessInstallSpec,
  override?: Partial<HarnessInstallSpec>,
): HarnessInstallSpec | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function mergeReadiness(
  base?: HarnessReadinessConfig,
  override?: Partial<HarnessReadinessConfig>,
): HarnessReadinessConfig | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function mergeLaunch(
  base?: HarnessCatalogEntry["launch"],
  override?: Partial<HarnessCatalogEntry["launch"]>,
): HarnessCatalogEntry["launch"] | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? { args: [] }),
    ...(override ?? {}),
    args: override?.args ?? base?.args ?? [],
  };
}

function mergeSessionDefaults(
  base?: HarnessSessionDefaults,
  override?: Partial<HarnessSessionDefaults>,
): HarnessSessionDefaults | undefined {
  const defaultTransport = override?.defaultTransport ?? base?.defaultTransport;
  if (!defaultTransport) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
    defaultTransport,
    fallbackTransports: override?.fallbackTransports
      ? [...override.fallbackTransports]
      : base?.fallbackTransports
        ? [...base.fallbackTransports]
        : undefined,
  };
}

function formatRequirement(requirement: HarnessRequirement): string {
  if (requirement.label?.trim()) return requirement.label.trim();
  if (requirement.kind === "env") return requirement.key;
  return requirement.path;
}

function evaluateRequirement(
  requirement: HarnessRequirement,
  options: Required<Pick<HarnessCatalogLoadOptions, "env" | "requirementExists">>,
): boolean {
  if (requirement.kind === "env") {
    return Boolean(options.env[requirement.key]?.trim());
  }
  return options.requirementExists(requirement);
}

function supportSummaryText(entry: HarnessCatalogEntry): string {
  const enabled = Object.entries(entry.support)
    .filter(([key, enabledFlag]) => enabledFlag && key !== "install" && key !== "onboarding")
    .map(([key]) => key);
  return enabled.length > 0 ? enabled.join(", ") : "general use";
}

function codexCandidateReport(
  candidate: CodexExecutableCandidate,
  selectedPath: string,
): HarnessBinaryCandidateReport {
  return {
    path: candidate.path,
    source: candidate.source,
    executable: candidate.executable,
    version: candidate.version,
    selected: candidate.path === selectedPath,
  };
}

export function buildHarnessResumeCommand(
  entry: HarnessCatalogEntry,
  sessionId: string,
  cwd?: string,
): string | null {
  if (!entry.resume) return null;
  const parts = [entry.resume.command, entry.resume.sessionFlag];
  if (cwd && entry.resume.cwdFlag) {
    parts.push(entry.resume.cwdFlag, expandHomePath(cwd));
  }
  parts.push(sessionId);
  return parts.map(shellQuoteArg).join(" ");
}

function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:+=@%-]+$/u.test(value)) {
    return value;
  }
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

export function findHarnessEntry(
  harness: string | null | undefined,
): HarnessCatalogEntry | null {
  if (!harness) return null;
  const lower = harness.trim().toLowerCase();
  return BUILT_IN_HARNESS_CATALOG.find((e) => e.harness === lower || e.name === lower || e.aliases?.includes(lower)) ?? null;
}

export function resolveHarnessSessionDefaults(
  harness: string | null | undefined,
  options: {
    transportOverride?: string;
    entries?: readonly HarnessCatalogEntry[];
  } = {},
): { harness: string; transport: string; fallbackTransports: string[] } | null {
  if (!harness) return null;
  const lower = harness.trim().toLowerCase();
  const entry = (options.entries ?? BUILT_IN_HARNESS_CATALOG)
    .find((candidate) => candidate.harness === lower || candidate.name === lower || candidate.aliases?.includes(lower));
  const defaults = entry?.sessionDefaults;
  if (!entry || !defaults) return null;

  const fallbackTransports = [...(defaults.fallbackTransports ?? [])];
  const supportedTransports = new Set([defaults.defaultTransport, ...fallbackTransports]);
  const requestedTransport = options.transportOverride?.trim();
  return {
    harness: String(defaults.defaultHarness ?? entry.harness),
    transport: requestedTransport && supportedTransports.has(requestedTransport)
      ? requestedTransport
      : defaults.defaultTransport,
    fallbackTransports,
  };
}

export function createBuiltInHarnessCatalog(): HarnessCatalogEntry[] {
  return BUILT_IN_HARNESS_CATALOG.map((entry) => ({
    ...entry,
    aliases: entry.aliases ? [...entry.aliases] : undefined,
    tags: [...entry.tags],
    support: { ...entry.support },
    install: entry.install ? { ...entry.install, requires: [...(entry.install.requires ?? [])] } : undefined,
    readiness: entry.readiness
      ? {
        ...entry.readiness,
        allOf: entry.readiness.allOf ? [...entry.readiness.allOf] : undefined,
        anyOf: entry.readiness.anyOf ? [...entry.readiness.anyOf] : undefined,
      }
      : undefined,
    launch: entry.launch ? { ...entry.launch, args: [...entry.launch.args] } : undefined,
    resume: entry.resume ? { ...entry.resume } : undefined,
    sessionDefaults: entry.sessionDefaults
      ? {
        ...entry.sessionDefaults,
        fallbackTransports: entry.sessionDefaults.fallbackTransports
          ? [...entry.sessionDefaults.fallbackTransports]
          : undefined,
      }
      : undefined,
    resolveEnv: entry.resolveEnv ? [...entry.resolveEnv] : undefined,
    capabilities: [...entry.capabilities],
    metadata: entry.metadata ? { ...entry.metadata } : undefined,
  }));
}

export function mergeHarnessCatalogEntries(
  baseEntries: HarnessCatalogEntry[],
  overrides: Record<string, HarnessCatalogOverride> = {},
): HarnessCatalogEntry[] {
  const mergedEntries = baseEntries.map((entry) => {
    const override = overrides[entry.name];
    if (!override) return entry;

    return {
      ...entry,
      ...override,
      support: mergeSupport(entry.support, override.support),
      install: mergeInstall(entry.install, override.install),
      readiness: mergeReadiness(entry.readiness, override.readiness),
      launch: mergeLaunch(entry.launch, override.launch),
      sessionDefaults: mergeSessionDefaults(entry.sessionDefaults, override.sessionDefaults),
      resume: override.resume && entry.resume
        ? { ...entry.resume, ...override.resume }
        : entry.resume,
      tags: override.tags ? [...override.tags] : entry.tags,
      capabilities: override.capabilities ? [...override.capabilities] : entry.capabilities,
      resolveEnv: override.resolveEnv ? [...override.resolveEnv] : entry.resolveEnv,
      metadata: {
        ...(entry.metadata ?? {}),
        ...(override.metadata ?? {}),
      },
    };
  });

  for (const [name, override] of Object.entries(overrides)) {
    if (mergedEntries.some((entry) => entry.name === name)) continue;
    if (!override.label || !override.description || !override.harness || !override.tags || !override.capabilities) {
      continue;
    }
    mergedEntries.push({
      name,
      harness: override.harness,
      label: override.label,
      description: override.description,
      homepage: override.homepage,
      tags: [...override.tags],
      featured: override.featured,
      order: override.order,
      support: mergeSupport(DEFAULT_HARNESS_CATALOG_SUPPORT, override.support),
      install: mergeInstall(undefined, override.install),
      readiness: mergeReadiness(undefined, override.readiness),
      launch: mergeLaunch(undefined, override.launch),
      resume: override.resume?.command && override.resume?.sessionFlag
        ? { command: override.resume.command, sessionFlag: override.resume.sessionFlag, cwdFlag: override.resume.cwdFlag }
        : undefined,
      sessionDefaults: mergeSessionDefaults(undefined, override.sessionDefaults),
      resolveEnv: override.resolveEnv ? [...override.resolveEnv] : undefined,
      capabilities: [...override.capabilities],
      metadata: override.metadata ? { ...override.metadata } : undefined,
    });
  }

  return mergedEntries.sort((lhs, rhs) => {
    const lhsFeatured = lhs.featured ? 1 : 0;
    const rhsFeatured = rhs.featured ? 1 : 0;
    if (lhsFeatured !== rhsFeatured) return rhsFeatured - lhsFeatured;
    if (lhsFeatured && rhsFeatured) return (lhs.order ?? 999) - (rhs.order ?? 999);
    return lhs.label.localeCompare(rhs.label);
  });
}

function readinessInputs(options: HarnessCatalogLoadOptions) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const executableExists = options.executableExists ?? ((path: string) => executableFileExists(path, platform));
  const systemDirectories = options.localOnly && !options.whichBinary && platform === "darwin"
    ? (options.systemPathDirectories ?? macSystemPathDirectories)() : [];
  const whichBinary = options.whichBinary ?? ((binary: string) => options.localOnly
    ? localBinaryPath(binary, env, platform, executableExists, systemDirectories)
    : defaultWhichBinary(binary, platform));
  const requirementExists = options.requirementExists ?? defaultRequirementExists;

  return { platform, env, whichBinary, requirementExists, executableExists, systemDirectories };
}

function readinessConfiguration(
  entry: HarnessCatalogEntry,
  installed: boolean,
  env: RuntimeEnv,
  requirementExists: NonNullable<HarnessCatalogLoadOptions["requirementExists"]>,
) {
  const missing: string[] = [];
  const readiness = entry.readiness;

  if (installed && readiness?.allOf) {
    for (const requirement of readiness.allOf) {
      if (!evaluateRequirement(requirement, { env, requirementExists })) {
        missing.push(formatRequirement(requirement));
      }
    }
  }

  if (installed && readiness?.anyOf && readiness.anyOf.length > 0) {
    const anySatisfied = readiness.anyOf.some((requirement) => evaluateRequirement(requirement, { env, requirementExists }));
    if (!anySatisfied) {
      missing.push(`one of: ${readiness.anyOf.map((requirement) => formatRequirement(requirement)).join(", ")}`);
    }
  }

  const configured = installed && missing.length === 0;
  return { missing, configured };
}

/** Pure report projection shared by the sync and async command paths. */
function readinessReport(
  entry: HarnessCatalogEntry,
  binaryPath: string | null,
  installed: boolean,
  configuration: ReturnType<typeof readinessConfiguration>,
  ready: boolean,
  localOnly: boolean | undefined,
  codexInventory: CodexExecutableInventory | null,
  localCodex: { source: string } | null | undefined,
  windowsCodexPath: string | null,
): HarnessReadinessReport {
  const { missing, configured } = configuration;
  const binary = entry.install?.binary;
  const readiness = entry.readiness;
  const unverified = Boolean(configured && readiness?.healthcheckCommand && localOnly);
  let state: HarnessReadinessState;
  let detail: string;

  if (!installed) {
    state = "missing";
    detail = binary
      ? `${entry.label} is not installed yet.`
      : `${entry.label} is not available yet.`;
  } else if (!configured) {
    state = "installed";
    detail = readiness?.notReadyMessage
      ?? `${entry.label} is installed but still needs configuration.`;
  } else if (unverified) {
    state = "configured";
    detail = `${entry.label} is installed. Sign-in isn't checked here; it's confirmed when an agent starts.`;
  } else if (!ready) {
    state = "configured";
    detail = `${entry.label} is configured but its readiness check is failing.`;
  } else {
    state = "ready";
    detail = `${entry.label} is ready for ${supportSummaryText(entry)}.`;
  }

  return {
    state,
    installed,
    configured,
    ready,
    detail,
    missing,
    binaryPath,
    binaryVersion: codexInventory?.selected?.version ?? null,
    binarySource: codexInventory?.selected?.source ?? localCodex?.source ?? (windowsCodexPath ? "path" : null),
    binaryCandidates: codexInventory?.candidates.map((candidate: CodexExecutableCandidate) =>
      codexCandidateReport(candidate, codexInventory.selectedPath)
    ),
    loginCommand: readiness?.loginCommand ?? null,
  };
}

export function evaluateHarnessReadiness(
  entry: HarnessCatalogEntry,
  options: HarnessCatalogLoadOptions = {},
): HarnessReadinessReport {
  const { platform, env, whichBinary, requirementExists, executableExists, systemDirectories } = readinessInputs(options);
  const runCommand = options.runCommand ?? ((command: string) => defaultRunCommand(command, platform));
  const binary = entry.install?.binary;
  const useCustomCodexInventory = usesCustomCodexExecutableInventory(entry.name);
  const codexInventory = useCustomCodexInventory && !options.whichBinary && !options.localOnly
    ? resolveCodexExecutableInventory(env)
    : null;
  // Presence is not execution resolution: onboarding never version-ranks or
  // starts Codex. The task-launch resolver retains its existing policy.
  const localCodex = useCustomCodexInventory && !options.whichBinary && options.localOnly
    ? [...resolveCodexExecutableCandidateInputs(env), ...systemDirectories.map((directory) => ({ path: join(directory, CODEX_EXECUTABLE_BINARY_NAME), source: "path" as const }))].find((candidate) =>
      candidate.source !== "fallback" && candidate.path !== CODEX_EXECUTABLE_BINARY_NAME && executableExists(candidate.path))
    : null;
  const windowsCodexPath = !localCodex && useCustomCodexInventory && !options.whichBinary && options.localOnly && platform === "win32"
    ? localBinaryPath(CODEX_EXECUTABLE_BINARY_NAME, env, platform, executableExists, systemDirectories) : null;
  const binaryPath = codexInventory
    ? (codexInventory.selected && (codexInventory.selected.source !== "fallback" || codexInventory.selected.versionRaw)
      ? codexInventory.selectedPath : null)
    : useCustomCodexInventory && !options.whichBinary && options.localOnly
      ? localCodex?.path ?? windowsCodexPath
      : (binary ? whichBinary(binary) : null);
  const verifyCommand = options.localOnly
    ? undefined
    : platform === "win32"
      ? entry.install?.verifyWin ?? entry.install?.verify
      : entry.install?.verify;
  const verifiedInstall = verifyCommand ? runCommand(verifyCommand) : null;
  const installed = binary
    ? Boolean(binaryPath || verifiedInstall)
    : verifiedInstall ?? true;

  const configuration = readinessConfiguration(entry, installed, env, requirementExists);
  const { configured } = configuration;
  const readiness = entry.readiness;
  const healthcheckPassed = configured && readiness?.healthcheckCommand
    ? (options.localOnly ? false : runCommand(readiness.healthcheckCommand))
    : configured;
  const ready = configured && healthcheckPassed;

  return readinessReport(entry, binaryPath, installed, configuration, ready, options.localOnly, codexInventory, localCodex, windowsCodexPath);
}

function execCatalogFile(
  command: string, args: string[], env: RuntimeEnv, capture: boolean, signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", capture ? "pipe" : "ignore", "ignore"], signal });
    const chunks: Buffer[] = [];
    let failed = false;
    let size = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // Preserve the sync lookup's default stdout budget, not a new cap.
      if (size > 1024 * 1024) { failed = true; child.kill(); }
      else chunks.push(chunk);
    });
    child.once("error", () => { failed = true; });
    child.once("close", (code) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      resolve(failed || code !== 0 ? null : Buffer.concat(chunks).toString("utf8"));
    });
  });
}

export async function evaluateHarnessReadinessAsync(
  entry: HarnessCatalogEntry,
  options: HarnessCatalogAsyncLoadOptions = {},
): Promise<HarnessReadinessReport> {
  return evaluateReadinessAsync(entry, { ...options, env: { ...(options.env ?? process.env) } }, { ...process.env });
}

async function evaluateReadinessAsync(
  entry: HarnessCatalogEntry,
  options: HarnessCatalogAsyncLoadOptions,
  commandEnv: RuntimeEnv,
): Promise<HarnessReadinessReport> {
  const signal = options.signal;
  signal?.throwIfAborted();
  entry = structuredClone(entry);
  const env = options.env!;
  const platform = options.platform ?? process.platform;
  // Prepare filesystem callbacks only; never call the sync lookup closure.
  const inputs = readinessInputs({ ...options, env, whichBinary: options.whichBinary ? () => null : undefined, runCommand: undefined });
  const { executableExists, requirementExists } = inputs;
  const systemDirectories = options.localOnly && !options.whichBinary ? inputs.systemDirectories : [];
  const whichBinary = options.whichBinary ?? (async (binary: string) => {
    if (options.localOnly) return localBinaryPath(binary, env, platform, executableExists, systemDirectories);
    const raw = await execCatalogFile(platform === "win32" ? "where" : "sh",
      platform === "win32" ? [binary] : ["-lc", `command -v ${JSON.stringify(binary)}`], commandEnv, true, signal);
    return raw?.trim().split(/\r?\n/).find(Boolean) ?? null;
  });
  const runCommand = options.runCommand ?? (async (command: string) =>
    (await execCatalogFile(platform === "win32" ? "cmd.exe" : "sh",
      platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command], commandEnv, false, signal)) !== null);
  const useCustomCodexInventory = usesCustomCodexExecutableInventory(entry.name);
  const codexInventory = useCustomCodexInventory && !options.whichBinary && !options.localOnly
    ? await resolveCodexExecutableInventoryAsync(env, { signal }) : null;
  signal?.throwIfAborted();
  const localCodex = useCustomCodexInventory && !options.whichBinary && options.localOnly
    ? [...resolveCodexExecutableCandidateInputs(env), ...systemDirectories.map((directory) => ({ path: join(directory, CODEX_EXECUTABLE_BINARY_NAME), source: "path" as const }))].find((candidate) =>
      candidate.source !== "fallback" && candidate.path !== CODEX_EXECUTABLE_BINARY_NAME && executableExists(candidate.path)) : null;
  const windowsCodexPath = !localCodex && useCustomCodexInventory && !options.whichBinary && options.localOnly && platform === "win32"
    ? localBinaryPath(CODEX_EXECUTABLE_BINARY_NAME, env, platform, executableExists, systemDirectories) : null;
  const binary = entry.install?.binary;
  const binaryPath = codexInventory
    ? (codexInventory.selected && (codexInventory.selected.source !== "fallback" || codexInventory.selected.versionRaw)
      ? codexInventory.selectedPath : null)
    : useCustomCodexInventory && !options.whichBinary && options.localOnly
      ? localCodex?.path ?? windowsCodexPath : (binary ? await whichBinary(binary, { signal }) : null);
  signal?.throwIfAborted();
  const verifyCommand = options.localOnly ? undefined
    : platform === "win32" ? entry.install?.verifyWin ?? entry.install?.verify : entry.install?.verify;
  const verifiedInstall = verifyCommand ? await runCommand(verifyCommand, { signal }) : null;
  signal?.throwIfAborted();
  const installed = binary ? Boolean(binaryPath || verifiedInstall) : verifiedInstall ?? true;
  const configuration = readinessConfiguration(entry, installed, env, requirementExists);
  const ready = configuration.configured && entry.readiness?.healthcheckCommand
    ? (options.localOnly ? false : await runCommand(entry.readiness.healthcheckCommand, { signal }))
    : configuration.configured;
  signal?.throwIfAborted();
  return readinessReport(entry, binaryPath, installed, configuration, ready, options.localOnly, codexInventory, localCodex, windowsCodexPath);
}

export async function readHarnessCatalogOverrides(
  overridePath = resolveOpenScoutSupportPaths().harnessCatalogPath,
): Promise<Record<string, HarnessCatalogOverride>> {
  try {
    const raw = JSON.parse(await readFile(overridePath, "utf8")) as HarnessCatalogOverrideRecord;
    return raw.entries ?? {};
  } catch {
    return {};
  }
}

export async function writeHarnessCatalogOverrides(
  overrides: Record<string, HarnessCatalogOverride>,
  overridePath = resolveOpenScoutSupportPaths().harnessCatalogPath,
): Promise<void> {
  await mkdir(dirname(overridePath), { recursive: true });
  const payload: HarnessCatalogOverrideRecord = {
    version: HARNESS_CATALOG_VERSION,
    entries: overrides,
    updatedAt: new Date().toISOString(),
  };
  await writeFile(overridePath, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

export async function ensureHarnessCatalogOverrideFile(
  overridePath = resolveOpenScoutSupportPaths().harnessCatalogPath,
): Promise<void> {
  if (existsSync(overridePath)) return;
  await writeHarnessCatalogOverrides({}, overridePath);
}

export function loadHarnessCatalogSnapshot(options?: HarnessCatalogLoadOptions): Promise<HarnessCatalogSnapshot>;
export function loadHarnessCatalogSnapshot(options?: HarnessCatalogAsyncLoadOptions): Promise<HarnessCatalogSnapshot>;
export async function loadHarnessCatalogSnapshot(
  options: HarnessCatalogAsyncLoadOptions = {},
): Promise<HarnessCatalogSnapshot> {
  const commandEnv = { ...process.env };
  options = { ...options, env: { ...(options.env ?? process.env) } };
  options.signal?.throwIfAborted();
  const overrides = await readHarnessCatalogOverrides(options.overridePath);
  options.signal?.throwIfAborted();
  const merged = mergeHarnessCatalogEntries(createBuiltInHarnessCatalog(), overrides);
  const entries: ResolvedHarnessCatalogEntry[] = await Promise.all(
    merged.map(async (entry) => ({
      ...entry,
      source: overrides[entry.name] ? ("local" as const) : ("builtin" as const),
      readinessReport: await evaluateReadinessAsync(entry, options, commandEnv),
    })),
  );
  return {
    version: HARNESS_CATALOG_VERSION,
    generatedAt: (options.now ?? Date.now)(),
    entries,
  };
}
