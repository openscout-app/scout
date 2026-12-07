/**
 * The `has:open-pr` label provider for `agents.call`.
 *
 * An agent gets `has:open-pr` and `pr:<number>` for each open pull request
 * whose head branch is the branch its checkout is on. The branch comes from
 * the agent's card or endpoint when known, else from the checkout's
 * `.git/HEAD`; the repository from the checkout's `origin` URL. Both are read
 * as files, never with `git`. Open pull requests come from one
 * `gh pr list` per repository, held 60 s. An agent on its repository's
 * default branch, on a detached HEAD, or without a GitHub `origin` gets no
 * label. When `gh` is missing or fails, the provider gives no labels and a
 * warning; the call goes on.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AgentLabelProvider, AgentLabelProviderResult, AgentLabelProviderSubject } from "./agent-label-select.js";
import { execSystemFile } from "./system-probes/exec.js";

export interface OpenPullRequest {
  readonly number: number;
  readonly headRefName: string;
  readonly url?: string;
  readonly title?: string;
  readonly isDraft?: boolean;
  /** A pull request from a fork: its head branch name says nothing about this repository's branches. */
  readonly isCrossRepository?: boolean;
}

export interface GitCheckoutInfo {
  /** The checked-out branch; undefined on a detached HEAD. */
  readonly branch?: string;
  /** `owner/name` of a GitHub `origin`, if any. */
  readonly repo?: string;
  /** The remote's default branch, when `refs/remotes/origin/HEAD` names it. */
  readonly defaultBranch?: string;
}

export type GhExec = (args: readonly string[]) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export interface OpenPullRequestLabelProviderOptions {
  /** Runs `gh` with these arguments. Default: the runtime's sanctioned `execSystemFile`. */
  readonly exec?: GhExec;
  /** Reads a text file, or undefined when it is missing. Default: `fs.readFile`. */
  readonly readText?: (path: string) => Promise<string | undefined>;
  /** Whether a path is a directory, a file, or missing. Default: `fs.stat`. */
  readonly kind?: (path: string) => Promise<"dir" | "file" | undefined>;
  readonly now?: () => number;
  /** How long one repository's pull request list is reused. Default 60 s. */
  readonly cacheMs?: number;
}

const GH_TIMEOUT_MS = 15_000;
const GH_PR_FIELDS = "number,headRefName,url,title,isDraft,isCrossRepository";
/** Directories walked up from a cwd to find its checkout. */
const MAX_WALK_UP = 12;

