import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { getRepoDiffSnapshot, type RepoDiffSnapshotOptions, type RepoDiffResponse, type ScoutRepoDiffSnapshot } from "./repo-diff/index.js";
import { runRepoServiceJson } from "./repo-service/process.js";

/** Local-only read contract. No source-tree binary discovery, cargo or web fallback. */
export type RepoDiffRead = (options: RepoDiffSnapshotOptions) => Promise<ScoutRepoDiffSnapshot>;
export class RepoDiffQueryError extends Error {}
export class RepoDiffPathError extends Error {
  readonly status: 400 | 403 | 404 | 503;
  readonly code: "invalid_repo_diff_query" | "repo_diff_path_not_found" | "repo_diff_path_unreadable" | "repo_diff_unavailable";
  constructor(
    status: 400 | 403 | 404 | 503,
    code: "invalid_repo_diff_query" | "repo_diff_path_not_found" | "repo_diff_path_unreadable" | "repo_diff_unavailable",
    message: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const layers = new Set(["branch", "staged", "unstaged"]);
export const REPO_DIFF_READ_LIMITS = Object.freeze({
  maxPatchBytes: 512 * 1024, maxFiles: 200, maxHunksPerFile: 100,
  maxLinesPerHunk: 200, timeoutMs: 5_000, includeBinaryPatch: false,
});

/** Pure lexical validation of query parameters (never touches the filesystem). */
function parseRepoDiffQueryParams(url: URL): {
  rawPath: string;
  layers: RepoDiffSnapshotOptions["layers"];
  paths: string[];
  baseRef?: string;
  compareRef?: string;
  tier: "patch" | "summary";
} {
  const allowed = new Set(["path", "file", "layers", "baseRef", "compareRef", "tier"]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || (key !== "file" && url.searchParams.getAll(key).length !== 1)) throw new RepoDiffQueryError("Unknown or repeated diff parameter.");
  }
  const rawPath = url.searchParams.get("path");
  if (!rawPath || rawPath.length > 4096 || rawPath.includes("\0") || !isAbsolute(rawPath)) throw new RepoDiffQueryError("path must be an absolute worktree directory.");
  const selected = (url.searchParams.get("layers") ?? "branch,unstaged,staged").split(",");
  if (!selected.length || selected.length > 3 || new Set(selected).size !== selected.length || selected.some(value => !layers.has(value))) throw new RepoDiffQueryError("Invalid diff layers.");
  const paths = url.searchParams.getAll("file");
  if (paths.length > 200) throw new RepoDiffQueryError("At most 200 file filters are allowed.");
  const normalizedBase = resolve(rawPath);
  for (const filePath of paths) {
    if (
      !filePath
      || filePath.length > 4096
      || isAbsolute(filePath)
      || /[\0\\*?\[\]:]/u.test(filePath)
      || filePath === "."
      || filePath.split("/").some((segment) => segment === "..")
    ) {
      throw new RepoDiffQueryError("file must be a literal relative path within the worktree.");
    }
    const child = relative(normalizedBase, resolve(normalizedBase, filePath));
    if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new RepoDiffQueryError("file must stay within the worktree.");
  }
  const refs = ["baseRef", "compareRef"] as const;
  for (const ref of refs) {
    const value = url.searchParams.get(ref);
    if (value !== null && (!value || value.length > 256 || value.startsWith("-") || /[\0\r\n]/u.test(value))) throw new RepoDiffQueryError("Invalid Git ref.");
  }
  const tier = url.searchParams.get("tier") ?? "patch";
  if (tier !== "patch" && tier !== "summary") throw new RepoDiffQueryError("tier must be patch or summary.");
  return {
    rawPath,
    layers: selected as RepoDiffSnapshotOptions["layers"],
    paths,
    ...(url.searchParams.has("baseRef") ? { baseRef: url.searchParams.get("baseRef")! } : {}),
    ...(url.searchParams.has("compareRef") ? { compareRef: url.searchParams.get("compareRef")! } : {}),
    tier,
  };
}

/** Absolute worktree identity and literal repository-relative filters only. */
export async function parseRepoDiffRead(url: URL): Promise<RepoDiffSnapshotOptions> {
  const parsed = parseRepoDiffQueryParams(url);
  // A missing/unreadable/non-directory worktree is a failure, never a successful empty diff.
  let worktreePath: string;
  try {
    worktreePath = await realpath(parsed.rawPath);
    if (!(await stat(worktreePath)).isDirectory()) {
      throw new RepoDiffPathError(400, "invalid_repo_diff_query", "path must be a directory.");
    }
  } catch (error) {
    if (error instanceof RepoDiffPathError) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new RepoDiffPathError(404, "repo_diff_path_not_found", "worktree path does not exist or is not a directory.");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new RepoDiffPathError(403, "repo_diff_path_unreadable", "worktree path is not readable.");
    }
    // Any other filesystem resolution failure (such as ELOOP symlink loops) is classified as a
    // path-resolution failure so restricted callers still receive a uniform denial.
    throw new RepoDiffPathError(503, "repo_diff_unavailable", "worktree path could not be resolved.");
  }
  return {
    worktreePath,
    layers: parsed.layers,
    ...(parsed.paths.length ? { paths: [...new Set(parsed.paths)] } : {}),
    ...(parsed.baseRef !== undefined ? { baseRef: parsed.baseRef } : {}),
    ...(parsed.compareRef !== undefined ? { compareRef: parsed.compareRef } : {}),
    limits: { ...REPO_DIFF_READ_LIMITS, includeRawPatch: parsed.tier === "patch", includeParsedHunks: parsed.tier === "patch" },
  };
}

