#!/usr/bin/env bun
/**
 * Deterministic upstream harness-adapter delta extractor for OpenScout.
 *
 * Fetches only commits and file patches touching curated harness-interaction
 * paths in upstream category leaders (pingdotgg/t3code, stablyai/orca),
 * groups deltas by harness category, and writes a compact JSON + Markdown
 * triage packet for a short focused agentic intake session.
 *
 * Zero LLM tokens. Zero changes to Classic Sessions.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface SyncCategory {
  id: string;
  label: string;
  watchGlobs: string[];
  scoutTargets: string[];
}

export interface UpstreamRepoSpec {
  id: string;
  name: string;
  repo: string;
  branch: string;
  lastSyncedSha: string | null;
  lastSyncedAt: string | null;
  excludeGlobs: string[];
  categories: SyncCategory[];
}

export interface HarnessSyncManifest {
  schemaVersion: number;
  description: string;
  defaultWindowDays: number;
  upstreams: UpstreamRepoSpec[];
}

export interface GhCommitSummary {
  sha: string;
  date: string;
  author: string;
  subject: string;
  url: string;
}

export interface MatchedFileDelta {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  categories: string[];
  scoutTargets: string[];
  patch?: string;
}

export interface UpstreamDeltaPacket {
  id: string;
  name: string;
  repo: string;
  branch: string;
  baseRef: string;
  headSha: string;
  headDate: string;
  totalCommitsScanned: number;
  matchedCommits: Array<GhCommitSummary & { categories: string[]; files: string[] }>;
  categories: Array<{
    id: string;
    label: string;
    scoutTargets: string[];
    files: MatchedFileDelta[];
    commitCount: number;
    additions: number;
    deletions: number;
  }>;
  signals: string[];
}

export interface HarnessSyncPacket {
  generatedAt: string;
  windowDays: number;
  upstreams: UpstreamDeltaPacket[];
}

export interface ExtractOptions {
  manifestPath?: string;
  repoFilter?: string | null;
  sinceDays?: number;
  maxCommitsPerRepo?: number;
  maxPatchCharsPerFile?: number;
  outDir?: string | null;
  advanceCursor?: boolean;
  runner?: (args: string[]) => Promise<string>;
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MANIFEST_PATH = join(SCRIPT_DIR, "manifest.json");

/** Convert a simple git-style glob (`*`, `**`, `?`) into a RegExp. */
export function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

export function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

export function classifyPath(
  path: string,
  spec: Pick<UpstreamRepoSpec, "excludeGlobs" | "categories">,
): { categories: string[]; scoutTargets: string[] } | null {
  if (matchesAnyGlob(path, spec.excludeGlobs)) return null;
  const matchedCategories: string[] = [];
  const targets = new Set<string>();
  for (const cat of spec.categories) {
    if (matchesAnyGlob(path, cat.watchGlobs)) {
      matchedCategories.push(cat.id);
      for (const target of cat.scoutTargets) targets.add(target);
    }
  }
  if (matchedCategories.length === 0) return null;
  return { categories: matchedCategories, scoutTargets: [...targets] };
}

const SIGNAL_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "jsonl/transcript schema", regex: /jsonl|transcript|rollout|response_item|conversation_starts/i },
  { label: "encryption/redaction", regex: /encrypt|fernet|gAAAAA|ciphertext|redact|opaque/i },
  { label: "steer/resume/continuation", regex: /thread\/resume|thread\/read|steer|continuation|resume|fork|rollback/i },
  { label: "compaction/context", regex: /compact|context_window|auto.?memory|summariz/i },
  { label: "permissions/approvals", regex: /approval|permission|tool_decision|sandbox/i },
  { label: "model options/pricing", regex: /gpt-5|claude-opus|claude-sonnet|modelOptions|model_requirements|reasoning_effort/i },
  { label: "ACP/PTY/hooks", regex: /\bacp\b|json-rpc|pty|osc\s*\d+|hook|worktree/i },
];