async function defaultReadText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function defaultKind(path: string): Promise<"dir" | "file" | undefined> {
  try {
    const info = await stat(path);
    return info.isDirectory() ? "dir" : info.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

const defaultGhExec: GhExec = async (args) => execSystemFile("gh", args, {
  timeoutMs: GH_TIMEOUT_MS,
  env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
  probeId: "agents-call-open-pr",
});

/** The branch a `HEAD` file names, or undefined for a detached HEAD. */
export function parseGitHead(text: string | undefined): string | undefined {
  const match = text?.trim().match(/^ref:\s*refs\/heads\/(.+)$/);
  return match?.[1]?.trim() || undefined;
}

/** `owner/name` of a GitHub remote URL (ssh, scp-style, https, git), or undefined. */
export function parseGitHubRepo(url: string | undefined): string | undefined {
  const raw = url?.trim();
  if (!raw) return undefined;
  const patterns = [
    /^(?:[^@\s/]+@)?github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
    /^(?:ssh|git\+ssh|git|https?):\/\/(?:[^@\s/]+@)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  ];
  for (const pattern of patterns) {
    const match = raw.match(pattern);
    if (!match) continue;
    const [owner, name] = [match[1]!, match[2]!];
    if (/^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(name)) return `${owner}/${name}`;
  }
  return undefined;
}

/** The `url` of `[remote "origin"]` in a git config file. */
export function parseOriginUrl(config: string | undefined): string | undefined {
  if (!config) return undefined;
  let inOrigin = false;
  for (const rawLine of config.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = line.match(/^\[\s*([^\s\]"]+)(?:\s+"([^"]*)")?\s*\]$/);
    if (section) {
      inOrigin = section[1]!.toLowerCase() === "remote" && section[2] === "origin";
      continue;
    }
    if (!inOrigin) continue;
    const entry = line.match(/^url\s*=\s*(.+)$/i);
    if (entry) return entry[1]!.trim().replace(/^"(.*)"$/, "$1");
  }
  return undefined;
}

/**
 * Read a checkout's branch, GitHub repository and default branch from its
 * files. Walks up from `start` to the first `.git`; a `.git` file (linked
 * worktree, submodule) points at its git dir, and a `commondir` file there at
 * the shared one, where `config` lives.
 */
export async function readGitCheckout(
  start: string,
  io: { readText?: (path: string) => Promise<string | undefined>; kind?: (path: string) => Promise<"dir" | "file" | undefined> } = {},
): Promise<GitCheckoutInfo | undefined> {
  const readText = io.readText ?? defaultReadText;
  const kind = io.kind ?? defaultKind;
  if (!isAbsolute(start)) return undefined;
  let dir = resolve(start);
  let gitDir: string | undefined;
  for (let depth = 0; depth <= MAX_WALK_UP; depth++) {
    const dotGit = join(dir, ".git");
    const found = await kind(dotGit);
    if (found === "dir") { gitDir = dotGit; break; }
    if (found === "file") {
      const pointer = (await readText(dotGit))?.trim().match(/^gitdir:\s*(.+)$/)?.[1]?.trim();
      if (!pointer) return undefined;
      gitDir = resolve(dir, pointer);
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!gitDir) return undefined;
  const common = (await readText(join(gitDir, "commondir")))?.trim();
  const commonDir = common ? resolve(gitDir, common) : gitDir;
  const branch = parseGitHead(await readText(join(gitDir, "HEAD")));
  const repo = parseGitHubRepo(parseOriginUrl(await readText(join(commonDir, "config"))));
  const originHead = (await readText(join(commonDir, "refs", "remotes", "origin", "HEAD")))?.trim().match(/^ref:\s*refs\/remotes\/origin\/(.+)$/)?.[1];
  return {
    ...(branch ? { branch } : {}),
    ...(repo ? { repo } : {}),
    ...(originHead ? { defaultBranch: originHead.trim() } : {}),
  };
}

function shortError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Build the `has:open-pr` / `pr:<number>` provider. */
export function createOpenPullRequestLabelProvider(options: OpenPullRequestLabelProviderOptions = {}): AgentLabelProvider & {
  /** Drop the cached lists (tests). */
  clearCache(): void;
} {
  const exec = options.exec ?? defaultGhExec;
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 60_000;
  const cache = new Map<string, { at: number; value: Promise<OpenPullRequest[]> }>();

  const openPulls = (repo: string): Promise<OpenPullRequest[]> => {
    const held = cache.get(repo);
    if (held && now() - held.at < cacheMs) return held.value;
    const value = (async () => {
      const result = await exec(["pr", "list", "--repo", repo, "--state", "open", "--limit", "500", "--json", GH_PR_FIELDS]);
      if (result.exitCode !== 0) {
        throw new Error(`gh exited ${result.exitCode}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ""}`);
      }
      const parsed = JSON.parse(result.stdout) as unknown;
      if (!Array.isArray(parsed)) throw new Error("gh pr list did not return a list");
      return parsed.flatMap((row): OpenPullRequest[] => {
        const pr = row as Record<string, unknown>;
        return typeof pr.number === "number" && typeof pr.headRefName === "string"
          ? [{
              number: pr.number,
              headRefName: pr.headRefName,
              ...(typeof pr.url === "string" ? { url: pr.url } : {}),
              ...(typeof pr.title === "string" ? { title: pr.title } : {}),
              ...(typeof pr.isDraft === "boolean" ? { isDraft: pr.isDraft } : {}),
              ...(typeof pr.isCrossRepository === "boolean" ? { isCrossRepository: pr.isCrossRepository } : {}),
            }]
          : [];
      });
    })();
    cache.set(repo, { at: now(), value });
    // A failure is not reused: the next call tries again.
    value.catch(() => { if (cache.get(repo)?.value === value) cache.delete(repo); });
    return value;
  };

  return {
    id: "open-pr",
    keys: ["has", "pr"],
    clearCache: () => cache.clear(),
    async resolve(subjects: readonly AgentLabelProviderSubject[]): Promise<AgentLabelProviderResult> {
      const io = { readText: options.readText, kind: options.kind };
      const checkouts = new Map<string, { branch?: string; repo: string; defaultBranch?: string }>();
      for (const subject of subjects) {
        if (!subject.local) continue;
        for (const path of subject.checkoutPaths) {
          const info = await readGitCheckout(path, io).catch(() => undefined);
          if (!info?.repo) continue;
          const branch = subject.branch?.trim() || info.branch;
          checkouts.set(subject.agentId, {
            repo: info.repo,
            ...(branch ? { branch } : {}),
            ...(info.defaultBranch ? { defaultBranch: info.defaultBranch } : {}),
          });
          break;
        }
      }
      const repos = [...new Set([...checkouts.values()].filter((c) => c.branch && c.branch !== c.defaultBranch).map((c) => c.repo))];
      const pullsByRepo = new Map<string, OpenPullRequest[]>();
      const warnings: string[] = [];
      await Promise.all(repos.map(async (repo) => {
        try {
          pullsByRepo.set(repo, await openPulls(repo));
        } catch (error) {
          warnings.push(`has:open-pr: gh pr list --repo ${repo} failed (${shortError(error)}); its agents get no pr labels.`);
        }
      }));
      const labels = new Map<string, Array<readonly [string, string?]>>();
      for (const [agentId, checkout] of checkouts) {
        if (!checkout.branch || checkout.branch === checkout.defaultBranch) continue;
        const matches = (pullsByRepo.get(checkout.repo) ?? [])
          .filter((pr) => pr.headRefName === checkout.branch && pr.isCrossRepository !== true);
        if (!matches.length) continue;
        labels.set(agentId, [["has", "open-pr"], ...matches.map((pr) => ["pr", String(pr.number)] as const)]);
      }
      return { labels, warnings: warnings.sort() };
    },
  };
}
