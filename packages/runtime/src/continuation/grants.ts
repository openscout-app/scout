/**
 * Continuation grants: the operator's explicit, scoped opt-in.
 *
 * With no policy file Scout adds nothing of its own: whatever the harness asks
 * goes to the operator, nothing is refused on their behalf, and the harness
 * keeps the permission mode it was configured with.
 *
 * Nothing continues by default. A pane runs at `ask` (notify every stop)
 * unless a Scout-owned grant names it — by Herdr session + pane, or by a
 * project directory that the pane's working directories sit inside. The grant
 * file is written by the operator, not by an agent and not by a harness
 * setting. Every key Scout sends on a grant's behalf is appended to an audit
 * log next to it.
 *
 *   $OPENSCOUT_HOME/continuation-policy.json
 *   {
 *     "version": 1,
 *     "allowModel": false,
 *     "grants": [
 *       { "scope": "project", "path": "/Users/me/dev/app", "level": "workspace" },
 *       { "scope": "session", "herdrSession": "default", "paneId": "w1:p2", "level": "unattended" }
 *     ],
 *     "permissions": { "allow": [], "ask": [], "deny": [], "defaultMode": "default" },
 *     "ceiling": "unattended"
 *   }
 *
 * `ceiling` is optional and off by default. An operator or team sets it to cap
 * every level Scout grants (chain grants and Turbo included) and the
 * permission flags Scout starts a harness with. It can only bind a harness
 * that takes such flags or brings its prompts to Scout.
 *
 * `permissions` holds rules in Claude Code's `Tool(pattern)` syntax (see
 * `rules.ts`). A project grant may carry its own `permissions` lists too.
 *
 * `projectRules` holds the rules saved for one project, by its main checkout:
 *   "projectRules": { "/work/app": { "allow": ["Bash(make preview)"] } }
 * They set no level, so saving one never changes what the mode decides.
 *
 * A linked worktree takes its repository's grant and rules, wherever it is on
 * disk, once git's own records confirm it (see `git-checkout.ts`). The main
 * checkout is only where they are looked up. What they allow stays inside the
 * worktree.
 */

import { parsePermissionSignalSettings, type PermissionSignalSettings } from "./signals.js";
import {
  isClassifierProviderSelection,
  type ClassifierProviderSelection,
} from "./classifier-credentials.js";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { gzipSync } from "node:zlib";
import { homedir } from "node:os";
import { redactSecrets } from "./redact.js";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { CONTINUATION_LEVELS, continuationLevelRank, normalizeContinuationLevel, type ContinuationLevel } from "./policy.js";
import { parseChainGrants, type ChainGrant } from "./chain-grants.js";
import {
  PERMISSION_LISTS,
  normalizePermissionMode,
  parsePermissionRuleList,
  permissionScope,
  safeSingleCommandWords,
  safetyHoldScope,
  type PermissionCall,
  type PermissionMode,
  type PermissionRuleScope,
  type PermissionRuleSet,
} from "./rules.js";
import { absolutePath, broadRoot } from "./shell.js";
import { canonicalPath, resolveGitCheckout } from "../git-checkout.js";
import { resolveOpenScoutHome } from "../support-paths.js";
import { formatProcessClaimLine, isProcessClaimOwnedBy } from "../process-identity.js";

export type ContinuationGrant =
  | { scope: "project"; path: string; level: ContinuationLevel; permissions?: Partial<PermissionRuleSet>; signals?: PermissionSignalSettings }
  | { scope: "session"; herdrSession: string; paneId: string; level: ContinuationLevel };

export type ClassifierPolicyConfig = {
  enabled: boolean;
  provider?: ClassifierProviderSelection;
  model?: string;
  endpoint?: string;
};

export type ContinuationPolicyFile = {
  /**
   * The most any level may let through, set by the operator or their team.
   * Without it nothing is capped. See `capContinuationLevel`.
   */
  ceiling?: ContinuationLevel;
  /**
   * Why the file could not be used. Set only on the policy that stands in for
   * an invalid file; its `ceiling` is `ask`, so everything goes to the operator.
   */
  problem?: string;
  /** Lets the cheap model read live dialogs on granted panes. Default false. */
  allowModel: boolean;
  grants: ContinuationGrant[];
  /**
   * Rules saved for a project, by its main checkout, or by folder outside git.
   * Independent of grants: they never set a level. Reads the older
   * `projectAllows` (allow rules by exact folder) as well.
   */
  projectRules?: Record<string, Partial<PermissionRuleSet>>;
  /** The file's own rule lists. A list left out takes the built-in default. */
  permissions?: Partial<PermissionRuleSet>;
  /** The mode outside every grant. Only an explicit `auto` changes `default`. */
  defaultMode?: PermissionMode;
  /** Grace window (ms) before Turbo auto-approves novel/reviewable calls. 0 = instant. */
  autoApplyDelayMs?: number;
  /** Legacy flag: let Jev triage novel/gray-zone calls. Prefer `classifier`. */
  jevClassifier?: boolean;
  /** Pluggable BYOK decision classifier configuration (Jev, xAI, OpenAI, Anthropic, OpenRouter, or local/custom). */
  classifier?: ClassifierPolicyConfig;
  /** Escalation signals turned off, everywhere or for some projects. Every one is on by default. */
  signals?: PermissionSignalSettings;
  /** Orchestrators whose delegation chains the operator approved ahead of time. See `chain-grants.ts`. */
  chains?: ChainGrant[];
};

