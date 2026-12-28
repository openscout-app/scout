import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { OPENSCOUT_PORTS } from "./local-config.js";
import type { RuntimeEnv } from "./portable-types.js";
import {
  assertTestIsolatedUserData,
  resolveOpenScoutHomeForEnv,
  resolveOpenScoutStateDirectory,
} from "./support-paths.js";

export type LayeredConfigLayer =
  | "flag"
  | "env"
  | "project-local"
  | "project"
  | "global"
  | "default";

export const LAYERED_CONFIG_PRECEDENCE: readonly LayeredConfigLayer[] = [
  "flag",
  "env",
  "project-local",
  "project",
  "global",
  "default",
] as const;

export type LayeredConfigKeyScope = "project" | "host";

export type LayeredConfigKeySpec = {
  key: string;
  scope: LayeredConfigKeyScope;
  executesCode?: boolean;
  sensitive?: boolean;
  defaultValue?: unknown;
  envVars?: readonly string[];
  parseEnv?: (raw: string) => { ok: true; value: unknown } | { ok: false; error: string };
  description: string;
};

function parsePortEnv(raw: string): { ok: true; value: number } | { ok: false; error: string } {
  if (!/^\d+$/.test(raw)) {
    return { ok: false, error: `expected integer port, got ${JSON.stringify(raw)}` };
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return { ok: false, error: `port out of range (1-65535): ${raw}` };
  }
  return { ok: true, value: parsed };
}

export const LAYERED_CONFIG_SCHEMA: readonly LayeredConfigKeySpec[] = [
  // Host-only keys: never permitted in project or project-local layers.
  {
    key: "relayUrl",
    scope: "host",
    envVars: ["OPENSCOUT_RELAY_URL"],
    description: "Host cloud relay URL.",
  },
  {
    key: "rendezvousUrl",
    scope: "host",
    envVars: ["OPENSCOUT_RENDEZVOUS_URL"],
    description: "Host mesh rendezvous URL.",
  },
  {
    key: "supportDirectory",
    scope: "host",
    envVars: ["OPENSCOUT_SUPPORT_DIRECTORY", "OPENSCOUT_STATE_DIR"],
    description: "Host Scout state and support directory.",
  },
  {
    key: "brokerHost",
    scope: "host",
    defaultValue: "127.0.0.1",
    envVars: ["OPENSCOUT_BROKER_HOST", "OPENSCOUT_HOST"],
    description: "Host broker listen hostname.",
  },
  {
    key: "brokerPort",
    scope: "host",
    defaultValue: OPENSCOUT_PORTS.broker,
    envVars: ["OPENSCOUT_BROKER_PORT"],
    parseEnv: parsePortEnv,
    description: "Host broker listen port.",
  },
  {
    key: "bindAddress",
    scope: "host",
    envVars: ["OPENSCOUT_BIND_ADDRESS"],
    description: "Host network bind address.",
  },
  {
    key: "nodeIdentity",
    scope: "host",
    description: "Host cryptographic node identity configuration.",
  },
  {
    key: "account",
    scope: "host",
    description: "Host Scout account configuration.",
  },
  {
    key: "meshTrust",
    scope: "host",
    description: "Host mesh trust and peer enrollment rules.",
  },
  {
    key: "extensions",
    scope: "host",
    description: "Host-installed extension configuration.",
  },
  {
    key: "tokens",
    scope: "host",
    sensitive: true,
    description: "Host-local token references.",
  },
  {
    key: "credentials",
    scope: "host",
    sensitive: true,
    description: "Host-local credential references.",
  },
  {
    key: "lifecycle",
    scope: "host",
    defaultValue: {
      inactivityHours: 24,
      reviewStaleDays: 7,
      retentionDays: 7,
    },
    description: "Host runtime active-field lifecycle and retention thresholds.",
  },

  // Project-safe keys: permitted in global, project, project-local, env, and flag layers.
  {
    key: "defaultHarness",
    scope: "project",
    defaultValue: "claude",
    envVars: ["OPENSCOUT_DEFAULT_HARNESS", "SCOUT_DEFAULT_HARNESS"],
    description: "Default coding-agent harness for launches.",
  },
  {
    key: "defaultProfile",
    scope: "project",
    envVars: ["OPENSCOUT_DEFAULT_PROFILE", "SCOUT_DEFAULT_PROFILE"],
    description: "Default launch profile name.",
  },
  {
    key: "defaultModel",
    scope: "project",
    envVars: ["OPENSCOUT_DEFAULT_MODEL", "SCOUT_DEFAULT_MODEL"],
    description: "Default model identifier.",
  },
  {
    key: "mcpProfile",
    scope: "project",
    defaultValue: "default",
    envVars: ["OPENSCOUT_MCP_PROFILE", "SCOUT_MCP_PROFILE"],
    description: "Default MCP tool exposure profile.",
  },
  {
    key: "routing",
    scope: "project",
    description: "Project-level routing preferences.",
  },
  {
    key: "policy",
    scope: "project",
    description: "Project-level agent policy preferences.",
  },
  {
    key: "crew",
    scope: "project",
    description: "Project-level crew defaults and presets.",
  },
  {
    key: "hooks",
    scope: "project",
    executesCode: true,
    description: "Hook commands executed on lifecycle events (requires project trust approval).",
  },
  {
    key: "mcpServers",
    scope: "project",
    executesCode: true,
    description: "Project MCP server definitions (requires project trust approval).",
  },
  {
    key: "launchArgs",
    scope: "project",
    executesCode: true,
    description: "Additional harness launch arguments (requires project trust approval).",
  },
] as const;