export function detectHarnessSignals(text: string): string[] {
  const found: string[] = [];
  for (const entry of SIGNAL_PATTERNS) {
    if (entry.regex.test(text)) found.push(entry.label);
  }
  return found;
}

export function truncatePatch(patch: string | undefined, maxChars: number): string | undefined {
  if (!patch) return undefined;
  if (patch.length <= maxChars) return patch;
  return `${patch.slice(0, maxChars)}\n... [truncated ${patch.length - maxChars} chars]`;
}

async function defaultGhRunner(args: string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`gh ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}`);
  }
  return stdout;
}

interface GhApiCommitListEntry {
  sha: string;
  html_url: string;
  commit: {
    message: string;
    author: { name: string; date: string };
  };
}

interface GhApiCompareResponse {
  commits: GhApiCommitListEntry[];
  files: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }>;
}

interface GhApiSingleCommitResponse {
  sha: string;
  html_url: string;
  commit: {
    message: string;
    author: { name: string; date: string };
  };
  files?: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }>;
}

export async function extractUpstreamDelta(
  spec: UpstreamRepoSpec,
  options: {
    sinceDays: number;
    maxCommits: number;
    maxPatchCharsPerFile: number;
    runner: (args: string[]) => Promise<string>;
  },
): Promise<UpstreamDeltaPacket> {
  const { sinceDays, maxCommits, maxPatchCharsPerFile, runner } = options;

  let baseRef: string;
  let headSha = "";
  let headDate = "";
  let commits: GhApiCommitListEntry[] = [];
  let compareFiles: GhApiCompareResponse["files"] = [];

  if (spec.lastSyncedSha) {
    baseRef = spec.lastSyncedSha;
    const raw = await runner(["api", `repos/${spec.repo}/compare/${spec.lastSyncedSha}...${spec.branch}`]);
    const data = JSON.parse(raw) as GhApiCompareResponse;
    commits = data.commits.slice(-maxCommits);
    compareFiles = data.files ?? [];
    const latest = commits.at(-1);
    headSha = latest?.sha ?? spec.lastSyncedSha;
    headDate = latest?.commit.author.date ?? spec.lastSyncedAt ?? new Date().toISOString();
  } else {
    const sinceIso = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000).toISOString();
    const rawList = await runner([
      "api",
      `repos/${spec.repo}/commits?sha=${encodeURIComponent(spec.branch)}&since=${encodeURIComponent(sinceIso)}&per_page=${Math.min(maxCommits, 100)}`,
    ]);
    const listed = JSON.parse(rawList) as GhApiCommitListEntry[];
    if (listed.length === 0) {
      return {
        id: spec.id,
        name: spec.name,
        repo: spec.repo,
        branch: spec.branch,
        baseRef: `since:${sinceIso.slice(0, 10)}`,
        headSha: "",
        headDate: sinceIso,
        totalCommitsScanned: 0,
        matchedCommits: [],
        categories: [],
        signals: [],
      };
    }
    const oldest = listed.at(-1)!;
    const newest = listed[0]!;
    baseRef = `${oldest.sha.slice(0, 12)}~1 (${sinceDays}d window)`;
    headSha = newest.sha;
    headDate = newest.commit.author.date;

    if (listed.length === 1) {
      const singleRaw = await runner(["api", `repos/${spec.repo}/commits/${newest.sha}`]);
      const single = JSON.parse(singleRaw) as GhApiSingleCommitResponse;
      commits = [newest];
      compareFiles = single.files ?? [];
    } else {
      const rawCompare = await runner(["api", `repos/${spec.repo}/compare/${oldest.sha}...${newest.sha}`]);
      const data = JSON.parse(rawCompare) as GhApiCompareResponse;
      commits = data.commits.slice(-maxCommits);
      compareFiles = data.files ?? [];
    }
  }

  const matchedFiles: MatchedFileDelta[] = [];
  for (const file of compareFiles) {
    const classified = classifyPath(file.filename, spec);
    if (!classified) continue;
    matchedFiles.push({
      filename: file.filename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      categories: classified.categories,
      scoutTargets: classified.scoutTargets,
      patch: truncatePatch(file.patch, maxPatchCharsPerFile),
    });
  }

  // Pull per-commit file lists for commits whose subject or recent range likely touched watched paths
  // Keep API calls tiny: filter commit list via compare's matched file basenames / harness keywords first,
  // or inspect up to 25 recent commits cleanly.
  const matchedFileSet = new Set(matchedFiles.map((f) => f.filename));
  const candidateCommits = commits.filter((c) => {
    const subj = c.commit.message.split("\n")[0] ?? "";
    return /codex|claude|acp|pty|hook|cursor|opencode|antigravity|adapter|session|thread|steer|resume|compact|model|transcript|jsonl|harness|cli/i.test(subj);
  });

  const matchedCommits: UpstreamDeltaPacket["matchedCommits"] = [];
  for (const commit of candidateCommits.slice(-30)) {
    const subject = commit.commit.message.split("\n")[0] ?? "";
    const inferredCategories = spec.categories
      .filter((cat) => {
        if (cat.id === "codex" && /codex/i.test(subject)) return true;
        if (cat.id === "claude" && /claude/i.test(subject)) return true;
        if (cat.id === "acp" && /\bacp\b/i.test(subject)) return true;
        if (cat.id === "pty-hooks" && /pty|hook|terminal|launch|worktree/i.test(subject)) return true;
        if (cat.id === "other-harnesses" && /antigravity|cursor|opencode|cline|\bpi\b/i.test(subject)) return true;
        if (cat.id === "session-control" && /steer|resume|continuation|turn|session|thread|recovery/i.test(subject)) return true;
        return false;
      })
      .map((c) => c.id);

    matchedCommits.push({
      sha: commit.sha.slice(0, 10),
      date: commit.commit.author.date.slice(0, 10),
      author: commit.commit.author.name,
      subject,
      url: commit.html_url,
      categories: inferredCategories.length > 0 ? inferredCategories : ["general"],
      files: [],
    });
  }

  const byCategory: UpstreamDeltaPacket["categories"] = [];
  for (const cat of spec.categories) {
    const files = matchedFiles
      .filter((f) => f.categories.includes(cat.id))
      .sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions));
    if (files.length === 0) continue;
    const catCommits = matchedCommits.filter((c) => c.categories.includes(cat.id));
    byCategory.push({
      id: cat.id,
      label: cat.label,
      scoutTargets: cat.scoutTargets,
      files,
      commitCount: catCommits.length,
      additions: files.reduce((sum, f) => sum + f.additions, 0),
      deletions: files.reduce((sum, f) => sum + f.deletions, 0),
    });
  }

  const signalCorpus = [
    ...matchedCommits.map((c) => c.subject),
    ...matchedFiles.map((f) => `${f.filename}\n${f.patch ?? ""}`),
  ].join("\n");

  // Keep matchedFileSet referenced only for clarity if extended later
  void matchedFileSet;

  return {
    id: spec.id,
    name: spec.name,
    repo: spec.repo,
    branch: spec.branch,
    baseRef,
    headSha,
    headDate,
    totalCommitsScanned: commits.length,
    matchedCommits,
    categories: byCategory,
    signals: detectHarnessSignals(signalCorpus),
  };
}

