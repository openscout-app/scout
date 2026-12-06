/**
 * System-enforced, architect-extensible Scope Taxonomy.
 *
 * Normal users and roles compose cuts over the enforced axes and enums so
 * queries never decay into ad-hoc tag soup. Architects extend the taxonomy
 * declaratively via JSON (e.g. ~/.openscout/scope-taxonomy.json) with custom
 * axes (client.*, domain.*), extra enum values, and deterministic derivation
 * rules.
 */

export type ScopeAxisKind = "enum" | "slug" | "path";

export type ScopeAxisSpec = {
  name: string;
  kind: ScopeAxisKind;
  /** Required when kind === "enum". Lowercase dotted-segment safe tokens. */
  values?: readonly string[];
  /** Explicit alias map (e.g. { ts: "typescript" }) used for crisp diagnostics and derivation. */
  aliases?: Readonly<Record<string, string>>;
  description: string;
};

export type ScopeDerivationRule = {
  id: string;
  /** Glob over normalized repo-relative paths (e.g. "apps/ios/**"). */
  matchPath?: string;
  /** Glob over canonical repo slug (e.g. "openscout.*"). */
  matchRepo?: string;
  /** Case-insensitive exact match against an issue/PR label (e.g. "platform:ios"). */
  matchLabel?: string;
  /** Lowercase file extension with leading dot (e.g. ".ts"). */
  matchExtension?: string;
  /** Canonical facets added when every specified predicate matches. */
  add: readonly string[];
};

export type ScopeTaxonomyExtension = {
  version?: number;
  axes?: readonly ScopeAxisSpec[];
  /** Additional enum values appended to existing built-in enum axes (e.g. { platform: ["tvos"] }). */
  extendEnums?: Readonly<Record<string, readonly string[]>>;
  rules?: readonly ScopeDerivationRule[];
};

export type ScopeTaxonomy = {
  axes: ReadonlyMap<string, ScopeAxisSpec>;
  rules: readonly ScopeDerivationRule[];
};

export type FacetValidationResult =
  | { ok: true; canonical: string; axis: string; segments: readonly string[] }
  | { ok: false; error: string; suggestion?: string };

const SEGMENT_RE = /^[a-z0-9][a-z0-9_-]*$/;
const PATH_SEGMENT_RE = /^[a-z0-9_-]+$/;
const PROTO_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export const BUILTIN_SCOPE_AXES: readonly ScopeAxisSpec[] = [
  {
    name: "repo",
    kind: "slug",
    description: "Canonical repository slug (e.g. repo.org.name or repo.name).",
  },
  {
    name: "path",
    kind: "path",
    description: "Normalized repository-relative path segments (e.g. path.apps.ios.src).",
  },
  {
    name: "platform",
    kind: "enum",
    values: ["ios", "macos", "android", "web", "cli", "server"],
    aliases: {
      iphone: "ios",
      ipad: "ios",
      osx: "macos",
      mac: "macos",
      desktop: "macos",
      browser: "web",
      backend: "server",
    },
    description: "Target runtime platform.",
  },
  {
    name: "lang",
    kind: "enum",
    values: [
      "typescript",
      "javascript",
      "swift",
      "rust",
      "python",
      "go",
      "kotlin",
      "sql",
      "css",
      "html",
      "markdown",
      "shell",
      "json",
    ],
    aliases: {
      ts: "typescript",
      tsx: "typescript",
      js: "javascript",
      jsx: "javascript",
      py: "python",
      rs: "rust",
      golang: "go",
      kt: "kotlin",
      md: "markdown",
      sh: "shell",
      zsh: "shell",
      bash: "shell",
    },
    description: "Programming or markup language.",
  },
  {
    name: "kind",
    kind: "enum",
    values: [
      "bug",
      "feature",
      "chore",
      "pr",
      "issue",
      "session",
      "approval",
      "show",
      "memory",
      "work_item",
      "flight",
      "conversation",
      "milestone",
      "architecture",
      "decision",
    ],
    aliases: {
      fix: "bug",
      defect: "bug",
      feat: "feature",
      enhancement: "feature",
      pull_request: "pr",
      request: "approval",
      work: "work_item",
      task: "work_item",
      room: "conversation",
      thread: "conversation",
      board: "conversation",
      arch: "architecture",
    },
    description: "Item or work classification.",
  },
  {
    name: "team",
    kind: "slug",
    description: "Sub-team or functional group (e.g. team.mobile, team.infra, team.sales).",
  },
  {
    name: "effort",
    kind: "slug",
    description: "Initiative, milestone, or release slice (e.g. effort.0_7_2).",
  },
  {
    name: "host",
    kind: "slug",
    description: "Canonical mesh node or host identifier.",
  },
  {
    name: "agent",
    kind: "slug",
    description: "Canonical agent or role slug.",
  },
  {
    name: "state",
    kind: "enum",
    values: ["working", "waiting", "blocked", "errored", "ready", "idle", "unknown"],
    aliases: {
      waiting_for_approval: "waiting",
      error: "errored",
      failed: "errored",
      active: "working",
      running: "working",
      waking: "working",
      open: "working",
      queued: "waiting",
      review: "waiting",
      done: "ready",
      completed: "ready",
      cancelled: "idle",
    },
    description: "Observed execution or approval state.",
  },
];