const SCHEMA_BY_KEY = new Map<string, LayeredConfigKeySpec>(
  LAYERED_CONFIG_SCHEMA.map((spec) => [spec.key, spec]),
);

export const HOST_ONLY_CONFIG_KEYS: readonly string[] = LAYERED_CONFIG_SCHEMA
  .filter((spec) => spec.scope === "host")
  .map((spec) => spec.key);

export const PROJECT_ALLOWED_CONFIG_KEYS: readonly string[] = LAYERED_CONFIG_SCHEMA
  .filter((spec) => spec.scope === "project")
  .map((spec) => spec.key);

export const CODE_EXECUTING_CONFIG_KEYS: readonly string[] = LAYERED_CONFIG_SCHEMA
  .filter((spec) => spec.executesCode === true)
  .map((spec) => spec.key);

export type LayeredConfigIssueCode =
  | "config.invalid"
  | "config.project-disallowed-key"
  | "config.untrusted-definition"
  | "config.secret-in-project"
  | "config.symlink-rejected";

export type LayeredConfigIssue = {
  code: LayeredConfigIssueCode;
  severity: "error" | "warning";
  layer: LayeredConfigLayer;
  file: string | null;
  key?: string;
  sha256?: string;
  trusted?: false;
  message: string;
};

export type LayeredConfigProvenanceEntry = {
  value: unknown;
  layer: LayeredConfigLayer;
  file: string | null;
  envVar?: string;
  trusted?: boolean;
};

export type LayeredConfigFiles = {
  global: string | null;
  globalLegacy: string | null;
  project: string | null;
  projectLocal: string | null;
  trust: string;
};

export type LayeredConfigResult = {
  effective: Record<string, unknown>;
  provenance: Record<string, LayeredConfigProvenanceEntry>;
  issues: LayeredConfigIssue[];
  projectRoot: string | null;
  files: LayeredConfigFiles;
};

export type LoadLayeredConfigOptions = {
  currentDirectory?: string;
  projectRoot?: string | null;
  env?: RuntimeEnv;
  flags?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  globalPath?: string;
  legacyGlobalPath?: string;
  trustPath?: string;
};

export const PROJECT_CONFIG_TRUST_VERSION = 1;

export type ProjectConfigTrustEntry = {
  projectRoot: string;
  file: string;
  sha256: string;
  approvedAt: string;
  approvedBy?: string;
};

export type ProjectConfigTrustStore = {
  version: typeof PROJECT_CONFIG_TRUST_VERSION;
  entries: ProjectConfigTrustEntry[];
};

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type SecretPattern = {
  label: string;
  pattern: RegExp;
};

