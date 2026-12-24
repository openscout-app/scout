import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  CLUE_LIMITS,
  clueVerdict,
  formatClueScope,
  parseClue,
  sanitizeGitRemoteHint,
  type ClueVerdict,
  type ClueVerdictInput,
  type ClueVerdictKind,
  type ScoutClue,
} from "@openscout/protocol";
import { resolveOpenScoutHomeForEnv } from "@openscout/runtime/support-paths";

/**
 * Read-only search over the operator's clue files (`scout.clue/v1`) under
 * `$OPENSCOUT_HOME/clues`. The files are the truth: nothing here writes,
 * indexes or deletes. Every hit carries who wrote it, the revision it was
 * true at and a verdict computed now.
 */

const MAX_CLUE_FILES = 2000;
const MAX_CLUE_DEPTH = 6;
const GIT_TIMEOUT_MS = 5000;
const GIT_CONCURRENCY = 8;

export type ClueSearchHit = {
  /** Path of the clue file inside the clues folder, with `/` separators. */
  file: string;
  verdict: ClueVerdictKind;
  reason: ClueVerdict["reason"];
  offered: boolean;
  stale: boolean;
  detail: string;
  changedPaths: string[];
  scope: string;
  project: string;
  branch: string | null;
  revision: string;
  paths: string[];
  author: ScoutClue["author"];
  /** What the file says about itself. Nothing checks it against a signed record. */
  trust: ScoutClue["trust"];
  trustVerified: false;
  source: string[];
  written: string;
  expires: string;
  body: string;
};

export type ClueSearchResult = {
  q: string;
  source: "clues";
  hitCount: number;
  hits: ClueSearchHit[];
  /** Matching clues left out because they are stale. Listed with `--stale`. */
  hidden: { moved: number; expired: number; orphaned: number };
  /** Files that are not valid clues. Never offered. */
  malformed: Array<{ file: string; errors: string[] }>;
  /** True when the folder holds more files than one search reads. */
  truncated: boolean;
};

export type ClueSearchInput = {
  q: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  includeStale?: boolean;
  limit?: number;
  project?: string;
  harness?: string[];
  /** Only clues written within this many hours. */
  windowHours?: number;
  now?: number;
};

export function resolveCluesDirectory(env: NodeJS.ProcessEnv): string {
  return join(resolveOpenScoutHomeForEnv(env), "clues");
}

function listClueFiles(root: string): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  const walk = (directory: string, prefix: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.name.startsWith(".")) continue;
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      // Symbolic links are skipped: the folder holds plain files only.
      if (entry.isDirectory()) {
        if (depth < MAX_CLUE_DEPTH) walk(join(directory, entry.name), relativePath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        if (files.length >= MAX_CLUE_FILES) {
          truncated = true;
          return;
        }
        files.push(relativePath);
      }
    }
  };
  walk(root, "", 0);
  return { files, truncated };
}

type GitResult = { ok: boolean; stdout: string };

function git(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? "") }),
    );
  });
}

type Repository = {
  /** Top level of the work tree. Every later Git call runs here, so pathspecs mean repository paths. */
  root: string;
  head: string;
  branch: string | null;
  projects: Set<string>;
  defaultBranchRef: string | null;
};

/** The repository at `cwd`, or null when `cwd` is not inside a Git work tree with a commit. */
async function observeRepository(cwd: string): Promise<Repository | null> {
  const head = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head.ok || !head.stdout.trim()) return null;
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  const root = top.ok ? top.stdout.replace(/\r?\n$/, "") : "";
  if (!root) return null;
  const remotes = await git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"]);
  const projects = new Set<string>();
  for (const line of remotes.stdout.split("\n")) {
    const url = line.trim().split(/\s+/).slice(1).join(" ");
    const hint = url ? sanitizeGitRemoteHint(url) : null;
    if (hint) projects.add(hint);
  }
  const branch = await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const defaultBranch = await git(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  return {
    root,
    head: head.stdout.trim(),
    branch: branch.ok ? branch.stdout.trim() || null : null,
    projects,
    defaultBranchRef: defaultBranch.ok ? defaultBranch.stdout.trim() || null : null,
  };
}