export const BUILTIN_DERIVATION_RULES: readonly ScopeDerivationRule[] = [
  // Language derivations from file extensions
  { id: "builtin.ext.ts", matchExtension: ".ts", add: ["lang.typescript"] },
  { id: "builtin.ext.tsx", matchExtension: ".tsx", add: ["lang.typescript"] },
  { id: "builtin.ext.mts", matchExtension: ".mts", add: ["lang.typescript"] },
  { id: "builtin.ext.cts", matchExtension: ".cts", add: ["lang.typescript"] },
  { id: "builtin.ext.js", matchExtension: ".js", add: ["lang.javascript"] },
  { id: "builtin.ext.jsx", matchExtension: ".jsx", add: ["lang.javascript"] },
  { id: "builtin.ext.mjs", matchExtension: ".mjs", add: ["lang.javascript"] },
  { id: "builtin.ext.swift", matchExtension: ".swift", add: ["lang.swift"] },
  { id: "builtin.ext.rs", matchExtension: ".rs", add: ["lang.rust"] },
  { id: "builtin.ext.py", matchExtension: ".py", add: ["lang.python"] },
  { id: "builtin.ext.go", matchExtension: ".go", add: ["lang.go"] },
  { id: "builtin.ext.kt", matchExtension: ".kt", add: ["lang.kotlin"] },
  { id: "builtin.ext.sql", matchExtension: ".sql", add: ["lang.sql"] },
  { id: "builtin.ext.css", matchExtension: ".css", add: ["lang.css"] },
  { id: "builtin.ext.html", matchExtension: ".html", add: ["lang.html"] },
  { id: "builtin.ext.md", matchExtension: ".md", add: ["lang.markdown"] },
  { id: "builtin.ext.sh", matchExtension: ".sh", add: ["lang.shell"] },
  { id: "builtin.ext.json", matchExtension: ".json", add: ["lang.json"] },

  // Explicit platform path conventions (never blind root inheritance in monorepos)
  { id: "builtin.path.ios", matchPath: "apps/ios/**", add: ["platform.ios"] },
  { id: "builtin.path.ios-pkg", matchPath: "packages/*ios*/**", add: ["platform.ios"] },
  { id: "builtin.path.macos", matchPath: "apps/macos/**", add: ["platform.macos"] },
  { id: "builtin.path.android", matchPath: "apps/android/**", add: ["platform.android"] },
  { id: "builtin.path.web", matchPath: "packages/web/**", add: ["platform.web"] },
  { id: "builtin.path.cli", matchPath: "packages/cli/**", add: ["platform.cli"] },

  // Explicit issue / PR label mappings
  { id: "builtin.label.bug", matchLabel: "bug", add: ["kind.bug"] },
  { id: "builtin.label.feature", matchLabel: "feature", add: ["kind.feature"] },
  { id: "builtin.label.enhancement", matchLabel: "enhancement", add: ["kind.feature"] },
  { id: "builtin.label.chore", matchLabel: "chore", add: ["kind.chore"] },
  { id: "builtin.label.ios", matchLabel: "ios", add: ["platform.ios"] },
  { id: "builtin.label.platform-ios", matchLabel: "platform:ios", add: ["platform.ios"] },
  { id: "builtin.label.macos", matchLabel: "macos", add: ["platform.macos"] },
  { id: "builtin.label.platform-macos", matchLabel: "platform:macos", add: ["platform.macos"] },
  { id: "builtin.label.android", matchLabel: "android", add: ["platform.android"] },
  { id: "builtin.label.web", matchLabel: "web", add: ["platform.web"] },
  { id: "builtin.label.cli", matchLabel: "cli", add: ["platform.cli"] },
  { id: "builtin.label.typescript", matchLabel: "typescript", add: ["lang.typescript"] },
  { id: "builtin.label.lang-typescript", matchLabel: "lang:typescript", add: ["lang.typescript"] },
  { id: "builtin.label.swift", matchLabel: "swift", add: ["lang.swift"] },
  { id: "builtin.label.rust", matchLabel: "rust", add: ["lang.rust"] },
];