const SECRET_PATTERNS: readonly SecretPattern[] = [
  { label: "private key PEM block", pattern: /-----BEGIN(?:\s+[A-Z0-9]+)*\s+PRIVATE KEY-----/ },
  { label: "Bearer token", pattern: /\bBearer\s+\S{4,}/i },
  { label: "API key (sk-)", pattern: /(?:^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{6,}/ },
  { label: "GitHub token", pattern: /(?:^|[^A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})/ },
  { label: "OpenScout MCP token", pattern: /(?:^|[^A-Za-z0-9_-])osmcp_[A-Za-z0-9_-]{4,}/ },
  { label: "OpenScout mesh bridge token", pattern: /(?:^|[^A-Za-z0-9_-])osmb_[A-Za-z0-9_-]{4,}/ },
  { label: "OpenScout dist token", pattern: /(?:^|[^A-Za-z0-9_-])osdist_[A-Za-z0-9_-]{4,}/ },
  { label: "webhook signing secret", pattern: /(?:^|[^A-Za-z0-9_-])whsec_[A-Za-z0-9_-]{4,}/ },
  { label: "hosted chat member token", pattern: /(?:^|[^A-Za-z0-9_-])hm_[A-Za-z0-9_-]{4,}/ },
  { label: "hosted chat invitation token", pattern: /(?:^|[^A-Za-z0-9_-])hi_[A-Za-z0-9_-]{4,}/ },
];

export function detectSecretLikeValue(value: string): string | null {
  for (const entry of SECRET_PATTERNS) {
    if (entry.pattern.test(value)) {
      return entry.label;
    }
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
      out[key] = cloneValue(entry);
    }
    return out as T;
  }
  return value;
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

export function resolveGlobalSettingsPath(env?: RuntimeEnv): string {
  const home = resolveOpenScoutHomeForEnv(env ?? process.env);
  return join(home, "settings.json");
}

export function resolveLegacyGlobalSettingsPath(env?: RuntimeEnv): string {
  const stateDir = resolveOpenScoutStateDirectory(env ?? process.env);
  return join(stateDir, "settings.json");
}

export function resolveProjectSettingsPath(projectRoot: string): string {
  return join(resolve(projectRoot), ".openscout", "settings.json");
}

export function resolveProjectLocalSettingsPath(projectRoot: string): string {
  return join(resolve(projectRoot), ".openscout", "settings.local.json");
}

export function resolveProjectConfigTrustPath(env?: RuntimeEnv): string {
  const stateDir = resolveOpenScoutStateDirectory(env ?? process.env);
  return join(stateDir, "project-trust.json");
}

/**
 * Walk upward from `startDirectory` to find the nearest project root owning
 * `.openscout` or `.git`. Skips the global OpenScout home directory so
 * `~/.openscout` is never treated as a project layer when running outside a repo.
 */
export function findLayeredConfigProjectRoot(
  startDirectory: string,
  options: { env?: RuntimeEnv; excludeOpenScoutDir?: string } = {},
): string | null {
  let current = resolve(startDirectory);
  let gitCandidate: string | null = null;
  const globalHomeDir = resolve(
    options.excludeOpenScoutDir ?? resolveOpenScoutHomeForEnv(options.env ?? process.env),
  );

  while (true) {
    const dotOpenScout = join(current, ".openscout");
    if (resolve(dotOpenScout) !== globalHomeDir && lstatOrNull(dotOpenScout)) {
      return current;
    }
    if (!gitCandidate && lstatOrNull(join(current, ".git"))) {
      gitCandidate = current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return gitCandidate;
    }
    current = parent;
  }
}

export function hashProjectConfigFile(filePath: string): string {
  const resolvedPath = resolve(filePath);
  const stat = lstatOrNull(resolvedPath);
  if (!stat) {
    throw new Error(`Project config file does not exist: ${resolvedPath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to hash symlinked project config file: ${resolvedPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Expected regular file at project config path: ${resolvedPath}`);
  }
  const bytes = readFileSync(resolvedPath);
  return createHash("sha256").update(bytes).digest("hex");
}

function emptyTrustStore(): ProjectConfigTrustStore {
  return { version: PROJECT_CONFIG_TRUST_VERSION, entries: [] };
}

export function readProjectConfigTrustStore(options: {
  env?: RuntimeEnv;
  trustPath?: string;
} = {}): {
  path: string;
  store: ProjectConfigTrustStore;
  issues: LayeredConfigIssue[];
} {
  const path = resolve(options.trustPath ?? resolveProjectConfigTrustPath(options.env));
  const issues: LayeredConfigIssue[] = [];
  const stat = lstatOrNull(path);
  if (!stat) {
    return { path, store: emptyTrustStore(), issues };
  }
  if (stat.isSymbolicLink()) {
    issues.push({
      code: "config.symlink-rejected",
      severity: "error",
      layer: "global",
      file: path,
      message: `Refusing to read symlinked project trust store ${path}.`,
    });
    return { path, store: emptyTrustStore(), issues };
  }
  if (!stat.isFile()) {
    issues.push({
      code: "config.invalid",
      severity: "error",
      layer: "global",
      file: path,
      message: `Expected regular file for project trust store at ${path}.`,
    });
    return { path, store: emptyTrustStore(), issues };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    issues.push({
      code: "config.invalid",
      severity: "error",
      layer: "global",
      file: path,
      message: `Malformed JSON in project trust store ${path}: ${error instanceof Error ? error.message : String(error)}`,
    });
    return { path, store: emptyTrustStore(), issues };
  }

  if (!isPlainObject(raw) || !Array.isArray(raw.entries)) {
    issues.push({
      code: "config.invalid",
      severity: "error",
      layer: "global",
      file: path,
      message: `Invalid project trust store schema in ${path}.`,
    });
    return { path, store: emptyTrustStore(), issues };
  }

  const entries: ProjectConfigTrustEntry[] = [];
  for (const item of raw.entries) {
    if (!isPlainObject(item)) continue;
    if (
      typeof item.projectRoot !== "string"
      || !item.projectRoot.trim()
      || typeof item.sha256 !== "string"
      || !/^[a-f0-9]{64}$/i.test(item.sha256.trim())
    ) {
      continue;
    }
    entries.push({
      projectRoot: resolve(item.projectRoot),
      file: typeof item.file === "string" && item.file.trim() ? resolve(item.file) : "",
      sha256: item.sha256.trim().toLowerCase(),
      approvedAt: typeof item.approvedAt === "string" ? item.approvedAt : "",
      ...(typeof item.approvedBy === "string" && item.approvedBy.trim() ? { approvedBy: item.approvedBy.trim() } : {}),
    });
  }

  return {
    path,
    store: { version: PROJECT_CONFIG_TRUST_VERSION, entries },
    issues,
  };
}

function matchesTrustStore(
  store: ProjectConfigTrustStore,
  projectRoot: string,
  sha256: string,
  filePath?: string,
): boolean {
  const normalizedRoot = resolve(projectRoot);
  const normalizedSha = sha256.trim().toLowerCase();
  const normalizedFile = filePath ? resolve(filePath) : "";
  return store.entries.some((entry) => {
    if (resolve(entry.projectRoot) !== normalizedRoot) return false;
    if (entry.sha256.toLowerCase() !== normalizedSha) return false;
    if (entry.file && normalizedFile && resolve(entry.file) !== normalizedFile) return false;
    return true;
  });
}

export function isProjectConfigTrusted(input: {
  projectRoot: string;
  filePath?: string;
  sha256?: string;
  env?: RuntimeEnv;
  trustPath?: string;
}): boolean {
  let sha256 = input.sha256?.trim().toLowerCase();
  if (!sha256) {
    if (!input.filePath) return false;
    try {
      sha256 = hashProjectConfigFile(input.filePath);
    } catch {
      return false;
    }
  }
  const { store } = readProjectConfigTrustStore({
    env: input.env,
    trustPath: input.trustPath,
  });
  return matchesTrustStore(store, input.projectRoot, sha256, input.filePath);
}

export function recordProjectConfigTrust(input: {
  projectRoot: string;
  filePath?: string;
  sha256?: string;
  approvedBy?: string;
  env?: RuntimeEnv;
  trustPath?: string;
}): ProjectConfigTrustEntry {
  const hasExplicitIsolation = Boolean(
    input.trustPath
    || input.env?.OPENSCOUT_STATE_DIR?.trim()
    || input.env?.OPENSCOUT_SUPPORT_DIRECTORY?.trim()
    || input.env?.OPENSCOUT_HOME?.trim()
    || input.env?.SCOUT_HOME?.trim(),
  );
  if (!hasExplicitIsolation) {
    assertTestIsolatedUserData("write project config trust approvals", "OPENSCOUT_SUPPORT_DIRECTORY");
  }

  const trustPath = resolve(input.trustPath ?? resolveProjectConfigTrustPath(input.env));
  const existingStat = lstatOrNull(trustPath);
  if (existingStat?.isSymbolicLink()) {
    throw new Error(`Refusing to write through symlinked project trust store: ${trustPath}`);
  }

  const normalizedRoot = resolve(input.projectRoot);
  const normalizedFile = input.filePath ? resolve(input.filePath) : "";
  const sha256 = (input.sha256?.trim() || (normalizedFile ? hashProjectConfigFile(normalizedFile) : "")).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("A valid 64-character hex sha256 digest or readable filePath is required to record project config trust.");
  }

  const { store } = readProjectConfigTrustStore({ env: input.env, trustPath });
  const entry: ProjectConfigTrustEntry = {
    projectRoot: normalizedRoot,
    file: normalizedFile,
    sha256,
    approvedAt: new Date().toISOString(),
    ...(input.approvedBy?.trim() ? { approvedBy: input.approvedBy.trim() } : {}),
  };

  const remaining = store.entries.filter((existing) => {
    if (resolve(existing.projectRoot) !== normalizedRoot) return true;
    if (normalizedFile && existing.file) {
      return resolve(existing.file) !== normalizedFile;
    }
    if (!normalizedFile && !existing.file) {
      return false;
    }
    return true;
  });

  const nextStore: ProjectConfigTrustStore = {
    version: PROJECT_CONFIG_TRUST_VERSION,
    entries: [...remaining, entry],
  };

  mkdirSync(dirname(trustPath), { recursive: true });
  const tmpPath = `${trustPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(nextStore, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, trustPath);
  return entry;
}

export function revokeProjectConfigTrust(input: {
  projectRoot: string;
  filePath?: string;
  env?: RuntimeEnv;
  trustPath?: string;
}): boolean {
  const hasExplicitIsolation = Boolean(
    input.trustPath
    || input.env?.OPENSCOUT_STATE_DIR?.trim()
    || input.env?.OPENSCOUT_SUPPORT_DIRECTORY?.trim()
    || input.env?.OPENSCOUT_HOME?.trim()
    || input.env?.SCOUT_HOME?.trim(),
  );
  if (!hasExplicitIsolation) {
    assertTestIsolatedUserData("revoke project config trust approvals", "OPENSCOUT_SUPPORT_DIRECTORY");
  }

  const trustPath = resolve(input.trustPath ?? resolveProjectConfigTrustPath(input.env));
  const existingStat = lstatOrNull(trustPath);
  if (!existingStat) return false;
  if (existingStat.isSymbolicLink()) {
    throw new Error(`Refusing to modify symlinked project trust store: ${trustPath}`);
  }

  const normalizedRoot = resolve(input.projectRoot);
  const normalizedFile = input.filePath ? resolve(input.filePath) : "";
  const { store } = readProjectConfigTrustStore({ env: input.env, trustPath });
  const remaining = store.entries.filter((entry) => {
    if (resolve(entry.projectRoot) !== normalizedRoot) return true;
    if (normalizedFile) {
      return !entry.file || resolve(entry.file) !== normalizedFile;
    }
    return false;
  });
  if (remaining.length === store.entries.length) {
    return false;
  }

  const nextStore: ProjectConfigTrustStore = {
    version: PROJECT_CONFIG_TRUST_VERSION,
    entries: remaining,
  };
  const tmpPath = `${trustPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(nextStore, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, trustPath);
  return true;
}

type ReadSettingsResult =
  | {
      status: "missing";
      issues: LayeredConfigIssue[];
    }
  | {
      status: "rejected";
      issues: LayeredConfigIssue[];
    }
  | {
      status: "ok";
      data: Record<string, unknown>;
      sha256: string;
      issues: LayeredConfigIssue[];
    };

function readSettingsObjectSafe(
  filePath: string,
  layer: LayeredConfigLayer,
): ReadSettingsResult {
  const stat = lstatOrNull(filePath);
  if (!stat) {
    return { status: "missing", issues: [] };
  }
  if (stat.isSymbolicLink()) {
    return {
      status: "rejected",
      issues: [{
        code: "config.symlink-rejected",
        severity: "error",
        layer,
        file: filePath,
        message: `Refusing to read symlinked config file ${filePath}.`,
      }],
    };
  }
  if (!stat.isFile()) {
    return {
      status: "rejected",
      issues: [{
        code: "config.invalid",
        severity: "error",
        layer,
        file: filePath,
        message: `Expected a regular JSON file at ${filePath}.`,
      }],
    };
  }

  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(filePath);
  } catch (error) {
    return {
      status: "rejected",
      issues: [{
        code: "config.invalid",
        severity: "error",
        layer,
        file: filePath,
        message: `Unable to read config file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      }],
    };
  }

  const sha256 = createHash("sha256").update(rawBytes).digest("hex");

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch (error) {
    return {
      status: "rejected",
      issues: [{
        code: "config.invalid",
        severity: "error",
        layer,
        file: filePath,
        message: `Malformed JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      }],
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      status: "rejected",
      issues: [{
        code: "config.invalid",
        severity: "error",
        layer,
        file: filePath,
        message: `Expected a top-level JSON object in ${filePath}.`,
      }],
    };
  }

  return { status: "ok", data: parsed, sha256, issues: [] };
}

