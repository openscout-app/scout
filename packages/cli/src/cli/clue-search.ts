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
  trust: ScoutClue["trust"];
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

function listClueFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (directory: string, prefix: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= MAX_CLUE_FILES) return;
      if (entry.name.startsWith(".")) continue;
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      // Symbolic links are skipped: the folder holds plain files only.
      if (entry.isDirectory()) {
        if (depth < MAX_CLUE_DEPTH) walk(join(directory, entry.name), relativePath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(relativePath);
      }
    }
  };
  walk(root, "", 0);
  return files;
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
  head: string;
  branch: string | null;
  projects: Set<string>;
  defaultBranchRef: string | null;
};

/** The repository at `cwd`, or null when `cwd` is not inside a Git work tree with a commit. */
async function observeRepository(cwd: string): Promise<Repository | null> {
  const head = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head.ok || !head.stdout.trim()) return null;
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
    head: head.stdout.trim(),
    branch: branch.ok ? branch.stdout.trim() || null : null,
    projects,
    defaultBranchRef: defaultBranch.ok ? defaultBranch.stdout.trim() || null : null,
  };
}

async function observeBranch(cwd: string, repository: Repository, branch: string): Promise<ClueVerdictInput["branch"]> {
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
  cwd: string,
  repository: Repository | null,
  now: number,
): Promise<ClueVerdictInput> {
  // An expired clue needs no repository, and a clue for another project has none here.
  if (now >= clue.expiresAt || !repository || !repository.projects.has(clue.project)) return { now };
  const input: ClueVerdictInput = { now, currentRev: repository.head };
  if (clue.branch) input.branch = await observeBranch(cwd, repository, clue.branch);
  if (repository.head === clue.revision) return input;
  const known = await git(cwd, ["cat-file", "-e", `${clue.revision}^{commit}`]);
  if (!known.ok) {
    input.revisionIsAncestor = false;
    return input;
  }
  input.revisionIsAncestor = (await git(cwd, ["merge-base", "--is-ancestor", clue.revision, repository.head])).ok;
  if (clue.paths.length > 0) {
    const diff = await git(cwd, ["diff", "--name-only", clue.revision, repository.head, "--", ...clue.paths]);
    if (diff.ok) input.changedFiles = diff.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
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
  };

  const matched: Array<{ file: string; clue: ScoutClue }> = [];
  for (const file of listClueFiles(root)) {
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
  for (const { file, clue } of matched) {
    const outcome = clueVerdict(clue, await observeClue(clue, input.cwd, repository, now));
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

function formatClueHit(hit: ClueSearchHit, index: number): string {
  const author = [hit.author.harness, hit.author.agent].filter(Boolean).join("/");
  const lines = [
    `${index + 1}. [${verdictLabel(hit)}] ${hit.file}`,
    `   ${hit.detail}`,
    `   project=${hit.project} scope=${hit.scope}${hit.branch ? ` branch=${hit.branch}` : ""} revision=${hit.revision.slice(0, 12)}`,
    `   author=${author} trust=${hit.trust} written=${hit.written} expires=${hit.expires}`,
  ];
  if (hit.paths.length > 0) lines.push(`   paths=${hit.paths.join(", ")}`);
  if (hit.changedPaths.length > 0) lines.push(`   changed=${hit.changedPaths.join(", ")}`);
  if (hit.source.length > 0) lines.push(`   source=${hit.source.join(", ")}`);
  lines.push(...hit.body.split("\n").map((line) => `   | ${line}`));
  return lines.join("\n");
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
    lines.push(...result.malformed.map((entry) => `   ${entry.file}: ${entry.errors[0] ?? "invalid"}`));
  }
  return lines.join("\n");
}