export const MIN_AUTO_APPLY_DELAY_MS = 1_000;
export const MAX_AUTO_APPLY_DELAY_MS = 60_000;
export const DEFAULT_AUTO_APPLY_DELAY_MS = 8_000;

export function normalizeAutoApplyDelayMs(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const rounded = Math.round(raw);
  if (rounded === 0) return 0;
  if (rounded < MIN_AUTO_APPLY_DELAY_MS || rounded > MAX_AUTO_APPLY_DELAY_MS) return undefined;
  return rounded;
}

export type ContinuationPaneScope = {
  herdrSession: string;
  paneId: string;
  terminalId?: string | null;
  cwd?: string | null;
  foregroundCwd?: string | null;
};

export type ResolvedContinuationGrant = {
  level: ContinuationLevel;
  /** Human-readable pointer at the grant that applied, or `default`. */
  source: string;
  /** Set when a linked worktree takes its repository's grant: the one folder the level reaches. */
  worktree?: string;
  /** Set when the policy's ceiling lowered the level: the ceiling itself. */
  ceiling?: ContinuationLevel;
};

/**
 * What reading the policy file found.
 *
 * - `missing`: there is no file. Scout behaves as the harness does on its own.
 * - `ok`: the file as written.
 * - `invalid`: there is a file, and it cannot be relied on. Its rules are not
 *   known, so `policy` asks the operator for everything and caps at `ask`.
 */
export type PolicyLoad =
  | { status: "missing" | "ok"; policy: ContinuationPolicyFile }
  | { status: "invalid"; policy: ContinuationPolicyFile; error: string };

const EMPTY_POLICY: ContinuationPolicyFile = { allowModel: false, grants: [] };

function continuationHome(): string {
  return resolveOpenScoutHome();
}

export function continuationPolicyPath(): string {
  return join(continuationHome(), "continuation-policy.json");
}

export function continuationAuditPath(): string {
  return join(continuationHome(), "logs", "continuation-audit.jsonl");
}

function continuationLockDirectory(): string {
  return join(continuationHome(), "run", "continuation-locks");
}

/** `level`, or the policy's ceiling when that is lower. */
export function capContinuationLevel(policy: ContinuationPolicyFile, level: ContinuationLevel): ContinuationLevel {
  return policy.ceiling && continuationLevelRank(policy.ceiling) < continuationLevelRank(level) ? policy.ceiling : level;
}

/** The grant under the policy's ceiling, marked when the ceiling lowered it. */
export function capContinuationGrant<T extends ResolvedContinuationGrant>(policy: ContinuationPolicyFile, grant: T): T {
  const level = capContinuationLevel(policy, grant.level);
  return level === grant.level ? grant : { ...grant, level, ceiling: level };
}

/** Turbo is on: the file asks for it, and no ceiling below `unattended` holds it back. */
export function turboEnabled(policy: ContinuationPolicyFile): boolean {
  return policy.defaultMode === "auto" && capContinuationLevel(policy, "unattended") === "unattended";
}

/**
 * Parse a policy document. Anything malformed is dropped, never widened. This
 * does not say whether the document can be relied on: see `readContinuationPolicy`.
 */
export function parseContinuationPolicy(raw: unknown): ContinuationPolicyFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_POLICY;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return EMPTY_POLICY;
  const grants: ContinuationGrant[] = [];
  for (const entry of Array.isArray(record.grants) ? record.grants : []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const grant = entry as Record<string, unknown>;
    const level = typeof grant.level === "string" ? normalizeContinuationLevel(grant.level) : undefined;
    if (!level) continue;
    if (grant.scope === "project") {
      const path = typeof grant.path === "string" ? grant.path.trim() : "";
      // Only absolute, non-root paths. `/` would grant the whole machine.
      if (!path || !isAbsolute(path) || resolve(path) === resolve(sep)) continue;
      const permissions = parsePermissionLists(grant.permissions);
      const signals = parsePermissionSignalSettings(grant.signals);
      grants.push({ scope: "project", path: resolve(path), level, ...(permissions ? { permissions } : {}), ...(signals ? { signals } : {}) });
    } else if (grant.scope === "session") {
      const herdrSession = typeof grant.herdrSession === "string" ? grant.herdrSession.trim() : "";
      const paneId = typeof grant.paneId === "string" ? grant.paneId.trim() : "";
      if (!herdrSession || !paneId) continue;
      grants.push({ scope: "session", herdrSession, paneId, level });
    }
  }
  const projectRules = parseProjectRules(record);
  const permissions = parsePermissionLists(record.permissions);
  const signals = parsePermissionSignalSettings(record.signals);
  const chains = parseChainGrants(record.chains);
  const rawPermissions = record.permissions && typeof record.permissions === "object" && !Array.isArray(record.permissions)
    ? record.permissions as Record<string, unknown>
    : undefined;
  const defaultMode = rawPermissions ? normalizePermissionMode(rawPermissions.defaultMode) : undefined;
  const parsedDelay = rawPermissions ? normalizeAutoApplyDelayMs(rawPermissions.autoApplyDelayMs) : undefined;
  const autoApplyDelayMs = parsedDelay && parsedDelay > 0 ? parsedDelay : undefined;
  const jevClassifier = rawPermissions?.jevClassifier === true ? true : undefined;
  const rawClassifier = rawPermissions?.classifier && typeof rawPermissions.classifier === "object" && !Array.isArray(rawPermissions.classifier)
    ? rawPermissions.classifier as Record<string, unknown>
    : undefined;
  const classifier: ClassifierPolicyConfig | undefined = rawClassifier
    ? {
      enabled: rawClassifier.enabled === true,
      ...(isClassifierProviderSelection(rawClassifier.provider) ? { provider: rawClassifier.provider } : {}),
      ...(typeof rawClassifier.model === "string" && rawClassifier.model.trim() ? { model: rawClassifier.model.trim().slice(0, 120) } : {}),
      ...(typeof rawClassifier.endpoint === "string" && rawClassifier.endpoint.trim() ? { endpoint: rawClassifier.endpoint.trim().slice(0, 400) } : {}),
    }
    : undefined;
  const ceiling = typeof record.ceiling === "string" ? normalizeContinuationLevel(record.ceiling) : undefined;
  return {
    ...(ceiling ? { ceiling } : {}),
    allowModel: record.allowModel === true,
    grants,
    ...(Object.keys(projectRules).length ? { projectRules } : {}),
    ...(permissions ? { permissions } : {}),
    ...(defaultMode ? { defaultMode } : {}),
    ...(autoApplyDelayMs !== undefined ? { autoApplyDelayMs } : {}),
    ...(jevClassifier ? { jevClassifier } : {}),
    ...(classifier ? { classifier } : {}),
    ...(signals ? { signals } : {}),
    ...(chains.length ? { chains } : {}),
  };
}