export function createCoreRepoDiffRead(run: typeof runRepoServiceJson = runRepoServiceJson): RepoDiffRead {
  return options => getRepoDiffSnapshot({
  ...options,
  // null disables the legacy spawn fallback, including implicit cargo run.
  nativeDiff: async request => {
    const value = await run(null, request, 6_500, "diff") as RepoDiffResponse;
    if (value?.schema !== "openscout.repo.diff/v1" || value.worktreePath !== request.worktreePath || !Array.isArray(value.layers)) throw new Error("Invalid repo diff identity or schema.");
    return value;
  },
  });
}
export const readCoreRepoDiff = createCoreRepoDiffRead();

/** Coalesce nothing across identities; refuse overload rather than queue patches. */
export function createRepoDiffReadHandler(read: RepoDiffRead = readCoreRepoDiff) {
  let active = 0;
  return async (
    url: URL,
    permits?: (repo: string) => boolean,
    policy?: { restricted?: boolean },
  ): Promise<{ status: number; body: unknown }> => {
    if (active >= 2) return { status: 503, body: { error: "repo_diff_busy", retryable: true } };
    active++;
    const maskFilesystemErrors = policy?.restricted ?? Boolean(permits);
    try {
      // Pure syntactic validation runs before any filesystem I/O (zero filesystem disclosure).
      parseRepoDiffQueryParams(url);
      const options = await parseRepoDiffRead(url);
      // Canonical-path authorization runs after realpath() so macOS system symlinks (/var -> /private/var)
      // resolve cleanly while symlink escapes outside policy are denied.
      if (permits && !permits(options.worktreePath)) {
        return { status: 403, body: { error: "principal_policy_denied" } };
      }
      // Belt-and-suspenders canonical file-filter containment after authorization, before backend dispatch.
      for (const filePath of options.paths ?? []) {
        const child = relative(options.worktreePath, resolve(options.worktreePath, filePath));
        if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
          throw new RepoDiffQueryError("file must stay within the worktree.");
        }
      }
      const snapshot = await read(options);
      return { status: 200, body: { ...snapshot, scope: { kind: "worktree", label: "Worktree diff", worktreePath: options.worktreePath, filteredPaths: options.paths ?? [] } } };
    } catch (error) {
      if (error instanceof RepoDiffQueryError) {
        return { status: 400, body: { error: "invalid_repo_diff_query" } };
      }
      if (error instanceof RepoDiffPathError) {
        // For policy-restricted callers, any unresolved/non-directory filesystem failure before
        // canonical policy proof returns an indistinguishable 403 denial (no existence/type oracle).
        if (maskFilesystemErrors) {
          return { status: 403, body: { error: "principal_policy_denied" } };
        }
        return { status: error.status, body: { error: error.code } };
      }
      return { status: 503, body: { error: "repo_diff_unavailable" } };
    } finally { active--; }
  };
}
