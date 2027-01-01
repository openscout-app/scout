/**
 * The Scout build a node runs, and how two nodes' builds compare.
 *
 * Every value here can come from another machine, so a version or a commit is
 * read only when it has the shape of one. Anything else reads as unknown.
 */

export interface ScoutNodeBuild {
  /** Release version, such as `0.11.2`. Null when the node does not say. */
  version: string | null;
  /** Commit the running build was made from. Null when the node does not say. */
  buildSha: string | null;
}

/** Where the other node's build stands relative to this one. */
export const SCOUT_BUILD_DRIFTS = ["behind", "ahead", "different", "match", "unknown"] as const;
export type ScoutBuildDrift = (typeof SCOUT_BUILD_DRIFTS)[number];

export const UNKNOWN_SCOUT_NODE_BUILD: Readonly<ScoutNodeBuild> = Object.freeze({ version: null, buildSha: null });

const VERSION_PATTERN = /^v?\d[0-9A-Za-z.+-]{0,63}$/;
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const SEMVER_PATTERN = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHORT_SHA_LENGTH = 7;

function readVersion(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return VERSION_PATTERN.test(text) ? text.replace(/^v/, "") : null;
}

function readSha(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return SHA_PATTERN.test(text) ? text.toLowerCase() : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The build a node record, a node answer or a build object reports. A node
 * older than these fields still states its version in its signed card.
 */
export function readScoutNodeBuild(value: unknown): ScoutNodeBuild {
  const node = record(value);
  if (!node) return { ...UNKNOWN_SCOUT_NODE_BUILD };
  return {
    version: readVersion(node.version) ?? readVersion(record(node.card)?.version),
    buildSha: readSha(node.buildSha),
  };
}

function comparePrerelease(left: string | undefined, right: string | undefined): number {
  if (left === right) return 0;
  // A release sorts after its own prereleases.
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  const a = left.split("."), b = right.split(".");
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = a[index], y = b[index];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x), yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const difference = Number(x) - Number(y);
      if (difference !== 0) return difference;
      continue;
    }
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Order of two versions, or null when either is not a semantic version. */
function compareVersions(left: string, right: string): number | null {
  const a = SEMVER_PATTERN.exec(left), b = SEMVER_PATTERN.exec(right);
  if (!a || !b) return null;
  for (const part of [1, 2, 3]) {
    const difference = Number(a[part]) - Number(b[part]);
    if (difference !== 0) return difference;
  }
  return comparePrerelease(a[4], b[4]);
}

function sameSha(left: string, right: string): boolean {
  return left.startsWith(right) || right.startsWith(left);
}

/**
 * How `peer` stands relative to `local`. A version order decides first. Equal
 * versions built from different commits are `different`, because a commit alone
 * does not say which one is newer.
 */
export function compareScoutBuilds(local: ScoutNodeBuild, peer: ScoutNodeBuild): ScoutBuildDrift {
  const shas = local.buildSha && peer.buildSha ? sameSha(local.buildSha, peer.buildSha) : null;
  if (!local.version || !peer.version) return shas === null ? "unknown" : shas ? "match" : "different";
  const order = compareVersions(peer.version, local.version);
  if (order !== null && order !== 0) return order < 0 ? "behind" : "ahead";
  if (order === null && peer.version !== local.version) return "different";
  return shas === false ? "different" : "match";
}

/** True only when the two builds are known to differ. */
export function isScoutBuildMismatch(drift: ScoutBuildDrift): boolean {
  return drift === "behind" || drift === "ahead" || drift === "different";
}

/** `0.11.2`, or `0.11.2 (abc1234)` when the commit is what tells two builds apart. */
export function formatScoutNodeBuild(build: ScoutNodeBuild, options: { commit?: boolean } = {}): string {
  const sha = build.buildSha?.slice(0, SHORT_SHA_LENGTH);
  if (!build.version) return sha ? `build ${sha}` : "unknown";
  return options.commit && sha ? `${build.version} (${sha})` : build.version;
}