/**
 * The signal settings for a call: the grant's own settings over the file's.
 * A signal is on unless one of them turns it off.
 */
export function continuationSignalSettings(policy: ContinuationPolicyFile, grantSource: string): PermissionSignalSettings {
  const grant = policy.grants.find((entry) => entry.scope === "project" && `project:${entry.path}` === grantSource);
  return { ...(policy.signals ?? {}), ...(grant?.scope === "project" ? grant.signals ?? {} : {}) };
}

/** The lists a `permissions` object names. Malformed rules are dropped, never widened. */
function parsePermissionLists(raw: unknown): Partial<PermissionRuleSet> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const lists: Partial<PermissionRuleSet> = {};
  for (const list of ["allow", "ask", "deny"] as const) {
    const rules = parsePermissionRuleList(record[list]);
    if (rules) lists[list] = rules;
  }
  return Object.keys(lists).length ? lists : undefined;
}

/** `projectRules`, with the older allow-only `projectAllows` read into the same lists. */
function parseProjectRules(record: Record<string, unknown>): Record<string, Partial<PermissionRuleSet>> {
  const rules: Record<string, Partial<PermissionRuleSet>> = {};
  const add = (path: string, lists: Partial<PermissionRuleSet> | undefined) => {
    if (!lists || !isAbsolute(path) || resolve(path) === sep) return;
    const merged = { ...rules[resolve(path)] };
    for (const list of PERMISSION_LISTS) {
      if (lists[list]?.length) merged[list] = [...new Set([...(merged[list] ?? []), ...lists[list]])];
    }
    if (Object.keys(merged).length) rules[resolve(path)] = merged;
  };
  const entries = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
  for (const [path, lists] of entries(record.projectRules)) add(path, parsePermissionLists(lists));
  for (const [path, allow] of entries(record.projectAllows)) add(path, parsePermissionLists({ allow }));
  return rules;
}

/* ── which folders a grant or a rule covers ────────────────────────────── */

/** A folder or file, and the same place in the main checkout when it is in a verified linked worktree. */
type Place = { path: string; real: string; worktree?: { root: string; repoRoot: string; mapped: string } };

function placeOf(path: string): Place {
  const real = canonicalPath(path);
  const checkout = resolveGitCheckout(real);
  // A repository at the home folder or above would hand every project under it to the worktree.
  if (!checkout?.linked || broadRoot(checkout.repoRoot)) return { path: resolve(path), real };
  const { root, repoRoot } = checkout;
  return { path: resolve(path), real, worktree: { root, repoRoot, mapped: join(repoRoot, relative(root, real)) } };
}

/**
 * How a grant's or a rule's folder covers a place. The higher tier wins, then
 * the deeper folder:
 *
 *   4  the checkout itself, a folder in it, or any folder outside a worktree
 *   3  the same subfolder in the main checkout
 *   2  the main checkout
 *   1  a broad folder the worktree sits in
 *   0  a broad folder only the main checkout sits in: its deny and ask rules follow, nothing else
 */
type Claim = {
  tier: 0 | 1 | 2 | 3 | 4;
  depth: number;
  /** True when only the main checkout, not the folder itself, covers the place. */
  inherited: boolean;
};

/** Real paths of the folders a policy names, kept for as long as that policy object is. */
const realFolders = new WeakMap<ContinuationPolicyFile, Map<string, string>>();

function realFolder(policy: ContinuationPolicyFile, folder: string): string {
  let known = realFolders.get(policy);
  if (!known) realFolders.set(policy, known = new Map());
  let real = known.get(folder);
  if (real === undefined) known.set(folder, real = canonicalPath(folder));
  return real;
}