async function observeBranch(repository: Repository, branch: string): Promise<ClueVerdictInput["branch"]> {
  const cwd = repository.root;
  if (repository.branch === branch) return "present";
  let ref: string | null = null;
  for (const candidate of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    if ((await git(cwd, ["show-ref", "--verify", "--quiet", candidate])).ok) {
      ref = candidate;
      break;
    }
  }
  if (!ref) return "gone";
  const defaultRef = repository.defaultBranchRef;
  if (defaultRef && defaultRef !== `refs/remotes/origin/${branch}`) {
    if ((await git(cwd, ["merge-base", "--is-ancestor", ref, defaultRef])).ok) return "merged";
  }
  return "present";
}

/** Observes the facts `clueVerdict` needs. Decides nothing itself. */
async function observeClue(
  clue: ScoutClue,
  repository: Repository | null,
  now: number,
): Promise<ClueVerdictInput> {
  // An expired clue needs no repository, and a clue for another project has none here.
  if (now >= clue.expiresAt || !repository || !repository.projects.has(clue.project)) return { now };
  const cwd = repository.root;
  const input: ClueVerdictInput = { now, currentRev: repository.head };
  if (clue.branch) input.branch = await observeBranch(repository, clue.branch);
  if (repository.head === clue.revision) return input;
  const known = await git(cwd, ["cat-file", "-e", `${clue.revision}^{commit}`]);
  if (!known.ok) {
    input.revisionIsAncestor = false;
    return input;
  }
  input.revisionIsAncestor = (await git(cwd, ["merge-base", "--is-ancestor", clue.revision, repository.head])).ok;
  if (clue.paths.length > 0) {
    // Literal pathspecs: a clue path is a path, never pathspec magic. NUL-separated
    // output keeps names Git would otherwise quote, and they are not trimmed.
    const diff = await git(cwd, [
      "--literal-pathspecs", "diff", "--name-only", "-z", "--no-renames", clue.revision, repository.head, "--", ...clue.paths,
    ]);
    if (diff.ok) input.changedFiles = diff.stdout.split("\0").filter((name) => name.length > 0);
  } else {
    input.changedFiles = [];
  }
  return input;
}

function matchesQuery(q: string, file: string, clue: ScoutClue): boolean {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = [
    file,
    clue.body,
    clue.project,
    clue.branch ?? "",
    formatClueScope(clue.scope),
    clue.author.harness,
    clue.author.agent ?? "",
    ...clue.paths,
    ...clue.source,
  ].join("\n").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

const VERDICT_ORDER: Record<ClueVerdictKind, number> = { fresh: 0, unverifiable: 1, moved: 2, orphaned: 3, expired: 4 };

export async function searchClues(input: ClueSearchInput): Promise<ClueSearchResult> {
  const now = input.now ?? Date.now();
  const root = resolveCluesDirectory(input.env);
  const result: ClueSearchResult = {
    q: input.q,
    source: "clues",
    hitCount: 0,
    hits: [],
    hidden: { moved: 0, expired: 0, orphaned: 0 },
    malformed: [],
    truncated: false,
  };

  const matched: Array<{ file: string; clue: ScoutClue }> = [];
  const listing = listClueFiles(root);
  result.truncated = listing.truncated;
  for (const file of listing.files) {
    const path = join(root, file);
    let parsed: ReturnType<typeof parseClue>;
    try {
      if (statSync(path).size > CLUE_LIMITS.fileBytes) {
        parsed = { ok: false, errors: [`clue file exceeds ${CLUE_LIMITS.fileBytes} bytes`] };
      } else {
        parsed = parseClue(readFileSync(path, "utf8"));
      }
    } catch {
      parsed = { ok: false, errors: ["clue file could not be read"] };
    }
    if (!parsed.ok) {
      result.malformed.push({ file, errors: parsed.errors });
      continue;
    }
    const clue = parsed.clue;
    if (input.project && clue.project !== input.project && clue.project.split("/").pop() !== input.project) continue;
    if (input.harness?.length && !input.harness.includes(clue.author.harness)) continue;
    if (input.windowHours != null && clue.writtenAt < now - input.windowHours * 60 * 60 * 1000) continue;
    if (matchesQuery(input.q, file, clue)) matched.push({ file, clue });
  }
  if (matched.length === 0) return result;

  const repository = await observeRepository(input.cwd);
  const hits: ClueSearchHit[] = [];
  // Git is the slow part. Observe a few clues at a time; the verdicts stay in file order.
  const observed: ClueVerdictInput[] = new Array(matched.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(GIT_CONCURRENCY, matched.length) }, async () => {
    while (cursor < matched.length) {
      const index = cursor;
      cursor += 1;
      observed[index] = await observeClue(matched[index]!.clue, repository, now);
    }
  }));
  for (const [index, { file, clue }] of matched.entries()) {
    const outcome = clueVerdict(clue, observed[index]!);
    if (outcome.stale && !input.includeStale) {
      result.hidden[outcome.verdict as keyof ClueSearchResult["hidden"]] += 1;
      continue;
    }
    hits.push({
      file,
      verdict: outcome.verdict,
      reason: outcome.reason,
      offered: outcome.offered,
      stale: outcome.stale,
      detail: outcome.detail,
      changedPaths: outcome.changedPaths,
      scope: formatClueScope(clue.scope),
      project: clue.project,
      branch: clue.branch,
      revision: clue.revision,
      paths: clue.paths,
      author: clue.author,
      trust: clue.trust,
      trustVerified: false,
      source: clue.source,
      written: new Date(clue.writtenAt).toISOString(),
      expires: new Date(clue.expiresAt).toISOString(),
      body: clue.body,
    });
  }
  hits.sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] || b.written.localeCompare(a.written) || a.file.localeCompare(b.file));
  result.hits = hits.slice(0, input.limit ?? 20);
  result.hitCount = result.hits.length;
  return result;
}