function scanValueForSecrets(
  value: unknown,
  keyPath: string,
  layer: "project" | "project-local",
  filePath: string,
  issues: LayeredConfigIssue[],
): { hasSecret: boolean; sanitized: unknown } {
  if (typeof value === "string") {
    const matched = detectSecretLikeValue(value);
    if (matched) {
      issues.push({
        code: "config.secret-in-project",
        severity: "error",
        layer,
        file: filePath,
        key: keyPath,
        message: `Dropped secret-looking value (${matched}) at "${keyPath}" in ${filePath}; store secrets in host keychain or environment variables instead.`,
      });
      return { hasSecret: true, sanitized: undefined };
    }
    return { hasSecret: false, sanitized: value };
  }

  if (Array.isArray(value)) {
    let anySecret = false;
    const next: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const element = value[i];
      const child = scanValueForSecrets(element, `${keyPath}[${i}]`, layer, filePath, issues);
      if (child.hasSecret) {
        anySecret = true;
      } else {
        next.push(child.sanitized);
      }
    }
    // If a primitive string element inside an array looked like a secret, drop
    // the entire array so partial flags (e.g. ["--token"]) are not left behind.
    if (anySecret && value.some((item) => typeof item === "string")) {
      return { hasSecret: true, sanitized: undefined };
    }
    return { hasSecret: false, sanitized: next };
  }

  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    let keptAny = false;
    let sawAny = false;
    for (const [childKey, childValue] of Object.entries(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(childKey)) continue;
      sawAny = true;
      const childPath = `${keyPath}.${childKey}`;
      const child = scanValueForSecrets(childValue, childPath, layer, filePath, issues);
      if (!child.hasSecret) {
        out[childKey] = child.sanitized;
        keptAny = true;
      }
    }
    if (sawAny && !keptAny) {
      return { hasSecret: true, sanitized: undefined };
    }
    return { hasSecret: false, sanitized: out };
  }

  return { hasSecret: false, sanitized: value };
}