function claimOf(policy: ContinuationPolicyFile, folder: string, place: Place): Claim | null {
  const real = realFolder(policy, folder);
  const depth = real.length;
  const direct = within(place.path, folder) || within(place.real, real);
  const { worktree } = place;
  if (!worktree || (direct && within(real, worktree.root))) return direct ? { tier: 4, depth, inherited: false } : null;
  if (within(real, worktree.repoRoot)) {
    if (real !== worktree.repoRoot && within(worktree.mapped, real)) return { tier: 3, depth, inherited: !direct };
    if (direct || real === worktree.repoRoot) return { tier: 2, depth, inherited: !direct };
  }
  if (direct) return { tier: 1, depth, inherited: false };
  return within(worktree.repoRoot, real) ? { tier: 0, depth, inherited: true } : null;
}

const moreSpecific = (left: Claim, right: Claim): boolean =>
  left.tier !== right.tier ? left.tier > right.tier : left.depth > right.depth;

/**
 * The folder a project's rules are kept under: the main checkout for a
 * verified linked worktree, the checkout's own root otherwise, and the folder
 * itself outside git. Never the home folder or one above it.
 */
export function projectRuleRoot(project: string): string {
  const checkout = resolveGitCheckout(project);
  return [checkout?.repoRoot, checkout?.root].find((root) => root && !broadRoot(root)) ?? resolve(project);
}

/** True when rules kept under `folder` apply to calls in `directory`, directly or through its repository. */
export function projectRulesCover(policy: ContinuationPolicyFile, folder: string, directory: string): boolean {
  return (claimOf(policy, folder, placeOf(directory))?.tier ?? 0) > 0;
}

/**
 * The grants and rules for folders strictly inside `directory`, with the same
 * subfolders of the main checkout when `directory` is in a linked worktree.
 */
export function projectScopesInside(
  policy: ContinuationPolicyFile,
  directory: string,
): Array<{ level?: ContinuationLevel; permissions?: Partial<PermissionRuleSet> }> {
  const place = placeOf(directory);
  const inside = (folder: string) => {
    const real = realFolder(policy, folder);
    return [[resolve(folder), place.path], [real, place.real], [real, place.worktree?.mapped]]
      .some(([path, base]) => base !== undefined && path !== base && within(path!, base));
  };
  return [
    ...policy.grants.flatMap((grant) => grant.scope === "project" && inside(grant.path) ? [{ level: grant.level, permissions: grant.permissions }] : []),
    ...Object.entries(policy.projectRules ?? {}).flatMap(([folder, permissions]) => inside(folder) ? [{ permissions }] : []),
  ];
}

/**
 * True when every path the call names is inside `folder`, symlinks followed.
 * What a repository's grant or allow rule lets a worktree do stops here, so an
 * agent in the worktree never writes to the main checkout on its strength. A
 * command that is not one plain command is never known to stay inside.
 */
export function callStaysInside(call: PermissionCall, folder: string): boolean {
  const base = canonicalPath(folder);
  const inside = (path: string) => !path.split("/").includes("..")
    && !/^~[^/]/.test(path)
    && within(canonicalPath(absolutePath(path, call.root)), base);
  if (!within(canonicalPath(call.root), base)) return false;
  if (call.tool === "Read" || call.tool === "Edit" || call.tool === "Write") return Boolean(call.path) && inside(call.path!);
  if (call.tool !== "Bash") return true;
  const words = safeSingleCommandWords(call.command);
  if (!words) return false;
  return words.every((word, index) => {
    // The program itself may sit behind a link, as in a shared `node_modules/.bin`.
    if (index === 0 && /^[\w.-][\w./-]*$/.test(word) && !word.includes("..")) return true;
    const text = word.replace(/\bhttps?:\/\/\S+/giu, "");
    if (/\bfile:/i.test(text)) return false;
    // A quoted word can hold a whole script, and a flag its value: read each path-like piece.
    return text.split(/[\s=@:,;'"`()[\]{}<>|&]+/).filter(Boolean).every((piece) => {
      if (!piece.startsWith("-")) return inside(piece);
      const path = piece.search(/[~/]|\.\./);
      return (path < 0 || inside(piece.slice(path))) && (/^-[A-Za-z]./.test(piece) ? inside(piece.slice(2)) : true);
    });
  });
}

/**
 * The rule scopes for a call under the grant that `resolveContinuationGrant`
 * picked.
 *
 * Deny and ask rules add up: every scope that covers any of `folders`, or the
 * file the call touches, counts. Allow rules are narrower. The picked grant's
 * own count, and a project's count when it covers every one of `folders` and
 * no narrower grant has its say. An allow rule a worktree takes from its
 * repository also needs the call to stay inside the worktree.
 *
 * Built-in allow labels join only when the mode is `auto`.
 */
