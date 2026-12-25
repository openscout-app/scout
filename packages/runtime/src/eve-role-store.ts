/**
 * Local disk-backed Eve RoleStore (`~/.agents/<slug>/`).
 *
 * Implements the portable `RoleStore` interface from @openscout/protocol while
 * safely extracting plain default exports from `agent.ts`, `routine.ts`, and
 * `limits.ts` inside an isolated short-lived `bun` subprocess (never
 * `import()`ing mutable user/agent code into broker-daemon).
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  DEFAULT_SCOPE_TAXONOMY,
  normalizeSlugSegment,
  parseScope,
  type RoleDefinitionMetadata,
  type RoleLimitsConfig,
  type RoleOrigin,
  type RoleRoutineConfig,
  type RoleStore,
  type ScopeTaxonomy,
} from "@openscout/protocol";
import { execSystemFile } from "./system-probes/exec.js";

export const GLOBAL_AGENTS_DIR_ENV = "OPENSCOUT_GLOBAL_AGENTS_DIR";
export const ROLE_SEARCH_DIRS_ENV = "OPENSCOUT_ROLE_SEARCH_DIRS";

export type RoleSearchRoot = {
  /** Absolute directory containing `<slug>/` role folders (typically `.../.agents`). */
  dir: string;
  origin: RoleOrigin;
  /** Default scope expression applied when `agent.ts` omits `scope`. */
  defaultScope?: string;
};

export type LocalEveRoleRecord = RoleDefinitionMetadata & {
  folderPath: string;
  agentFilePath: string | null;
  routineFilePath: string | null;
  limitsFilePath: string | null;
  instructionsFilePath: string | null;
  viewFilePath: string | null;
  instructions: string;
  scopeError: string | null;
};

type CachedRoleRevision = {
  lastGood: LocalEveRoleRecord | null;
  lastAttemptedDigest: string | null;
  configError: string | null;
};

type ScannedRoleFiles = {
  origin: RoleOrigin;
  defaultScope: string;
  folderPath: string;
  agentFilePath: string | null;
  routineFilePath: string | null;
  limitsFilePath: string | null;
  instructionsFilePath: string | null;
  viewFilePath: string | null;
  definitionDigest: string | null;
  viewDigest: string | null;
};

export type LocalEveRoleStoreOptions = {
  rootDir?: string;
  /** Optional cascading search roots (highest precedence first: repo -> workspace -> local). */
  searchRoots?: readonly RoleSearchRoot[];
  /** Optional dynamic provider for active project/workspace roots (e.g. from runtime endpoints). */
  resolveContextDirs?: () => readonly string[];
  env?: Record<string, string | undefined>;
  workspaceId?: string;
  ownerId?: string;
  taxonomy?: ScopeTaxonomy;
  evalTimeoutMs?: number;
};

export function resolveGlobalAgentsDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = env[GLOBAL_AGENTS_DIR_ENV]?.trim();
  if (explicit) return resolve(explicit);
  return join(homedir(), ".agents");
}

/** Most filesystem probes one cascade keeps in flight, so it never fills the I/O pool. */
const ROLE_PROBE_CONCURRENCY = 8;

type RoleSearchCandidate = {
  /** `.agents` directory to search. */
  dir: string;
  /** Directory whose `.git` decides repo versus workspace; null for the global root. */
  gitParent: string | null;
};

/**
 * The cascade in precedence order, each directory once. Path arithmetic only:
 * a registry can name hundreds of context dirs, so the filesystem is not
 * touched until the caller probes this list off the main thread.
 */
function roleSearchCandidates(options: {
  contextDirs?: readonly string[];
  globalAgentsDir: string;
  extraSearchDirs?: readonly string[];
}): RoleSearchCandidate[] {
  const candidates: RoleSearchCandidate[] = [];
  const seen = new Set<string>();
  const globalResolved = resolve(options.globalAgentsDir);
  const homeDir = resolve(homedir());

  const push = (dir: string, gitParent: string | null): void => {
    if (seen.has(dir)) return;
    seen.add(dir);
    candidates.push({ dir, gitParent });
  };

  for (const rawCtx of options.contextDirs ?? []) {
    if (!rawCtx || !rawCtx.trim()) continue;
    let current = resolve(rawCtx.trim());
    // Walk upward up to 6 levels, stopping before homeDir (handled as global "local").
    for (let depth = 0; depth < 6; depth += 1) {
      const parent = dirname(current);
      if (current === homeDir || current === parent) break;
      const agentsDir = join(current, ".agents");
      if (agentsDir !== globalResolved) push(agentsDir, current);
      current = parent;
    }
  }

  for (const rawExtra of options.extraSearchDirs ?? []) {
    if (!rawExtra || !rawExtra.trim()) continue;
    const resolved = resolve(rawExtra.trim());
    push(resolved, dirname(resolved));
  }

  push(globalResolved, null);
  return candidates;
}

