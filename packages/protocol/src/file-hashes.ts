/**
 * Settled file-hash caching and optimistic concurrency (`if_match`) guards.
 *
 * Filesystems with coarse timestamp resolution (or two rapid writes of identical
 * byte length within one clock tick) can share the same `(size, mtimeMs)` tuple
 * despite different contents. A cached digest keyed by `(size, mtimeMs)` is
 * trusted again only when it was computed at least `FILE_TIME_SETTLED_MS` (3 s)
 * after `mtimeMs`.
 */

export const FILE_TIME_SETTLED_MS = 3_000;

export interface CachedFileHashEntry {
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** Wall-clock timestamp (`Date.now()`) when the file bytes were hashed. */
  readonly hashedAtMs: number;
}

/**
 * Returns `true` only when `cached` matches `(currentSize, currentMtimeMs)` AND
 * the bytes were hashed strictly after the mtime settlement window.
 */
export function keptHashHolds(
  cached: CachedFileHashEntry | null | undefined,
  currentSize: number,
  currentMtimeMs: number,
  settlementMs: number = FILE_TIME_SETTLED_MS,
): boolean {
  if (!cached) return false;
  if (!cached.sha256) return false;
  if (cached.size !== currentSize || cached.mtimeMs !== currentMtimeMs) return false;
  return cached.hashedAtMs >= currentMtimeMs + Math.max(0, settlementMs);
}

export type IfMatchCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "conflict";
      readonly executionStatus: "not_executed";
      readonly path?: string;
      readonly expectedSha256: string;
      readonly currentSha256: string;
      readonly message: string;
    };

/**
 * Verifies an optimistic-concurrency `if_match` SHA-256 digest before writing
 * a file that a human may have co-edited in the browser.
 */
export function verifyIfMatchSha256(input: {
  expectedSha256: string | null | undefined;
  currentSha256: string;
  path?: string;
}): IfMatchCheckResult {
  const expected = input.expectedSha256?.trim().toLowerCase();
  if (!expected) return { ok: true };
  const current = input.currentSha256.trim().toLowerCase();
  if (expected === current) return { ok: true };
  const target = input.path ? `"${input.path}"` : "artifact file";
  return {
    ok: false,
    code: "conflict",
    executionStatus: "not_executed",
    ...(input.path ? { path: input.path } : {}),
    expectedSha256: expected,
    currentSha256: current,
    message: `Write refused because ${target} changed since it was read (expected ${expected.slice(0, 12)}, current ${current.slice(0, 12)}). Re-read the file and merge before writing.`,
  };
}

/**
 * Computes the sorted list of relative paths touched since `baselineHashes`
 * (`changed_files`), including modified and newly added files.
 */
export function detectChangedArtifactFiles(
  baselineHashes: Readonly<Record<string, string>>,
  currentHashes: Readonly<Record<string, string>>,
): string[] {
  const changed = new Set<string>();
  for (const [path, currentSha] of Object.entries(currentHashes)) {
    if (baselineHashes[path] !== currentSha) {
      changed.add(path);
    }
  }
  for (const path of Object.keys(baselineHashes)) {
    if (!(path in currentHashes)) {
      changed.add(path);
    }
  }
  return [...changed].sort((a, b) => a.localeCompare(b));
}