export function continuationPermissionScopes(
  policy: ContinuationPolicyFile,
  grantSource: string,
  mode: PermissionMode,
  folders: string | readonly string[] = [],
  call?: PermissionCall,
): PermissionRuleScope[] {
  const places = [...new Set(typeof folders === "string" ? [folders] : folders)].filter((folder) => isAbsolute(folder)).map(placeOf);
  const file = call && (call.tool === "Read" || call.tool === "Edit" || call.tool === "Write") && call.path
    ? placeOf(absolutePath(call.path, call.root)) : undefined;
  const claimsOn = (folder: string) => places.map((place) => claimOf(policy, folder, place));

  // Every folder the call runs in is the same worktree, and the call stays inside it.
  const worktree = places[0]?.worktree?.root;
  let contained: boolean | undefined;
  const staysInWorktree = () => contained ??= worktree !== undefined && call !== undefined
    && places.every((place) => place.worktree?.root === worktree) && callStaysInside(call, worktree);
  const inherits = (claims: ReadonlyArray<Claim | null>) => claims.some((claim) => claim?.inherited);

  const isProject = (grant: ContinuationGrant): grant is ProjectGrant => grant.scope === "project";
  const picked = policy.grants.filter(isProject).find((grant) => `project:${grant.path}` === grantSource);
  const pickedClaims = picked ? claimsOn(picked.path) : [];
  const ruleAllows = (folder: string, claims: ReadonlyArray<Claim | null>) => grantSource !== "conflict" && claims.length > 0
    && claims.every((claim, index) => {
      if (!claim || claim.tier === 0) return false;
      // A symlink in the project that leads out of it does not carry the project's allow rules along.
      if (!claim.inherited && !within(places[index]!.real, realFolder(policy, folder))) return false;
      const narrower = pickedClaims[index];
      return !narrower || !moreSpecific(narrower, claim);
    })
    // An agent in a worktree is held to it by any rule that is not the worktree's own.
    && (inherits(claims) || (worktree !== undefined && claims.some((claim) => claim!.tier < 4)) ? staysInWorktree() : true);

  const sources = [
    ...Object.entries(policy.projectRules ?? {}).map(([folder, lists]) => ({ folder, lists, order: 0 })),
    ...policy.grants.filter(isProject).map((grant) => ({ folder: grant.path, lists: grant.permissions ?? {}, order: grant === picked ? 1 : 2 })),
  ].map((source) => {
    const claims = claimsOn(source.folder);
    const fileClaim = file ? claimOf(policy, source.folder, file) : null;
    const best = [...claims, fileClaim].reduce((top, claim) => claim && (!top || moreSpecific(claim, top)) ? claim : top, null);
    return { ...source, claims, best };
  }).filter((source) => source.best || source.order === 1)
    .sort((left, right) => left.order - right.order
      || (left.best && right.best ? right.best.tier - left.best.tier || right.best.depth - left.best.depth : 0));

  const none = { deny: false, ask: false, allow: false };
  const scopes: PermissionRuleScope[] = [];
  for (const { folder, lists, order, claims } of sources) {
    const name = `project:${folder}`;
    const locate = locateFrom(policy, folder);
    if (lists.ask?.length || lists.deny?.length) {
      scopes.push({ ...permissionScope(name, { ask: lists.ask ?? [], deny: lists.deny ?? [] }, none), locate });
    }
    const allows = order === 0 ? ruleAllows(folder, claims) : order === 1 && (!inherits(claims) || staysInWorktree());
    if (!lists.allow?.length || !allows) continue;
    // A grant on the folder itself keeps reading relative allow patterns from the call's own directory.
    scopes.push({ ...permissionScope(name, { allow: lists.allow }, none), ...(order === 1 && !inherits(claims) ? {} : { locate }) });
  }
  scopes.push(permissionScope("policy", policy.permissions, { deny: true, ask: true, allow: mode === "auto" }), safetyHoldScope());
  return scopes;
}

/** Names a path as `folder` would: a worktree's `src/a.ts` is also the main checkout's `src/a.ts`. */
function locateFrom(policy: ContinuationPolicyFile, folder: string): NonNullable<PermissionRuleScope["locate"]> {
  const known = new Map<string, { paths: string[]; root: string }>();
  return (path, cwd) => {
    const absolute = absolutePath(path, cwd);
    let located = known.get(absolute);
    if (!located) {
      const root = realFolder(policy, folder);
      const { real, worktree } = placeOf(absolute);
      const viaRepo = worktree && !within(root, worktree.root) && (within(root, worktree.repoRoot) || within(worktree.repoRoot, root));
      located = { root, paths: [...new Set([absolute, real, ...(viaRepo ? [worktree.mapped] : [])])] };
      known.set(absolute, located);
    }
    return located;
  };
}

/** The problem last reported for each file, so a broken one is logged once and not at every request. */
const reportedProblems = new Map<string, string>();

/**
 * Read the operator's policy file, and say which of three things was found.
 * A file that is there but cannot be read, parsed or relied on is `invalid`:
 * it may hold a deny rule or a ceiling, so it never reads as no policy.
 */
export function readContinuationPolicy(path = continuationPolicyPath()): PolicyLoad {
  let raw: unknown;
  let error: string | null = null;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      reportedProblems.delete(path);
      return { status: "missing", policy: EMPTY_POLICY };
    }
    error = code ? `it cannot be read (${code})` : "it is not valid JSON";
  }
  error ??= policyDocumentProblem(raw);
  if (error === null) {
    reportedProblems.delete(path);
    return { status: "ok", policy: parseContinuationPolicy(raw) };
  }
  if (reportedProblems.get(path) !== error) {
    reportedProblems.set(path, error);
    console.warn(`[openscout-runtime] ${invalidPolicyReason(error)} Fix ${path} to restore its rules and grants.`);
  }
  return { status: "invalid", policy: { ...EMPTY_POLICY, ceiling: "ask", problem: error }, error };
}