export function renderDeltaMarkdown(packet: HarnessSyncPacket): string {
  const lines: string[] = [
    `# Upstream Harness Sync Delta Packet`,
    ``,
    `- **Generated:** ${packet.generatedAt}`,
    `- **Window:** last ${packet.windowDays} days (or since \`lastSyncedSha\`)`,
    `- **Purpose:** Surgical intake of harness/session mechanics into OpenScout's existing Classic Sessions adapters & tail sources.`,
    ``,
  ];

  for (const up of packet.upstreams) {
    lines.push(`## ${up.name} (\`${up.repo}\`)`);
    lines.push(``);
    lines.push(
      `- **Range:** \`${up.baseRef}\` → \`${up.headSha.slice(0, 10) || "none"}\` (${up.totalCommitsScanned} commits scanned, **${up.matchedCommits.length}** harness-relevant commits, **${up.categories.reduce((s, c) => s + c.files.length, 0)}** watched files changed)`,
    );
    lines.push(`- **Signals detected:** ${up.signals.length > 0 ? up.signals.join(", ") : "none"}`);
    lines.push(``);

    if (up.categories.length === 0) {
      lines.push(`_No watched harness adapter files changed in this window._`);
      lines.push(``);
      continue;
    }

    lines.push(`### Changed Adapter Files by Category`);
    lines.push(``);
    for (const cat of up.categories) {
      lines.push(`#### ${cat.label} (\`+${cat.additions} / -${cat.deletions}\`, ${cat.files.length} files)`);
      lines.push(`- **Scout targets:** ${cat.scoutTargets.map((t) => `\`${t}\``).join(", ")}`);
      for (const file of cat.files.slice(0, 12)) {
        lines.push(`  - \`${file.filename}\` (${file.status}, \`+${file.additions}/-${file.deletions}\`)`);
      }
      if (cat.files.length > 12) {
        lines.push(`  - _…and ${cat.files.length - 12} more files (see delta.json)_`);
      }
      lines.push(``);
    }

    if (up.matchedCommits.length > 0) {
      lines.push(`### High-Signal Upstream Commits`);
      lines.push(``);
      for (const c of up.matchedCommits.slice(0, 20)) {
        lines.push(`- \`${c.sha}\` (${c.date}) **[${c.categories.join(", ")}]** ${c.subject}`);
      }
      lines.push(``);
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function runExtract(options: ExtractOptions = {}): Promise<HarnessSyncPacket> {
  const manifestPath = options.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as HarnessSyncManifest;
  const sinceDays = options.sinceDays ?? manifest.defaultWindowDays ?? 14;
  const maxCommits = options.maxCommitsPerRepo ?? 100;
  const maxPatchCharsPerFile = options.maxPatchCharsPerFile ?? 2400;
  const runner = options.runner ?? defaultGhRunner;

  const selected = options.repoFilter
    ? manifest.upstreams.filter((u) => u.id === options.repoFilter || u.repo === options.repoFilter)
    : manifest.upstreams;

  const upstreams: UpstreamDeltaPacket[] = [];
  for (const spec of selected) {
    const delta = await extractUpstreamDelta(spec, {
      sinceDays,
      maxCommits,
      maxPatchCharsPerFile,
      runner,
    });
    upstreams.push(delta);
    if (options.advanceCursor && delta.headSha) {
      spec.lastSyncedSha = delta.headSha;
      spec.lastSyncedAt = new Date().toISOString();
    }
  }

  const packet: HarnessSyncPacket = {
    generatedAt: new Date().toISOString(),
    windowDays: sinceDays,
    upstreams,
  };

  if (options.outDir) {
    const out = resolve(options.outDir);
    await mkdir(out, { recursive: true });
    await writeFile(join(out, "delta.json"), `${JSON.stringify(packet, null, 2)}\n`, "utf8");
    await writeFile(join(out, "delta.md"), renderDeltaMarkdown(packet), "utf8");
  }

  if (options.advanceCursor) {
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  return packet;
}

function parseCliArgs(argv: string[]): ExtractOptions {
  const opts: ExtractOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--repo" && argv[i + 1]) {
      opts.repoFilter = argv[++i]!;
    } else if (arg === "--since-days" && argv[i + 1]) {
      opts.sinceDays = Number(argv[++i]!);
    } else if (arg === "--out" && argv[i + 1]) {
      opts.outDir = argv[++i]!;
    } else if (arg === "--manifest" && argv[i + 1]) {
      opts.manifestPath = argv[++i]!;
    } else if (arg === "--advance") {
      opts.advanceCursor = true;
    }
  }
  return opts;
}

if (import.meta.main) {
  const opts = parseCliArgs(process.argv.slice(2));
  const packet = await runExtract(opts);
  process.stdout.write(renderDeltaMarkdown(packet));
}