/** Runs `probe` over `items` with bounded concurrency; results keep item order. */
async function probeAll<T, R>(items: readonly T[], probe: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(ROLE_PROBE_CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await probe(items[index]!);
    }
  }));
  return results;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Derive cascading `.agents/` search roots walking upward from a context directory
 * (repo -> workspace -> host `~/.agents`), matching `AGENTS.md` / rule precedence.
 *
 * Returns only roots that exist, or, with `slug`, only roots that hold that
 * folder. Probes are asynchronous: a context dir registered by another machine
 * can sit under an automount point (macOS maps `/home` to autofs), where one
 * synchronous lookup blocks for milliseconds.
 */
export async function buildCascadingRoleSearchRoots(options: {
  contextDirs?: readonly string[];
  globalAgentsDir: string;
  extraSearchDirs?: readonly string[];
  slug?: string;
}): Promise<RoleSearchRoot[]> {
  const { slug } = options;
  const roots = await probeAll(roleSearchCandidates(options), async ({ dir, gitParent }): Promise<RoleSearchRoot | null> => {
    if (!await pathExists(slug ? join(dir, slug) : dir)) return null;
    if (gitParent === null) return { dir, origin: "local", defaultScope: "*" };
    const isRepo = basename(dir) === ".agents" && await pathExists(join(gitParent, ".git"));
    const slugSeg = normalizeSlugSegment(basename(gitParent));
    return { dir, origin: isRepo ? "repo" : "workspace", defaultScope: isRepo && slugSeg ? `repo.${slugSeg}` : "*" };
  });
  return roots.filter((root): root is RoleSearchRoot => root !== null);
}