/** The policy to apply. An invalid file yields one that asks for everything: see `readContinuationPolicy`. */
export function loadContinuationPolicy(path = continuationPolicyPath()): ContinuationPolicyFile {
  return readContinuationPolicy(path).policy;
}

/** What the operator is told when a call is held because the policy file is invalid. */
export function invalidPolicyReason(problem: string): string {
  return `Scout's permission policy file is invalid: ${problem}. Every request comes to you until it is fixed.`;
}

/**
 * Why a policy document cannot be relied on, or null. `parseContinuationPolicy`
 * drops what it cannot read. Dropping an allow rule or a grant that gives
 * something only makes the file stricter, so that does not count. Losing a
 * ceiling, a level, a deny or ask rule, or the folder one is for would quietly
 * loosen it, so that does.
 */
export function policyDocumentProblem(raw: unknown): string | null {
  const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isObject(raw)) return "it is not a JSON object";
  if (raw.version !== 1) return `"version" must be 1`;
  const isLevel = (value: unknown) => typeof value === "string" && normalizeContinuationLevel(value) !== undefined;
  const levels = CONTINUATION_LEVELS.join(", ");
  if (raw.ceiling !== undefined && !isLevel(raw.ceiling)) return `"ceiling" must be one of ${levels}`;
  const listProblem = (value: unknown, at: string): string | null => {
    if (value === undefined) return null;
    if (!isObject(value)) return `"${at}" must be an object`;
    for (const list of PERMISSION_LISTS) {
      const rules = value[list];
      if (rules === undefined) continue;
      if (!Array.isArray(rules)) return `"${at}.${list}" must be a list of rules`;
      if (list === "allow") continue;
      const kept = parsePermissionRuleList(rules) ?? [];
      const lost = rules.findIndex((rule) => typeof rule !== "string" || !kept.includes(rule.trim()));
      if (lost >= 0) return `"${at}.${list}[${lost}]" is not a rule Scout can apply`;
    }
    return null;
  };
  const restricts = (lists: unknown) => isObject(lists)
    && [lists.ask, lists.deny].some((rules) => Array.isArray(rules) && rules.length > 0);
  const names = (path: unknown) => typeof path === "string" && isAbsolute(path.trim()) && resolve(path.trim()) !== resolve(sep);
  const grants = raw.grants;
  if (grants !== undefined && !Array.isArray(grants)) return `"grants" must be a list`;
  for (const [index, grant] of (grants ?? []).entries()) {
    const at = `grants[${index}]`;
    if (!isObject(grant)) return `"${at}" must be an object`;
    if (!isLevel(grant.level)) return `"${at}.level" must be one of ${levels}`;
    const problem = listProblem(grant.permissions, `${at}.permissions`);
    if (problem) return problem;
    if (normalizeContinuationLevel(grant.level as string) !== "ask" && !restricts(grant.permissions)) continue;
    if (grant.scope !== "project" && grant.scope !== "session") return `"${at}.scope" must be "project" or "session"`;
    if (grant.scope === "project" && !names(grant.path)) return `"${at}.path" must be an absolute path other than /`;
  }
  if (raw.projectRules !== undefined && !isObject(raw.projectRules)) return `"projectRules" must be an object`;
  for (const [folder, lists] of Object.entries(raw.projectRules ?? {})) {
    const problem = listProblem(lists, `projectRules[${folder}]`);
    if (problem) return problem;
    if (restricts(lists) && !names(folder)) return `"projectRules[${folder}]" must be keyed by an absolute path other than /`;
  }
  return listProblem(raw.permissions, "permissions");
}

function within(directory: string, root: string): boolean {
  const target = resolve(directory);
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

type ProjectGrant = Extract<ContinuationGrant, { scope: "project" }>;
type GrantMatch = { grant: ProjectGrant; worktree?: string };

/**
 * The level for one pane. A session grant (exact Herdr session + pane) wins
 * over a project grant. A project grant applies only when every working
 * directory Herdr reports for the pane is inside the project; a pane with no
 * directory never matches a project. No match is `ask`.
 *
 * In a linked worktree, a grant on the worktree wins over its repository's
 * grant, and that one over a grant on a broad folder around the worktree.
 * Directories that are not all in one worktree get what the folder grants
 * alone say; a repository's grant can then only make that stricter.
 *
 * The policy's ceiling caps the result, whichever grant it came from.
 */
export function resolveContinuationGrant(
  policy: ContinuationPolicyFile,
  pane: ContinuationPaneScope,
  options: { inherit?: boolean } = {},
): ResolvedContinuationGrant {
  return capContinuationGrant(policy, writtenGrant(policy, pane, options));
}

/** The grant as the file has it, before the ceiling. */
function writtenGrant(
  policy: ContinuationPolicyFile,
  pane: ContinuationPaneScope,
  options: { inherit?: boolean },
): ResolvedContinuationGrant {
  const paneIds = new Set([pane.paneId, pane.terminalId].filter((value): value is string => Boolean(value)));
  const session = policy.grants.find((grant) =>
    grant.scope === "session"
    && grant.herdrSession === pane.herdrSession
    && paneIds.has(grant.paneId));
  if (session) {
    return { level: session.level, source: `session:${pane.herdrSession}:${(session as { paneId: string }).paneId}` };
  }

  const directories = [...new Set([pane.cwd, pane.foregroundCwd]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value && isAbsolute(value))))];
  if (directories.length === 0) return { level: "ask", source: "default" };

  const byFolder = sharedGrant(directories.map((directory) => deepestProjectGrant(policy, directory)));
  if (options.inherit === false || !policy.grants.some((grant) => grant.scope === "project")) return byFolder;
  const places = directories.map(placeOf);
  if (!places.some((place) => place.worktree)) return byFolder;
  const matches = places.map((place) => place.worktree ? worktreeGrant(policy, place) : deepestProjectGrant(policy, place.path));
  const shared = sharedGrant(matches);
  if (shared.source.startsWith("project:")) return shared;
  const stricter = matches.some((match) => match?.worktree
    && (match.grant.level === "ask" || continuationLevelRank(match.grant.level) < continuationLevelRank(byFolder.level)));
  return stricter ? { level: "ask", source: "conflict" } : byFolder;
}