function verdictLabel(hit: ClueSearchHit): string {
  return hit.verdict === "unverifiable" ? "unverified" : hit.verdict;
}

/**
 * Clue files are untrusted text. Nothing from one reaches a terminal with its
 * C0 or C1 control characters (escape sequences, carriage returns, bells).
 */
export function printable(value: string): string {
  return value.replace(/\t/g, " ").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "\uFFFD");
}

function formatClueHit(hit: ClueSearchHit, index: number): string {
  const author = [hit.author.harness, hit.author.agent].filter(Boolean).join("/");
  const lines = [
    `${index + 1}. [${verdictLabel(hit)}] ${hit.file}`,
    `   ${hit.detail}`,
    `   project=${hit.project} scope=${hit.scope}${hit.branch ? ` branch=${hit.branch}` : ""} revision=${hit.revision.slice(0, 12)}`,
    `   author=${author} trust=${hit.trust} (self-declared) written=${hit.written} expires=${hit.expires}`,
  ];
  if (hit.paths.length > 0) lines.push(`   paths=${hit.paths.join(", ")}`);
  if (hit.changedPaths.length > 0) lines.push(`   changed=${hit.changedPaths.join(", ")}`);
  if (hit.source.length > 0) lines.push(`   source=${hit.source.join(", ")}`);
  return [
    ...lines.map(printable),
    ...hit.body.split(/\r?\n/).map((line) => `   | ${printable(line)}`),
  ].join("\n");
}

export function formatClueSearch(result: ClueSearchResult): string {
  const lines = [`${result.hitCount} clue(s)${result.q ? ` for ${JSON.stringify(result.q)}` : ""}`];
  if (result.hits.length > 0) lines.push("", ...result.hits.map(formatClueHit));
  const hidden = (Object.entries(result.hidden) as Array<[string, number]>).filter(([, count]) => count > 0);
  if (hidden.length > 0) {
    const total = hidden.reduce((sum, [, count]) => sum + count, 0);
    lines.push("", `${total} stale clue(s) not shown (${hidden.map(([kind, count]) => `${count} ${kind}`).join(", ")}). Add --stale to list them.`);
  }
  if (result.malformed.length > 0) {
    lines.push("", `${result.malformed.length} file(s) are not valid clues and were skipped:`);
    lines.push(...result.malformed.map((entry) => printable(`   ${entry.file}: ${entry.errors[0] ?? "invalid"}`)));
  }
  if (result.truncated) {
    lines.push("", `Only the first ${MAX_CLUE_FILES} clue files were read; the folder holds more.`);
  }
  return lines.join("\n");
}