export function createScopeTaxonomy(extension?: ScopeTaxonomyExtension | null): ScopeTaxonomy {
  const axes = new Map<string, ScopeAxisSpec>();
  for (const spec of BUILTIN_SCOPE_AXES) {
    axes.set(spec.name, {
      ...spec,
      values: spec.values ? [...spec.values] : undefined,
      aliases: spec.aliases ? { ...spec.aliases } : undefined,
    });
  }

  if (extension?.axes) {
    for (const custom of extension.axes) {
      const name = custom.name.trim().toLowerCase();
      if (PROTO_KEYS.has(name) || !SEGMENT_RE.test(name)) {
        throw new Error(`Invalid custom taxonomy axis name "${custom.name}".`);
      }
      if (custom.kind === "enum" && (!custom.values || custom.values.length === 0)) {
        throw new Error(`Custom enum axis "${name}" must declare at least one allowed value.`);
      }
      const safeAliases = custom.aliases
        ? Object.fromEntries(
            Object.entries(custom.aliases)
              .map(([k, v]) => [k.trim().toLowerCase(), v.trim().toLowerCase()] as const)
              .filter(([k, v]) => !PROTO_KEYS.has(k) && !PROTO_KEYS.has(v)),
          )
        : undefined;
      axes.set(name, {
        name,
        kind: custom.kind,
        values: custom.values ? Array.from(new Set(custom.values.map((v) => v.trim().toLowerCase()))) : undefined,
        aliases: safeAliases,
        description: custom.description || `Custom architect axis (${name}).`,
      });
    }
  }

  if (extension?.extendEnums) {
    for (const [rawAxis, extraValues] of Object.entries(extension.extendEnums)) {
      const axisName = rawAxis.trim().toLowerCase();
      if (PROTO_KEYS.has(axisName)) {
        throw new Error(`Invalid taxonomy axis "${rawAxis}".`);
      }
      const existing = axes.get(axisName);
      if (!existing) {
        throw new Error(`Cannot extend unknown taxonomy axis "${rawAxis}".`);
      }
      if (existing.kind !== "enum") {
        throw new Error(`Cannot extend non-enum taxonomy axis "${axisName}" (kind: ${existing.kind}).`);
      }
      const merged = Array.from(
        new Set([...(existing.values ?? []), ...extraValues.map((v) => v.trim().toLowerCase())]),
      );
      axes.set(axisName, { ...existing, values: merged });
    }
  }

  const rules: ScopeDerivationRule[] = [...BUILTIN_DERIVATION_RULES];
  const candidateTaxonomy: ScopeTaxonomy = { axes, rules };

  if (extension?.rules) {
    for (const rule of extension.rules) {
      if ((rule.matchPath && rule.matchPath.length > 256) || (rule.matchRepo && rule.matchRepo.length > 256)) {
        throw new Error(`Taxonomy rule "${rule.id}" pattern exceeds maximum length (256).`);
      }
      for (const facet of rule.add) {
        const check = validateFacet(facet, candidateTaxonomy);
        if (!check.ok) {
          throw new Error(`Invalid facet "${facet}" in taxonomy rule "${rule.id}": ${check.error}`);
        }
      }
      rules.push(rule);
    }
  }

  return candidateTaxonomy;
}