function recordLeafProvenance(
  provenance: Record<string, LayeredConfigProvenanceEntry>,
  prefix: string,
  value: unknown,
  meta: Omit<LayeredConfigProvenanceEntry, "value">,
): void {
  if (isPlainObject(value)) {
    for (const [childKey, childVal] of Object.entries(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(childKey)) continue;
      recordLeafProvenance(provenance, `${prefix}.${childKey}`, childVal, meta);
    }
    return;
  }
  provenance[prefix] = {
    value: cloneValue(value),
    ...meta,
  };
}

function clearNestedProvenance(
  provenance: Record<string, LayeredConfigProvenanceEntry>,
  prefix: string,
): void {
  const dotPrefix = `${prefix}.`;
  for (const key of Object.keys(provenance)) {
    if (key.startsWith(dotPrefix)) {
      delete provenance[key];
    }
  }
}

function mergeKeyIntoEffective(
  effective: Record<string, unknown>,
  provenance: Record<string, LayeredConfigProvenanceEntry>,
  key: string,
  incoming: unknown,
  meta: Omit<LayeredConfigProvenanceEntry, "value">,
): void {
  if (FORBIDDEN_OBJECT_KEYS.has(key) || incoming === undefined) return;
  const existing = effective[key];

  if (isPlainObject(existing) && isPlainObject(incoming)) {
    const merged = deepMergeObjects(existing, incoming, key, provenance, meta);
    effective[key] = merged;
    provenance[key] = {
      value: cloneValue(merged),
      ...meta,
    };
    return;
  }

  const cloned = cloneValue(incoming);
  effective[key] = cloned;
  clearNestedProvenance(provenance, key);
  provenance[key] = {
    value: cloneValue(cloned),
    ...meta,
  };
  if (isPlainObject(cloned)) {
    recordLeafProvenance(provenance, key, cloned, meta);
  }
}