/**
 * Each directory resolves to its own grant. They must all land on the same
 * one; a pane straddling scopes (or one directory with no grant) is `ask`, so
 * a narrower grant is never skipped.
 */
function sharedGrant(matches: ReadonlyArray<GrantMatch | null>): ResolvedContinuationGrant {
  const first = matches[0] ?? null;
  if (!first || matches.some((match) => match?.grant !== first.grant || match.worktree !== first.worktree)) {
    return { level: "ask", source: matches.some(Boolean) ? "conflict" : "default" };
  }
  return { level: first.grant.level, source: `project:${first.grant.path}`, ...(first.worktree ? { worktree: first.worktree } : {}) };
}

function deepestProjectGrant(policy: ContinuationPolicyFile, directory: string): GrantMatch | null {
  let best: ProjectGrant | null = null;
  for (const grant of policy.grants) {
    if (grant.scope !== "project") continue;
    if (!within(directory, grant.path)) continue;
    if (!best || grant.path.length > best.path.length) best = grant;
  }
  return best && { grant: best };
}

/** The most specific grant for a place in a linked worktree, its repository's included. */
function worktreeGrant(policy: ContinuationPolicyFile, place: Place): GrantMatch | null {
  let best: { grant: ProjectGrant; claim: Claim } | null = null;
  for (const grant of policy.grants) {
    if (grant.scope !== "project") continue;
    const claim = claimOf(policy, grant.path, place);
    if (claim && claim.tier > 0 && (!best || moreSpecific(claim, best.claim))) best = { grant, claim };
  }
  return best && { grant: best.grant, ...(best.claim.inherited ? { worktree: place.worktree!.root } : {}) };
}

export type ContinuationAuditClassifier = {
  provider: string;
  model: string;
  bucket: "routine" | "reviewable" | "hold";
  confidence: number;
  latencyMs: number;
};

export type ContinuationAuditEntry = {
  at: number;
  /**
   * How the line's keys fared (`attempt`, `sent`, `failed`, …), or, for a line
   * that sent nothing, what happened: `asked`, `denied` or `closed`.
   * `mode-set` is the operator changing the global mode (Turbo), not a decision.
   */
  outcome: "attempt" | "sent" | "failed" | "mismatch" | "claimed-elsewhere" | "asked" | "denied" | "closed" | "mode-set"
    | "chain-granted" | "chain-revoked" | "chain-stopped";
  /** One of the five decisions the permission record counts. Lines written before it existed lack it. */
  decision?: "approved" | "asked" | "denied" | "closed" | "answered";
  /** The decision sent: once, project or deny. */
  answer?: string;
  choices?: string[];
  choiceLabels?: Record<string, string>;
  /** The surface that answered: ios, mac-companion, web, cli or watcher. */
  via?: string;
  /** The rule, mode, operator answer or explicit absence of a verdict. */
  rule?: string;
  /** allow, ask, deny, mode, operator, unassessed, or scout for a call refused because nobody could decide it. */
  list?: string;
  /** Where the rule is defined: `policy` or `project:<path>`. */
  ruleScope?: string;
  /** The Scout safety holds this operator allow rule lifted. */
  overrides?: string[];
  /** The escalation signal the call raised, its line for the phone, and the untrusted source behind it. */
  signal?: string;
  signalLine?: string;
  signalSource?: string;
  /** True when the signal turned an automatic approval into an ask. */
  held?: boolean;
  /** For a decision made under a chain grant: the operator who made the grant and answers for it. */
  grantedBy?: string;
  /** For a decision made under a chain grant: agent ids from the orchestrator to the agent that asked. */
  chain?: string[];
  /** True when this auto-approval was the first time this shape was allowed in the project. */
  firstSeen?: boolean;
  /** Compact telemetry when a BYOK decision classifier evaluated this call. */
  classifier?: ContinuationAuditClassifier;
  /** Short non-secret code when the classifier was enabled and fell back (e.g. `http_402`, `timeout`, `cooldown`). */
  classifierFallback?: string;
  agentId?: string;
  agentName?: string;
  /** Where the answer went: a tmux/Herdr pane, a native harness hook, or a Scout-managed session. */
  backend?: string;
  herdrSession?: string;
  paneId?: string;
  sessionId?: string;
  requestId?: string;
  projectRoot?: string;
  tool?: string;
  level: ContinuationLevel;
  grant: string;
  command: string | null;
  risk: string;
  keys: readonly string[] | null;
  source: "rules" | "model";
  reason: string;
};