export const DEFAULT_SCOPE_TAXONOMY: ScopeTaxonomy = createScopeTaxonomy();

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const curr = [i];
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[n]!;
}

export function findClosestToken(input: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestDist = Infinity;
  for (const candidate of candidates) {
    const dist = levenshtein(input, candidate);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  const threshold = Math.max(2, Math.floor(input.length / 2));
  return best && bestDist <= threshold ? best : undefined;
}

export function normalizeSlugSegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function normalizeRepoFacet(repoSlug: string): string | null {
  const cleaned = repoSlug
    .trim()
    .toLowerCase()
    .replace(/\.git$/, "")
    .replace(/^https?:\/\/[^/]+\//, "")
    .replace(/^git@[^:]+:/, "");
  // Split on "/" only so dots in repo names (e.g. "org/site.net") stay within the repo segment.
  const parts = cleaned
    .split("/")
    .map(normalizeSlugSegment)
    .filter(Boolean);
  if (parts.length === 0) return null;
  return `repo.${parts.join(".")}`;
}

export function normalizePathFacet(relativePath: string): string | null {
  const cleaned = relativePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!cleaned) return null;
  // Map "." inside path segments to "_" so "/" maps 1:1 to "." facet segments and dotfiles (.github, .agents) survive.
  const parts = cleaned
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
    .map((seg) => seg.trim().toLowerCase().replace(/\./g, "_").replace(/[^a-z0-9_-]+/g, "-"))
    .filter(Boolean);
  if (parts.length === 0) return null;
  return `path.${parts.join(".")}`;
}

export function validateFacet(
  rawFacet: string,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetValidationResult {
  const trimmed = rawFacet.trim().toLowerCase();
  if (!trimmed) {
    return { ok: false, error: "Facet cannot be empty." };
  }
  const segments = trimmed.split(".");
  if (segments.length < 2) {
    const closestAxis = findClosestToken(trimmed, taxonomy.axes.keys());
    return {
      ok: false,
      error: `Facet "${rawFacet}" must include an axis and value (e.g. "platform.ios").`,
      suggestion: closestAxis ? `${closestAxis}.*` : undefined,
    };
  }

  const axisName = segments[0]!;
  const valueSegments = segments.slice(1);
  const spec = taxonomy.axes.get(axisName);
  if (!spec) {
    const closestAxis = findClosestToken(axisName, taxonomy.axes.keys());
    const allowedAxes = Array.from(taxonomy.axes.keys()).sort().join(", ");
    return {
      ok: false,
      error: `Unknown scope axis "${axisName}". Registered axes: ${allowedAxes}.`,
      suggestion: closestAxis ? `${closestAxis}.${valueSegments.join(".")}` : undefined,
    };
  }

  if (spec.kind === "enum") {
    if (valueSegments.length !== 1) {
      return {
        ok: false,
        error: `Enum axis "${axisName}" expects exactly one value segment, got "${valueSegments.join(".")}".`,
      };
    }
    const val = valueSegments[0]!;
    const allowed = spec.values ?? [];
    if (!allowed.includes(val)) {
      const aliased = spec.aliases?.[val];
      const closest = aliased ?? findClosestToken(val, allowed);
      return {
        ok: false,
        error: `Invalid value "${val}" for axis "${axisName}". Allowed: ${allowed.join(", ")}.`,
        suggestion: closest ? `${axisName}.${closest}` : undefined,
      };
    }
    return { ok: true, canonical: `${axisName}.${val}`, axis: axisName, segments };
  }

  if (spec.kind === "path") {
    for (const seg of valueSegments) {
      if (!PATH_SEGMENT_RE.test(seg) || seg === "." || seg === "..") {
        return {
          ok: false,
          error: `Invalid path segment "${seg}" in facet "${rawFacet}".`,
        };
      }
    }
    return { ok: true, canonical: `${axisName}.${valueSegments.join(".")}`, axis: axisName, segments };
  }

  // kind === "slug"
  for (const seg of valueSegments) {
    if (!SEGMENT_RE.test(seg)) {
      return {
        ok: false,
        error: `Invalid slug segment "${seg}" in facet "${rawFacet}". Use lowercase letters, digits, "-" or "_".`,
      };
    }
  }
  return { ok: true, canonical: `${axisName}.${valueSegments.join(".")}`, axis: axisName, segments };
}

export function canonicalizeFacets(
  rawFacets: readonly string[],
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
  options?: { strict?: boolean },
): { facets: string[]; errors: Array<{ raw: string; error: string; suggestion?: string }> } {
  const valid = new Set<string>();
  const errors: Array<{ raw: string; error: string; suggestion?: string }> = [];
  for (const raw of rawFacets) {
    const res = validateFacet(raw, taxonomy);
    if (res.ok) {
      valid.add(res.canonical);
    } else {
      errors.push({ raw, error: res.error, suggestion: res.suggestion });
      if (options?.strict) {
        const hint = res.suggestion ? ` Did you mean "${res.suggestion}"?` : "";
        throw new Error(`${res.error}${hint}`);
      }
    }
  }
  return { facets: Array.from(valid).sort(), errors };
}

function globPathMatch(pattern: string, target: string): boolean {
  const normPat = pattern.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  const normTarget = target.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  const patSegs = normPat.split("/");
  const targetSegs = normTarget.split("/");
  return matchSegments(patSegs, targetSegs);
}

function globDottedMatch(pattern: string, target: string): boolean {
  return matchSegments(pattern.toLowerCase().split("."), target.toLowerCase().split("."));
}

/**
 * Linear-time wildcard segment matcher (* matches 0+ characters within one segment).
 * Avoids RegExp compilation and catastrophic backtracking (ReDoS).
 */
function matchSingleSegment(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === value;
  let pi = 0;
  let vi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (vi < value.length) {
    if (pi < pattern.length && pattern[pi] === value[vi]) {
      pi += 1;
      vi += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = vi;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      vi = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

const MAX_MATCH_SEGMENTS = 64;

export function matchSegments(patternSegs: readonly string[], targetSegs: readonly string[]): boolean {
  if (patternSegs.length > MAX_MATCH_SEGMENTS || targetSegs.length > MAX_MATCH_SEGMENTS) {
    return false;
  }
  const m = patternSegs.length;
  const n = targetSegs.length;
  const dp: boolean[][] = Array.from({ length: m + 1 }, () => Array<boolean>(n + 1).fill(false));
  dp[0]![0] = true;
  for (let i = 1; i <= m; i += 1) {
    if (patternSegs[i - 1] === "**") {
      dp[i]![0] = dp[i - 1]![0]!;
    }
  }
  for (let i = 1; i <= m; i += 1) {
    const p = patternSegs[i - 1]!;
    for (let j = 1; j <= n; j += 1) {
      if (p === "**") {
        dp[i]![j] = dp[i - 1]![j]! || dp[i]![j - 1]!;
      } else if (matchSingleSegment(p, targetSegs[j - 1]!)) {
        dp[i]![j] = dp[i - 1]![j - 1]!;
      }
    }
  }
  return dp[m]![n]!;
}

export type FacetDerivationInput = {
  repoSlug?: string | null;
  paths?: readonly string[];
  labels?: readonly string[];
  hostId?: string | null;
  agentSlug?: string | null;
  state?: string | null;
  kind?: string | null;
  efforts?: readonly string[];
  teams?: readonly string[];
  extraFacets?: readonly string[];
};

export function deriveFacets(
  input: FacetDerivationInput,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): string[] {
  const raw = new Set<string>();

  const repoFacet = input.repoSlug ? normalizeRepoFacet(input.repoSlug) : null;
  if (repoFacet) raw.add(repoFacet);
  const repoDotted = repoFacet ? repoFacet.slice("repo.".length) : null;

  const normalizedPaths = (input.paths ?? [])
    .map((p) => p.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, ""))
    .filter(Boolean);

  for (const p of normalizedPaths) {
    const pathFacet = normalizePathFacet(p);
    if (pathFacet) raw.add(pathFacet);
  }

  if (input.hostId) {
    const cleanedHost = input.hostId.trim().toLowerCase().replace(/\.local$/, "");
    const slug = normalizeSlugSegment(cleanedHost);
    if (slug) raw.add(`host.${slug}`);
  }
  if (input.agentSlug) {
    const slug = normalizeSlugSegment(input.agentSlug);
    if (slug) raw.add(`agent.${slug}`);
  }
  if (input.state) {
    const s = input.state.trim().toLowerCase();
    const stateSpec = taxonomy.axes.get("state");
    const resolved = stateSpec?.aliases?.[s] ?? s;
    raw.add(`state.${resolved}`);
  }
  if (input.kind) {
    const k = input.kind.trim().toLowerCase();
    const kindSpec = taxonomy.axes.get("kind");
    const resolved = kindSpec?.aliases?.[k] ?? k;
    raw.add(`kind.${resolved}`);
  }
  for (const effort of input.efforts ?? []) {
    const slug = normalizeSlugSegment(effort);
    if (slug) raw.add(`effort.${slug}`);
  }
  for (const team of input.teams ?? []) {
    const slug = normalizeSlugSegment(team);
    if (slug) raw.add(`team.${slug}`);
  }

  const lowerLabels = new Set((input.labels ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean));
  const extensions = new Set<string>();
  for (const p of normalizedPaths) {
    const dotIdx = p.lastIndexOf(".");
    const slashIdx = p.lastIndexOf("/");
    if (dotIdx > slashIdx && dotIdx >= 0) {
      extensions.add(p.slice(dotIdx).toLowerCase());
    }
  }

  for (const rule of taxonomy.rules) {
    const hasPredicate = Boolean(rule.matchPath || rule.matchRepo || rule.matchLabel || rule.matchExtension);
    if (!hasPredicate) continue;
    if (rule.matchRepo && (!repoDotted || !globDottedMatch(rule.matchRepo, repoDotted))) continue;
    if (rule.matchLabel && !lowerLabels.has(rule.matchLabel.trim().toLowerCase())) continue;
    if (rule.matchExtension && !extensions.has(rule.matchExtension.trim().toLowerCase())) continue;
    if (rule.matchPath && !normalizedPaths.some((p) => globPathMatch(rule.matchPath!, p))) continue;
    for (const facet of rule.add) {
      raw.add(facet);
    }
  }

  for (const extra of input.extraFacets ?? []) {
    raw.add(extra);
  }

  return canonicalizeFacets(Array.from(raw), taxonomy).facets;
}