function deepMergeObjects(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
  prefix: string,
  provenance: Record<string, LayeredConfigProvenanceEntry>,
  meta: Omit<LayeredConfigProvenanceEntry, "value">,
): Record<string, unknown> {
  const out: Record<string, unknown> = cloneValue(base);
  for (const [childKey, childIncoming] of Object.entries(overlay)) {
    if (FORBIDDEN_OBJECT_KEYS.has(childKey) || childIncoming === undefined) continue;
    const fullKey = `${prefix}.${childKey}`;
    const childExisting = out[childKey];
    if (isPlainObject(childExisting) && isPlainObject(childIncoming)) {
      out[childKey] = deepMergeObjects(childExisting, childIncoming, fullKey, provenance, meta);
    } else {
      const cloned = cloneValue(childIncoming);
      out[childKey] = cloned;
      clearNestedProvenance(provenance, fullKey);
      if (isPlainObject(cloned)) {
        recordLeafProvenance(provenance, fullKey, cloned, meta);
      } else {
        provenance[fullKey] = {
          value: cloneValue(cloned),
          ...meta,
        };
      }
    }
  }
  return out;
}

function extractGlobalLayerEntries(
  raw: Record<string, unknown>,
  isLegacyStateFile: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || key === "$schema" || key === "version") continue;
    if (SCHEMA_BY_KEY.has(key)) {
      out[key] = value;
    } else if (!isLegacyStateFile) {
      // Preserve explicit custom keys authored in ~/.openscout/settings.json,
      // while avoiding leaking legacy runtime-only fields (such as bridge tokens)
      // when falling back to ~/.openscout/state/settings.json.
      out[key] = value;
    }
  }
  if (
    isLegacyStateFile
    && out.defaultHarness === undefined
    && isPlainObject(raw.agents)
    && typeof raw.agents.defaultHarness === "string"
    && raw.agents.defaultHarness.trim()
  ) {
    out.defaultHarness = raw.agents.defaultHarness.trim();
  }
  return out;
}

function checkDirectorySafe(
  dirPath: string,
  layer: LayeredConfigLayer,
  issues: LayeredConfigIssue[],
): "missing" | "ok" | "rejected" {
  const stat = lstatOrNull(dirPath);
  if (!stat) return "missing";
  if (stat.isSymbolicLink()) {
    issues.push({
      code: "config.symlink-rejected",
      severity: "error",
      layer,
      file: dirPath,
      message: `Refusing to read symlinked config directory ${dirPath}.`,
    });
    return "rejected";
  }
  if (!stat.isDirectory()) {
    issues.push({
      code: "config.invalid",
      severity: "error",
      layer,
      file: dirPath,
      message: `Expected a directory at ${dirPath}.`,
    });
    return "rejected";
  }
  return "ok";
}

function applyProjectLayer(input: {
  filePath: string;
  layer: "project" | "project-local";
  projectRoot: string;
  trustStore: ProjectConfigTrustStore;
  effective: Record<string, unknown>;
  provenance: Record<string, LayeredConfigProvenanceEntry>;
  issues: LayeredConfigIssue[];
}): boolean {
  const read = readSettingsObjectSafe(input.filePath, input.layer);
  input.issues.push(...read.issues);
  if (read.status !== "ok") {
    return read.status === "rejected";
  }

  const trustedFile = matchesTrustStore(input.trustStore, input.projectRoot, read.sha256, input.filePath);

  for (const [key, rawValue] of Object.entries(read.data)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || key === "$schema") continue;

    const spec = SCHEMA_BY_KEY.get(key);
    if (!spec || spec.scope !== "project") {
      input.issues.push({
        code: "config.project-disallowed-key",
        severity: "error",
        layer: input.layer,
        file: input.filePath,
        key,
        message: spec?.scope === "host"
          ? `Host-only setting "${key}" is not allowed in ${input.layer} config (${input.filePath}) and was dropped.`
          : `Unrecognized setting "${key}" is not allowlisted for ${input.layer} config (${input.filePath}) and was dropped.`,
      });
      // Still scan dropped host-only values for accidental secrets without printing the value.
      scanValueForSecrets(rawValue, key, input.layer, input.filePath, input.issues);
      continue;
    }

    const scanned = scanValueForSecrets(rawValue, key, input.layer, input.filePath, input.issues);
    if (scanned.hasSecret) {
      continue;
    }

    if (spec.executesCode) {
      if (!trustedFile) {
        input.issues.push({
          code: "config.untrusted-definition",
          severity: "warning",
          layer: input.layer,
          file: input.filePath,
          key,
          sha256: read.sha256,
          trusted: false,
          message: `Code-executing setting "${key}" in ${input.filePath} (sha256:${read.sha256.slice(0, 12)}) stays inert until explicitly approved in project-trust.json.`,
        });
        continue;
      }
      mergeKeyIntoEffective(input.effective, input.provenance, key, scanned.sanitized, {
        layer: input.layer,
        file: input.filePath,
        trusted: true,
      });
      continue;
    }

    mergeKeyIntoEffective(input.effective, input.provenance, key, scanned.sanitized, {
      layer: input.layer,
      file: input.filePath,
    });
  }

  return true;
}