function sha256File(path: string | null): string | null {
  if (!path || !existsSync(path)) return null;
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

function sha256Files(paths: readonly (string | null)[]): string | null {
  const hash = createHash("sha256");
  let any = false;
  for (const p of paths) {
    if (!p || !existsSync(p)) continue;
    try {
      hash.update(p);
      hash.update("\0");
      hash.update(readFileSync(p));
      hash.update("\0");
      any = true;
    } catch {
      // ignore unreadable file
    }
  }
  return any ? hash.digest("hex").slice(0, 16) : null;
}

const RESULT_SENTINEL = "__SCOUT_ROLE_CONFIG__";

const EVAL_CONFIG_SCRIPT = `
import { pathToFileURL } from "node:url";
console.log = console.error;
console.info = console.error;
const payload = JSON.parse(await Bun.stdin.text());
const out = {};
for (const [key, filePath] of Object.entries(payload.files)) {
  if (!filePath) continue;
  try {
    const mod = await import(pathToFileURL(filePath).href);
    const val = mod.default ?? mod[key] ?? mod;
    out[key] = JSON.parse(JSON.stringify(val, (_k, v) => (typeof v === "function" ? "__fn__" : v)));
  } catch (err) {
    out[key + "_error"] = err instanceof Error ? err.message : String(err);
  }
}
process.stdout.write("\\n${RESULT_SENTINEL}" + JSON.stringify(out));
`;

function extractSentinelJson<T>(stdout: string, sentinel: string, fallback: T): T {
  const idx = stdout.lastIndexOf(sentinel);
  if (idx === -1) return fallback;
  return JSON.parse(stdout.slice(idx + sentinel.length).trim() || "{}") as T;
}

async function evalRoleConfigFiles(
  files: { agent: string | null; routine: string | null; limits: string | null },
  cwd: string,
  timeoutMs = 5_000,
): Promise<{
  agent?: Record<string, unknown>;
  routine?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  errors: string[];
}> {
  if (!files.agent && !files.routine && !files.limits) {
    return { errors: [] };
  }
  try {
    const { stdout } = await execSystemFile(process.execPath, ["-e", EVAL_CONFIG_SCRIPT], {
      cwd,
      timeoutMs,
      input: JSON.stringify({ files }),
      probeId: "eve-role-config-eval",
    });
    const parsed = extractSentinelJson<Record<string, unknown>>(stdout, RESULT_SENTINEL, {});
    const errors: string[] = [];
    for (const key of ["agent_error", "routine_error", "limits_error"]) {
      if (typeof parsed[key] === "string") errors.push(`${key}: ${parsed[key]}`);
    }
    return {
      agent: typeof parsed.agent === "object" && parsed.agent !== null ? (parsed.agent as Record<string, unknown>) : undefined,
      routine: typeof parsed.routine === "object" && parsed.routine !== null ? (parsed.routine as Record<string, unknown>) : undefined,
      limits: typeof parsed.limits === "object" && parsed.limits !== null ? (parsed.limits as Record<string, unknown>) : undefined,
      errors,
    };
  } catch (error) {
    return { errors: [error instanceof Error ? error.message : String(error)] };
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseRoutineConfig(raw: Record<string, unknown> | undefined): RoleRoutineConfig | undefined {
  if (!raw) return undefined;
  const triggersRaw = (typeof raw.triggers === "object" && raw.triggers !== null
    ? raw.triggers
    : raw) as Record<string, unknown>;
  const onScopeRaw = triggersRaw.onScopeChange;
  let onScopeChange: { debounceSec: number } | undefined;
  if (onScopeRaw === true) {
    onScopeChange = { debounceSec: 90 };
  } else if (typeof onScopeRaw === "object" && onScopeRaw !== null) {
    const sec = asNumber((onScopeRaw as Record<string, unknown>).debounceSec) ?? 90;
    onScopeChange = { debounceSec: Math.max(0, sec) };
  }
  const every = asString(triggersRaw.every);
  const cron = asString(triggersRaw.cron);
  const modeRaw = asString(raw.mode);
  const mode = modeRaw === "script" || modeRaw === "agent" || modeRaw === "hybrid" ? modeRaw : undefined;
  const executionModeRaw = asString(raw.executionMode);
  const executionMode =
    executionModeRaw === "work" || executionModeRaw === "workload" ? executionModeRaw : undefined;
  const workload = asString(raw.workload);
  const sandbox = asString(raw.sandbox);
  const sources = Array.isArray(raw.sources)
    ? raw.sources.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : undefined;
  return {
    triggers: onScopeChange || every || cron ? { onScopeChange, every, cron } : undefined,
    sources,
    mode,
    harness: asString(raw.harness),
    model: asString(raw.model),
    ...(executionMode ? { executionMode } : {}),
    ...(workload ? { workload } : {}),
    ...(sandbox ? { sandbox } : {}),
  };
}

/**
 * Role templates have written descriptive autonomy names. Each maps to the runtime mode that
 * grants no more than it says: watching and briefing is `read`, proposing and waiting is `propose`.
 */
const ROLE_AUTONOMY_ALIASES: Readonly<Record<string, NonNullable<RoleLimitsConfig["autonomy"]>>> = {
  read: "read",
  observe: "read",
  "observe-and-brief": "read",
  "read-only": "read",
  propose: "propose",
  "propose-and-wait": "propose",
  act: "act",
};

/**
 * A declared autonomy is never dropped. A known name maps to its mode; an unknown one fails
 * closed to `read`, the least a role may do, rather than leaving the role with no limit at all.
 */
export function parseRoleAutonomy(value: unknown): RoleLimitsConfig["autonomy"] {
  const raw = asString(value)?.trim().toLowerCase();
  if (!raw) return undefined;
  const key = raw.replaceAll("_", "-");
  return Object.hasOwn(ROLE_AUTONOMY_ALIASES, key) ? ROLE_AUTONOMY_ALIASES[key] : "read";
}

function parseLimitsConfig(raw: Record<string, unknown> | undefined): RoleLimitsConfig | undefined {
  if (!raw) return undefined;
  const autonomy = parseRoleAutonomy(raw.autonomy);
  return {
    autonomy,
    maxRunning: asNumber(raw.maxRunning),
    startsPerHour: asNumber(raw.startsPerHour),
    quietHours: asString(raw.quietHours),
    timeoutSec: asNumber(raw.timeoutSec),
  };
}

const VALID_ROLE_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class LocalEveRoleStore implements RoleStore {
  readonly rootDir: string;
  private readonly explicitSingleRoot: boolean;
  private readonly explicitSearchRoots: readonly RoleSearchRoot[] | null;
  private readonly extraEnvDirs: readonly string[];
  private readonly resolveContextDirs?: () => readonly string[];
  private readonly defaultWorkspaceId: string;
  private readonly defaultOwnerId: string;
  private readonly taxonomy: ScopeTaxonomy;
  private readonly evalTimeoutMs: number;
  private readonly cache = new Map<string, CachedRoleRevision>();
  private evalCount = 0;

  constructor(options: LocalEveRoleStoreOptions = {}) {
    const env = options.env ?? process.env;
    this.rootDir = options.rootDir ? resolve(options.rootDir) : resolveGlobalAgentsDir(env);
    this.explicitSingleRoot = Boolean(options.rootDir && !options.searchRoots && !options.resolveContextDirs);
    this.explicitSearchRoots = options.searchRoots ? [...options.searchRoots] : null;
    const envDirsRaw = env[ROLE_SEARCH_DIRS_ENV]?.trim() ?? "";
    this.extraEnvDirs = envDirsRaw
      ? envDirsRaw
          .split(":")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    this.resolveContextDirs = options.resolveContextDirs;
    this.defaultWorkspaceId = options.workspaceId ?? "default";
    this.defaultOwnerId = options.ownerId ?? "operator";
    this.taxonomy = options.taxonomy ?? DEFAULT_SCOPE_TAXONOMY;
    this.evalTimeoutMs = options.evalTimeoutMs ?? 5_000;
  }

  /** Diagnostic counter proving GET /stage spawns zero subprocesses when reading activated roles. */
  getSubprocessEvalCount(): number {
    return this.evalCount;
  }

  /** Existing search roots in precedence order; with `slug`, only those that hold it. */
  private async searchRoots(contextDir?: string, slug?: string): Promise<readonly RoleSearchRoot[]> {
    if (this.explicitSearchRoots) return this.explicitSearchRoots;
    if (this.explicitSingleRoot) {
      return [{ dir: this.rootDir, origin: "local", defaultScope: "*" }];
    }
    const contextDirs: string[] = [];
    if (contextDir?.trim()) contextDirs.push(contextDir.trim());
    if (this.resolveContextDirs) {
      for (const dir of this.resolveContextDirs()) {
        if (dir && dir.trim()) contextDirs.push(dir.trim());
      }
    }
    return buildCascadingRoleSearchRoots({
      contextDirs,
      globalAgentsDir: this.rootDir,
      extraSearchDirs: this.extraEnvDirs,
      slug,
    });
  }

  private scanRoleFilesInRoot(
    root: RoleSearchRoot,
    cleanSlug: string,
  ): ScannedRoleFiles | null {
    const folderPath = join(root.dir, cleanSlug);
    if (!existsSync(folderPath)) return null;
    try {
      const folderStat = lstatSync(folderPath);
      if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) return null;
    } catch {
      return null;
    }

    const pick = (rel: string): string | null => {
      const full = join(folderPath, rel);
      if (!existsSync(full)) return null;
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) return null;
        return full;
      } catch {
        return null;
      }
    };

    const agentFilePath = pick("agent.ts") ?? pick("agent.js") ?? pick("agent.json");
    const routineFilePath = pick("routine.ts") ?? pick("routine.js");
    const limitsFilePath = pick("limits.ts") ?? pick("limits.js") ?? pick("limits.json");
    const instructionsFilePath = pick("instructions.md");
    const viewFilePath = pick(join("view", "index.tsx")) ?? pick(join("view", "index.ts"));

    if (!agentFilePath && !routineFilePath && !instructionsFilePath && !viewFilePath) {
      return null;
    }

    return {
      origin: root.origin,
      defaultScope: root.defaultScope ?? "*",
      folderPath,
      agentFilePath,
      routineFilePath,
      limitsFilePath,
      instructionsFilePath,
      viewFilePath,
      definitionDigest: sha256Files([agentFilePath, routineFilePath, limitsFilePath, instructionsFilePath]),
      viewDigest: sha256File(viewFilePath),
    };
  }

  private async scanRoleFiles(cleanSlug: string, contextDir?: string): Promise<ScannedRoleFiles | null> {
    for (const root of await this.searchRoots(contextDir, cleanSlug)) {
      const found = this.scanRoleFilesInRoot(root, cleanSlug);
      if (found) return found;
    }
    return null;
  }

  /**
   * Last activated good role revision, matched to its folder on disk (zero child processes).
   * Never executes role TypeScript on GET /stage.
   */
  async getCachedRole(slug: string, workspaceId = this.defaultWorkspaceId, contextDir?: string): Promise<LocalEveRoleRecord | null> {
    const cleanSlug = slug.trim().toLowerCase();
    if (!VALID_ROLE_SLUG.test(cleanSlug)) return null;
    const scanned = await this.scanRoleFiles(cleanSlug, contextDir);
    const cacheKey = scanned ? `${workspaceId}:${cleanSlug}:${scanned.folderPath}` : `${workspaceId}:${cleanSlug}`;
    const entry = this.cache.get(cacheKey);
    if (!entry?.lastGood) return null;
    return {
      ...entry.lastGood,
      viewDigest: scanned?.viewDigest ?? entry.lastGood.viewDigest,
      configError: entry.configError,
    };
  }

  /**
   * Explicitly validates & activates a role revision from disk in an isolated subprocess.
   * On any syntax/config/scope/workspace error, retains the last good revision with a visible
   * `configError` diagnostic instead of widening scope to "*" or resetting limits to defaults.
   */
  async activateRole(
    slug: string,
    workspaceId = this.defaultWorkspaceId,
    options?: { taxonomy?: ScopeTaxonomy; contextDir?: string },
  ): Promise<LocalEveRoleRecord | null> {
    const cleanSlug = slug.trim().toLowerCase();
    if (!VALID_ROLE_SLUG.test(cleanSlug)) return null;
    const scanned = await this.scanRoleFiles(cleanSlug, options?.contextDir);
    return scanned ? this.activateScannedRole(cleanSlug, workspaceId, scanned, options?.taxonomy) : null;
  }

  private async activateScannedRole(
    cleanSlug: string,
    workspaceId: string,
    scanned: ScannedRoleFiles,
    taxonomy: ScopeTaxonomy = this.taxonomy,
  ): Promise<LocalEveRoleRecord> {
    const cacheKey = `${workspaceId}:${cleanSlug}:${scanned.folderPath}`;
    const existing = this.cache.get(cacheKey);

    // Fast path: disk unchanged since last activation attempt
    if (existing && existing.lastAttemptedDigest === scanned.definitionDigest && existing.lastGood) {
      return {
        ...existing.lastGood,
        viewDigest: scanned.viewDigest,
        configError: existing.configError,
      };
    }

    if (scanned.agentFilePath || scanned.routineFilePath || scanned.limitsFilePath) {
      this.evalCount += 1;
    }
    const evaluated = await evalRoleConfigFiles(
      {
        agent: scanned.agentFilePath,
        routine: scanned.routineFilePath,
        limits: scanned.limitsFilePath,
      },
      scanned.folderPath,
      this.evalTimeoutMs,
    );

    const failWithDiagnostic = (errorMsg: string): LocalEveRoleRecord => {
      if (existing?.lastGood) {
        this.cache.set(cacheKey, {
          lastGood: existing.lastGood,
          lastAttemptedDigest: scanned.definitionDigest,
          configError: errorMsg,
        });
        return {
          ...existing.lastGood,
          viewDigest: scanned.viewDigest,
          configError: errorMsg,
        };
      }
      this.cache.set(cacheKey, {
        lastGood: null,
        lastAttemptedDigest: scanned.definitionDigest,
        configError: errorMsg,
      });
      return {
        workspaceId,
        ownerId: this.defaultOwnerId,
        slug: cleanSlug,
        title: cleanSlug,
        scope: scanned.defaultScope,
        binding: null,
        hasView: scanned.viewFilePath !== null,
        origin: scanned.origin,
        originPath: scanned.folderPath,
        viewDigest: scanned.viewDigest,
        definitionDigest: scanned.definitionDigest,
        configError: errorMsg,
        folderPath: scanned.folderPath,
        agentFilePath: scanned.agentFilePath,
        routineFilePath: scanned.routineFilePath,
        limitsFilePath: scanned.limitsFilePath,
        instructionsFilePath: scanned.instructionsFilePath,
        viewFilePath: scanned.viewFilePath,
        instructions: "",
        scopeError: errorMsg,
      };
    };

    if (evaluated.errors.length > 0) {
      return failWithDiagnostic(`Role config evaluation failed: ${evaluated.errors.join("; ")}`);
    }

    // Enforce workspace isolation: a role file declaring another workspaceId cannot hijack this workspace.
    const declaredWorkspace = asString(evaluated.agent?.workspaceId);
    if (declaredWorkspace && declaredWorkspace !== workspaceId) {
      return failWithDiagnostic(
        `Role workspace mismatch: file declares workspaceId "${declaredWorkspace}" but "${workspaceId}" was requested.`,
      );
    }

    const rawScope = asString(evaluated.agent?.scope) ?? scanned.defaultScope;
    const parsedScope = parseScope(rawScope, taxonomy);
    if (!parsedScope.ok) {
      const scopeErr = parsedScope.errors
        .map((e) => (e.suggestion ? `${e.message} Did you mean "${e.suggestion}"?` : e.message))
        .join("; ");
      return failWithDiagnostic(scopeErr);
    }

    const instructions = scanned.instructionsFilePath ? readFileSync(scanned.instructionsFilePath, "utf8") : "";
    const record: LocalEveRoleRecord = {
      workspaceId,
      ownerId: asString(evaluated.agent?.ownerId) ?? this.defaultOwnerId,
      slug: cleanSlug,
      title: asString(evaluated.agent?.title) ?? cleanSlug,
      summary: asString(evaluated.agent?.summary),
      scope: parsedScope.normalized,
      binding: asString(evaluated.agent?.binding) ?? null,
      hasView: scanned.viewFilePath !== null,
      origin: scanned.origin,
      originPath: scanned.folderPath,
      viewDigest: scanned.viewDigest,
      definitionDigest: scanned.definitionDigest,
      configError: null,
      routine: parseRoutineConfig(evaluated.routine),
      limits: parseLimitsConfig(evaluated.limits),
      folderPath: scanned.folderPath,
      agentFilePath: scanned.agentFilePath,
      routineFilePath: scanned.routineFilePath,
      limitsFilePath: scanned.limitsFilePath,
      instructionsFilePath: scanned.instructionsFilePath,
      viewFilePath: scanned.viewFilePath,
      instructions,
      scopeError: null,
    };

    this.cache.set(cacheKey, {
      lastGood: record,
      lastAttemptedDigest: scanned.definitionDigest,
      configError: null,
    });
    return record;
  }

  async listRoles(workspaceId = this.defaultWorkspaceId, contextDir?: string): Promise<readonly LocalEveRoleRecord[]> {
    const seenSlugs = new Set<string>();
    const results: LocalEveRoleRecord[] = [];
    // One cascade per pass. Roots come in precedence order, so the first root
    // with a valid folder for a slug wins, and a folder that is not a role
    // (`skills`, `plugins`) costs one scan in its own root, not a full cascade.
    for (const root of await this.searchRoots(contextDir)) {
      let entries;
      try {
        entries = await readdir(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (!VALID_ROLE_SLUG.test(entry.name)) continue;
        const cleanSlug = entry.name.toLowerCase();
        if (seenSlugs.has(cleanSlug)) continue;
        const scanned = this.scanRoleFilesInRoot(root, cleanSlug);
        if (!scanned) continue;
        seenSlugs.add(cleanSlug);
        results.push(await this.activateScannedRole(cleanSlug, workspaceId, scanned));
      }
    }
    return results.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async getRole(slug: string, workspaceId = this.defaultWorkspaceId, contextDir?: string): Promise<LocalEveRoleRecord | null> {
    return this.activateRole(slug, workspaceId, { contextDir });
  }
}

export function openLocalEveRoleStore(options: LocalEveRoleStoreOptions = {}): LocalEveRoleStore {
  return new LocalEveRoleStore(options);
}