/** Append one actuation record. Audit failure must not be silent success. */
export function appendContinuationAudit(
  entry: ContinuationAuditEntry,
  path = continuationAuditPath(),
): void {
  mkdirSync(dirname(path), { recursive: true });
  rotateContinuationAudit(path);
  // Commands carry tokens often enough that the record never keeps them.
  const line = { ...entry, command: redactSecrets(entry.command), reason: redactSecrets(entry.reason) };
  appendFileSync(path, `${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** The live file rolls over at this size; each rolled segment is gzipped beside it. */
export const CONTINUATION_AUDIT_ROTATE_BYTES = 1024 * 1024;
/** Rolled segments are kept this long after they roll, so at least 30 days of lines stay readable. */
export const CONTINUATION_AUDIT_RETAIN_MS = 45 * 24 * 60 * 60_000;
const ROLLED_SEGMENT = /^continuation-audit\.(\d{8}T\d{6}Z)-[0-9a-f]{6}\.jsonl\.gz$/;

/** The gzipped segments beside the live file, oldest first. */
export function rolledContinuationAuditFiles(path = continuationAuditPath()): string[] {
  try {
    return readdirSync(dirname(path)).filter((name) => ROLLED_SEGMENT.test(name)).sort().map((name) => join(dirname(path), name));
  } catch {
    return [];
  }
}

/**
 * Rolls the live file over once it passes the size limit, and drops segments
 * past retention. Several writers may race: only the one whose rename wins
 * rolls the file; the others append to the new one.
 */
export function rotateContinuationAudit(
  path = continuationAuditPath(),
  options: { maxBytes?: number; retainMs?: number; now?: number } = {},
): void {
  const now = options.now ?? Date.now();
  try {
    if (statSync(path).size < (options.maxBytes ?? CONTINUATION_AUDIT_ROTATE_BYTES)) return;
  } catch {
    return;
  }
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const suffix = createHash("sha256").update(`${process.pid}:${now}:${Math.random()}`).digest("hex").slice(0, 6);
  const moving = `${path}.${suffix}.rolling`;
  try {
    renameSync(path, moving);
  } catch {
    return;
  }
  try {
    const target = join(dirname(path), `continuation-audit.${stamp}-${suffix}.jsonl.gz`);
    writeFileSync(target, gzipSync(readFileSync(moving)), { mode: 0o600 });
    unlinkSync(moving);
  } catch {
    // Keep the uncompressed segment rather than lose lines.
  }
  for (const file of rolledContinuationAuditFiles(path)) {
    try {
      if (now - statSync(file).mtimeMs > (options.retainMs ?? CONTINUATION_AUDIT_RETAIN_MS)) unlinkSync(file);
    } catch {
      // Raced with another writer's prune; fine.
    }
  }
}

/**
 * Cross-process claim on one pane's prompt so two Scout web servers on the
 * same machine cannot both answer it.
 *
 * No lock is ever taken over or deleted while it can matter. Time is cut
 * into `ttlMs` buckets and a claim must exclusively create the files for
 * its bucket and the next one. Two claims less than `ttlMs` apart always
 * share a bucket file, and `O_EXCL` lets only one create it. A partial claim
 * returns false (fail closed: the prompt is surfaced, not answered).
 */
export function claimContinuationActuation(
  key: string,
  ttlMs: number,
  directory = continuationLockDirectory(),
): boolean {
  const now = Date.now();
  mkdirSync(directory, { recursive: true });
  const id = createHash("sha256").update(key).digest("hex").slice(0, 32);
  const width = Math.max(1, Math.floor(ttlMs));
  const bucket = Math.floor(now / width);
  pruneContinuationLocks(directory, now, width);
  for (const slot of [bucket, bucket + 1]) {
    try {
      const fd = openSync(join(directory, `${id}.${slot}.lock`), "wx", 0o600);
      try {
        writeSync(fd, formatProcessClaimLine(now));
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Give back a claim this process took when the keys it was for never reached
 * the pane, so the next answer isn't refused as already in progress. Only this
 * process's own bucket files are removed.
 */
export function releaseContinuationActuation(
  key: string,
  directory = continuationLockDirectory(),
): void {
  const id = createHash("sha256").update(key).digest("hex").slice(0, 32);
  try {
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(`${id}.`) || !name.endsWith(".lock")) continue;
      const path = join(directory, name);
      try {
        if (isProcessClaimOwnedBy(readFileSync(path, "utf8"))) unlinkSync(path);
      } catch {
        // Pruned or released already; fine.
      }
    }
  } catch {
    // No lock directory: nothing to give back.
  }
}

/** Drop bucket files far older than any live claim window. */
function pruneContinuationLocks(directory: string, now: number, width: number): void {
  const horizon = Math.max(width * 4, 5 * 60_000);
  try {
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".lock")) continue;
      const path = join(directory, name);
      try {
        if (now - statSync(path).mtimeMs > horizon) unlinkSync(path);
      } catch {
        // Raced with another pruner; fine.
      }
    }
  } catch {
    // Unreadable directory: claims below will fail closed on their own.
  }
}