export function loadLayeredConfig(options: LoadLayeredConfigOptions = {}): LayeredConfigResult {
  const env = options.env ?? process.env;
  const effective: Record<string, unknown> = {};
  const provenance: Record<string, LayeredConfigProvenanceEntry> = {};
  const issues: LayeredConfigIssue[] = [];

  const primaryGlobalPath = resolve(options.globalPath ?? resolveGlobalSettingsPath(env));
  const legacyGlobalPath = resolve(options.legacyGlobalPath ?? resolveLegacyGlobalSettingsPath(env));
  const globalHomeDir = dirname(primaryGlobalPath);

  const projectRoot = options.projectRoot !== undefined
    ? (options.projectRoot ? resolve(options.projectRoot) : null)
    : options.currentDirectory
      ? findLayeredConfigProjectRoot(options.currentDirectory, {
          env,
          excludeOpenScoutDir: globalHomeDir,
        })
      : null;

  const trustState = readProjectConfigTrustStore({
    env,
    trustPath: options.trustPath,
  });
  issues.push(...trustState.issues);

  const files: LayeredConfigFiles = {
    global: null,
    globalLegacy: null,
    project: null,
    projectLocal: null,
    trust: trustState.path,
  };

  // Layer 6 (lowest): built-in defaults + caller defaults
  for (const spec of LAYERED_CONFIG_SCHEMA) {
    if (spec.defaultValue !== undefined) {
      mergeKeyIntoEffective(effective, provenance, spec.key, spec.defaultValue, {
        layer: "default",
        file: null,
      });
    }
  }
  if (options.defaults) {
    for (const [key, value] of Object.entries(options.defaults)) {
      mergeKeyIntoEffective(effective, provenance, key, value, {
        layer: "default",
        file: null,
      });
    }
  }

  // Layer 5: global (~/.openscout/settings.json, read-only fallback to state/settings.json)
  const globalDirStatus = checkDirectorySafe(globalHomeDir, "global", issues);
  if (globalDirStatus !== "rejected") {
    const primaryStat = lstatOrNull(primaryGlobalPath);
    if (primaryStat) {
      files.global = primaryGlobalPath;
      const read = readSettingsObjectSafe(primaryGlobalPath, "global");
      issues.push(...read.issues);
      if (read.status === "ok") {
        const entries = extractGlobalLayerEntries(read.data, false);
        for (const [key, value] of Object.entries(entries)) {
          mergeKeyIntoEffective(effective, provenance, key, value, {
            layer: "global",
            file: primaryGlobalPath,
          });
        }
      }
    } else if (legacyGlobalPath !== primaryGlobalPath) {
      const legacyDirStatus = checkDirectorySafe(dirname(legacyGlobalPath), "global", issues);
      if (legacyDirStatus !== "rejected" && lstatOrNull(legacyGlobalPath)) {
        files.global = legacyGlobalPath;
        files.globalLegacy = legacyGlobalPath;
        const read = readSettingsObjectSafe(legacyGlobalPath, "global");
        issues.push(...read.issues);
        if (read.status === "ok") {
          const entries = extractGlobalLayerEntries(read.data, true);
          for (const [key, value] of Object.entries(entries)) {
            mergeKeyIntoEffective(effective, provenance, key, value, {
              layer: "global",
              file: legacyGlobalPath,
            });
          }
        }
      }
    }
  }

  // Layers 4 & 3: project (<repo>/.openscout/settings.json) then project-local (<repo>/.openscout/settings.local.json)
  if (projectRoot) {
    const projectOpenScoutDir = join(projectRoot, ".openscout");
    const projectDirStatus = checkDirectorySafe(projectOpenScoutDir, "project", issues);
    if (projectDirStatus === "ok") {
      const projectFile = resolveProjectSettingsPath(projectRoot);
      if (applyProjectLayer({
        filePath: projectFile,
        layer: "project",
        projectRoot,
        trustStore: trustState.store,
        effective,
        provenance,
        issues,
      })) {
        files.project = projectFile;
      }

      const projectLocalFile = resolveProjectLocalSettingsPath(projectRoot);
      if (applyProjectLayer({
        filePath: projectLocalFile,
        layer: "project-local",
        projectRoot,
        trustStore: trustState.store,
        effective,
        provenance,
        issues,
      })) {
        files.projectLocal = projectLocalFile;
      }
    }
  }

  // Layer 2: env
  for (const spec of LAYERED_CONFIG_SCHEMA) {
    if (!spec.envVars || spec.envVars.length === 0) continue;
    for (const envVar of spec.envVars) {
      const raw = env[envVar]?.trim();
      if (!raw) continue;
      if (spec.parseEnv) {
        const parsed = spec.parseEnv(raw);
        if (!parsed.ok) {
          issues.push({
            code: "config.invalid",
            severity: "error",
            layer: "env",
            file: null,
            key: spec.key,
            message: `Invalid value in environment variable ${envVar} for "${spec.key}": ${parsed.error}`,
          });
          break;
        }
        mergeKeyIntoEffective(effective, provenance, spec.key, parsed.value, {
          layer: "env",
          file: null,
          envVar,
        });
      } else {
        mergeKeyIntoEffective(effective, provenance, spec.key, raw, {
          layer: "env",
          file: null,
          envVar,
        });
      }
      break;
    }
  }

  // Host lifecycle leaf env overrides merge into `effective.lifecycle` so
  // setting one knob never wipes sibling fields configured in settings.json.
  const lifecycleEnvSpecs: ReadonlyArray<{
    field: "inactivityHours" | "reviewStaleDays" | "retentionDays";
    envVar: string;
    parse: (raw: string) => { ok: true; value: number } | { ok: false; error: string };
  }> = [
    {
      field: "inactivityHours",
      envVar: "OPENSCOUT_INACTIVITY_HOURS",
      parse: (raw) => {
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 1 || n > 720) {
          return { ok: false, error: `expected number between 1 and 720, got ${JSON.stringify(raw)}` };
        }
        return { ok: true, value: n };
      },
    },
    {
      field: "reviewStaleDays",
      envVar: "OPENSCOUT_REVIEW_STALE_DAYS",
      parse: (raw) => {
        if (!/^\d+$/.test(raw)) return { ok: false, error: `expected whole number 0-365, got ${JSON.stringify(raw)}` };
        const n = Number.parseInt(raw, 10);
        if (n < 0 || n > 365) return { ok: false, error: `expected whole number 0-365, got ${JSON.stringify(raw)}` };
        return { ok: true, value: n };
      },
    },
    {
      field: "retentionDays",
      envVar: "OPENSCOUT_RETENTION_DAYS",
      parse: (raw) => {
        if (!/^\d+$/.test(raw)) return { ok: false, error: `expected whole number 0-365, got ${JSON.stringify(raw)}` };
        const n = Number.parseInt(raw, 10);
        if (n < 0 || n > 365) return { ok: false, error: `expected whole number 0-365, got ${JSON.stringify(raw)}` };
        return { ok: true, value: n };
      },
    },
  ];
  for (const lifecycleEnv of lifecycleEnvSpecs) {
    const raw = env[lifecycleEnv.envVar]?.trim();
    if (!raw) continue;
    const parsed = lifecycleEnv.parse(raw);
    if (!parsed.ok) {
      issues.push({
        code: "config.invalid",
        severity: "error",
        layer: "env",
        file: null,
        key: `lifecycle.${lifecycleEnv.field}`,
        message: `Invalid value in environment variable ${lifecycleEnv.envVar} for "lifecycle.${lifecycleEnv.field}": ${parsed.error}`,
      });
      continue;
    }
    mergeKeyIntoEffective(effective, provenance, "lifecycle", { [lifecycleEnv.field]: parsed.value }, {
      layer: "env",
      file: null,
      envVar: lifecycleEnv.envVar,
    });
  }

  // Layer 1 (highest): CLI flags
  if (options.flags) {
    for (const [key, value] of Object.entries(options.flags)) {
      if (value === undefined) continue;
      mergeKeyIntoEffective(effective, provenance, key, value, {
        layer: "flag",
        file: null,
      });
    }
  }

  return {
    effective,
    provenance,
    issues,
    projectRoot,
    files,
  };
}

/**
 * Redacts sensitive host-scoped settings (`tokens`, `credentials`) before
 * rendering effective config to terminals or JSON diagnostics.
 */
export function redactLayeredConfigResult(result: LayeredConfigResult): LayeredConfigResult {
  const effective: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result.effective)) {
    const spec = SCHEMA_BY_KEY.get(key);
    effective[key] = spec?.sensitive ? "[redacted]" : cloneValue(value);
  }
  const provenance: Record<string, LayeredConfigProvenanceEntry> = {};
  for (const [key, entry] of Object.entries(result.provenance)) {
    const rootKey = key.split(".")[0] ?? key;
    const spec = SCHEMA_BY_KEY.get(rootKey);
    provenance[key] = {
      ...entry,
      value: spec?.sensitive ? "[redacted]" : cloneValue(entry.value),
    };
  }
  return {
    ...result,
    effective,
    provenance,
  };
}
