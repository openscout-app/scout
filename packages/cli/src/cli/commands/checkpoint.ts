import { showProofHeaders } from "../../lib/core/broker/show-proof.ts";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

import {
  CHECKPOINT_LIMITS,
  CHECKPOINT_SCHEMA,
  SHOW_AUDIENCES,
  deriveCheckpointMissingFlags,
  isForbiddenCheckpointPath,
  isFullGitOid,
  isSafeCheckpointAssetPath,
  isSafeCheckpointCwd,
  sanitizeGitRemoteHint,
  serializeCheckpoint,
  validateCheckpoint,
  type CheckpointAsset,
  type CheckpointCheck,
  type CheckpointMissingFlag,
  type CheckpointObjectFormat,
  type CheckpointSource,
  type ScoutCheckpoint,
  type ShowAudience,
} from "@openscout/protocol";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveCallerSessionEnv } from "../../lib/session-env.ts";

const CHECKPOINT_HELP = `scout checkpoint — create or verify a revision-bound checkpoint (scout.checkpoint/v1)

Usage:
  scout checkpoint [--base <ref>] [--check "<cmd>"]... [--cwd <dir>] [--attach <path>]...
                   [--note <text>] [--session <id> --harness <name> [--model <id>]]
                   [--out <file>|-] [--show [--title <text>] [--audience pair|review|social]] [--json]
                   [--work-id <id> --lease-generation <n> --expected-head <commit|none>]
  scout checkpoint verify <file> [--strict] [--json]

Rules:
  - Works offline unless --show or --work-id is passed.
  - --work-id records progress on an already claimed task, including failed checks.
    Use the published head from checkpoint_review or none for the first publication.
    Only use trusted local checks. The task stores the checkpoint, including command text.
  - A check binds to HEAD only when \`git status --porcelain\` is empty before and after the run.
  - Assets must be explicitly named, sit inside the worktree, and pass secret-path checks.
  - Never stores raw transcripts, tool stdout, absolute paths, or host names.

Examples:
  scout checkpoint --check "bun test" --out checkpoint.json
  scout checkpoint --base upstream/main --check "bun test" --attach docs/shot.png --note "Verified pass" --show
  scout checkpoint --check "bun test" --work-id work-123 --lease-generation 1 --expected-head none
  scout checkpoint verify checkpoint.json --strict`;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".diff": "text/x-diff",
  ".patch": "text/x-diff",
};

interface ExecResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

function execBinary(
  file: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<ExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });
}

function runShellCommand(
  command: string,
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<{ exitCode: number; durationMs: number }> {
  const startedAt = Date.now();
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      resolvePromise({
        exitCode: code ?? 1,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    });
  });
}

async function gitText(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const res = await execBinary("git", args, { cwd });
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout.toString("utf8").trim(),
    stderr: res.stderr.toString("utf8").trim(),
  };
}

function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function gitBlobOidForBytes(bytes: Buffer, objectFormat: CheckpointObjectFormat): string {
  const algo = objectFormat === "sha256" ? "sha256" : "sha1";
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  return createHash(algo).update(header).update(bytes).digest("hex");
}

function inferMediaType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".arc.json")) return "application/vnd.openscout.arc+json";
  const ext = extname(lower);
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function toPosixRelative(root: string, target: string): string | null {
  const rel = relative(root, target);
  if (!rel || rel === ".") return ".";
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

async function resolveGitWorktreeRoot(cwd: string): Promise<string> {
  const res = await gitText(cwd, ["rev-parse", "--show-toplevel"]);
  if (!res.ok || !res.stdout) {
    throw new ScoutCliError("checkpoint requires a Git worktree (not inside a Git repository)");
  }
  return realpath(res.stdout);
}

async function isWorktreeDirty(worktreeRoot: string): Promise<boolean> {
  const res = await gitText(worktreeRoot, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (!res.ok) {
    throw new ScoutCliError(`git status failed: ${res.stderr || "unknown error"}`);
  }
  return res.stdout.length > 0;
}

async function readHeadOid(worktreeRoot: string, objectFormat: CheckpointObjectFormat): Promise<string> {
  const res = await gitText(worktreeRoot, ["rev-parse", "--verify", "HEAD"]);
  if (!res.ok || !isFullGitOid(res.stdout, objectFormat)) {
    throw new ScoutCliError("checkpoint requires a committed HEAD revision");
  }
  return res.stdout;
}

async function readObjectFormat(worktreeRoot: string): Promise<CheckpointObjectFormat> {
  const res = await gitText(worktreeRoot, ["rev-parse", "--show-object-format"]);
  if (res.ok && res.stdout === "sha256") return "sha256";
  return "sha1";
}

async function resolveBaseOid(
  worktreeRoot: string,
  objectFormat: CheckpointObjectFormat,
  explicitBase: string | undefined,
): Promise<string | null> {
  if (explicitBase) {
    const res = await gitText(worktreeRoot, ["merge-base", "HEAD", explicitBase]);
    if (!res.ok || !isFullGitOid(res.stdout, objectFormat)) {
      throw new ScoutCliError(`could not resolve --base ${explicitBase} against HEAD`);
    }
    return res.stdout;
  }

  const candidates = [
    "@{u}",
    "refs/remotes/upstream/HEAD",
    "refs/remotes/origin/HEAD",
  ];
  for (const ref of candidates) {
    const res = await gitText(worktreeRoot, ["merge-base", "HEAD", ref]);
    if (res.ok && isFullGitOid(res.stdout, objectFormat)) {
      return res.stdout;
    }
  }
  return null;
}

async function readSanitizedRemotes(worktreeRoot: string): Promise<string[]> {
  const listRes = await gitText(worktreeRoot, ["remote"]);
  if (!listRes.ok || !listRes.stdout) return [];

  const hints = new Set<string>();
  const names = listRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const name of names) {
    const urlRes = await gitText(worktreeRoot, ["remote", "get-url", name]);
    if (!urlRes.ok || !urlRes.stdout) continue;
    const hint = sanitizeGitRemoteHint(urlRes.stdout);
    if (hint) hints.add(hint);
  }

  return [...hints].sort().slice(0, CHECKPOINT_LIMITS.maxRemotes);
}

async function attachAsset(
  worktreeRoot: string,
  callerCwd: string,
  rawPath: string,
  objectFormat: CheckpointObjectFormat,
): Promise<CheckpointAsset> {
  const lexicalPath = isAbsolute(rawPath) ? rawPath : resolve(callerCwd, rawPath);
  if (isForbiddenCheckpointPath(lexicalPath)) {
    throw new ScoutCliError(`asset path is forbidden: ${rawPath}`);
  }

  let statResult;
  try {
    statResult = await lstat(lexicalPath);
  } catch {
    throw new ScoutCliError(`asset file not found: ${rawPath}`);
  }

  let resolvedPath: string;
  try {
    resolvedPath = await realpath(lexicalPath);
  } catch {
    throw new ScoutCliError(`asset path could not be resolved: ${rawPath}`);
  }

  if (statResult.isSymbolicLink()) {
    const targetStat = await lstat(resolvedPath).catch(() => null);
    if (!targetStat || !targetStat.isFile()) {
      throw new ScoutCliError(`asset symlink target is not a regular file: ${rawPath}`);
    }
  } else if (!statResult.isFile()) {
    throw new ScoutCliError(`asset is not a regular file: ${rawPath}`);
  }

  const repoRel = toPosixRelative(worktreeRoot, resolvedPath);
  if (!repoRel || repoRel === "." || !isSafeCheckpointAssetPath(repoRel) || isForbiddenCheckpointPath(resolvedPath)) {
    throw new ScoutCliError(`asset must sit inside the worktree and pass path safety checks: ${rawPath}`);
  }

  const bytes = await readFile(resolvedPath);
  if (bytes.byteLength > CHECKPOINT_LIMITS.assetBytes) {
    throw new ScoutCliError(`asset exceeds ${CHECKPOINT_LIMITS.assetBytes} byte limit: ${repoRel}`);
  }

  const fileSha256 = sha256Hex(bytes);
  let gitBlob: string | null = null;
  const headBlobRes = await gitText(worktreeRoot, ["rev-parse", "--verify", `HEAD:${repoRel}`]);
  if (headBlobRes.ok && isFullGitOid(headBlobRes.stdout, objectFormat)) {
    const diskBlobOid = gitBlobOidForBytes(bytes, objectFormat);
    if (diskBlobOid === headBlobRes.stdout) {
      gitBlob = headBlobRes.stdout;
    }
  }

  return {
    path: repoRel,
    sha256: fileSha256,
    mediaType: inferMediaType(repoRel),
    byteSize: bytes.byteLength,
    gitBlob,
  };
}

function readFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = args[index] ?? "";
  const eq = arg.indexOf("=");
  if (eq !== -1) {
    const val = arg.slice(eq + 1);
    if (!val) throw new ScoutCliError(`${flag} requires a value`);
    return { value: val, nextIndex: index };
  }
  const next = args[index + 1];
  if (!next || next.startsWith("--")) {
    throw new ScoutCliError(`${flag} requires a value`);
  }
  return { value: next, nextIndex: index + 1 };
}

export interface CreateCheckpointOptions {
  base?: string;
  checks: string[];
  workId?: string;
  leaseGeneration?: number;
  expectedHead?: string;
  checkCwd?: string;
  attaches: string[];
  note?: string;
  session?: string;
  harness?: string;
  model?: string;
  out?: string;
  show: boolean;
  title?: string;
  audience?: ShowAudience;
}

function parseCreateArgs(args: string[]): CreateCheckpointOptions | "help" {
  const options: CreateCheckpointOptions = {
    checks: [],
    attaches: [],
    show: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h" || arg === "help") {
      return "help";
    }
    if (arg === "--show") {
      options.show = true;
      continue;
    }
    if (arg === "--title" || arg.startsWith("--title=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--title");
      options.title = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--audience" || arg.startsWith("--audience=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--audience");
      const normalized = value.trim().toLowerCase();
      if (!(SHOW_AUDIENCES as readonly string[]).includes(normalized)) {
        throw new ScoutCliError(`invalid --audience "${value}" (expected: ${SHOW_AUDIENCES.join(", ")})`);
      }
      options.audience = normalized as ShowAudience;
      i = nextIndex;
      continue;
    }
    if (arg === "--base" || arg.startsWith("--base=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--base");
      options.base = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--work-id" || arg.startsWith("--work-id=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--work-id");
      options.workId = value.trim();
      i = nextIndex;
      continue;
    }
    if (arg === "--lease-generation" || arg.startsWith("--lease-generation=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--lease-generation");
      if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new ScoutCliError("--lease-generation requires a positive integer");
      }
      options.leaseGeneration = Number(value);
      i = nextIndex;
      continue;
    }
    if (arg === "--expected-head" || arg.startsWith("--expected-head=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--expected-head");
      options.expectedHead = value.trim();
      i = nextIndex;
      continue;
    }
    if (arg === "--check" || arg.startsWith("--check=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--check");
      options.checks.push(value);
      i = nextIndex;
      continue;
    }
    if (arg === "--cwd" || arg.startsWith("--cwd=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--cwd");
      options.checkCwd = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--attach" || arg.startsWith("--attach=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--attach");
      options.attaches.push(value);
      i = nextIndex;
      continue;
    }
    if (arg === "--note" || arg.startsWith("--note=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--note");
      options.note = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--session" || arg.startsWith("--session=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--session");
      options.session = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--harness" || arg.startsWith("--harness=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--harness");
      options.harness = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--model" || arg.startsWith("--model=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--model");
      options.model = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--out" || arg.startsWith("--out=")) {
      const { value, nextIndex } = readFlagValue(args, i, "--out");
      options.out = value;
      i = nextIndex;
      continue;
    }
    throw new ScoutCliError(`unknown checkpoint option: ${arg}`);
  }

  return options;
}

function renderCheckpointPlain(
  checkpoint: ScoutCheckpoint,
  checkpointId: string,
  outPath?: string,
  showResult?: CheckpointShowPublishResult,
  publication?: { workId: string; checkpointId: string },
): string {
  const lines: string[] = [];
  lines.push(`Checkpoint ${checkpointId.slice(0, 12)} (${checkpoint.schema})`);
  lines.push(`  head:    ${checkpoint.subject.head}${checkpoint.subject.branch ? ` (${checkpoint.subject.branch})` : ""}`);
  lines.push(`  base:    ${checkpoint.subject.base ?? "unknown"}`);
  lines.push(`  dirty:   ${checkpoint.subject.dirty ? "yes" : "no"}`);
  if (checkpoint.subject.remotes.length > 0) {
    lines.push(`  remotes: ${checkpoint.subject.remotes.join(", ")}`);
  }
  if (checkpoint.checks.length > 0) {
    lines.push("  checks:");
    for (const check of checkpoint.checks) {
      const status = check.exitCode === 0 ? "PASS" : `FAIL(${check.exitCode})`;
      const binding = check.revision ? "bound" : "UNBOUND";
      const cwdSuffix = check.cwd !== "." ? ` [cwd=${check.cwd}]` : "";
      lines.push(`    - ${status} [${binding}] ${check.command}${cwdSuffix} (${check.durationMs}ms)`);
    }
  }
  if (checkpoint.assets.length > 0) {
    lines.push("  assets:");
    for (const asset of checkpoint.assets) {
      const blobTag = asset.gitBlob ? `gitBlob=${asset.gitBlob.slice(0, 12)}` : "worktree-only";
      lines.push(`    - ${asset.path} (${asset.byteSize}B, sha256=${asset.sha256.slice(0, 12)}, ${blobTag})`);
    }
  }
  if (checkpoint.note) {
    lines.push(`  note:    ${checkpoint.note}`);
  }
  if (checkpoint.missing.length > 0) {
    lines.push(`  missing: ${checkpoint.missing.join(", ")}`);
  }
  if (outPath) {
    lines.push(`  wrote:   ${outPath}`);
  }
  if (publication) {
    lines.push("  task:    " + publication.workId + " · " + publication.checkpointId);
  } else if (showResult?.url) {
    const count = showResult.shows && showResult.shows.length > 1 ? ` (${showResult.shows.length} exhibits)` : "";
    lines.push(`  shown:   ${showResult.url}${count}`);
  } else if (!outPath) {
    lines.push("  tip:     pass --out <file>, --out -, or --show to save, pipe, or publish");
  }
  return lines.join("\n");
}

interface CheckpointShowPublishResult {
  show?: { id: string; title?: string };
  shows?: Array<{ id: string }>;
  url?: string;
  replayed?: boolean;
}

async function publishCheckpointToShow(
  context: ScoutCommandContext,
  input: {
    checkpoint: ScoutCheckpoint;
    checkpointId: string;
    worktreeRoot: string;
    title?: string;
    audience?: ShowAudience;
  },
): Promise<CheckpointShowPublishResult> {
  const [{ requestScoutBrokerJson, ScoutBrokerHttpError }, { resolveBrokerSocketPathForBaseUrl }, { resolveScoutBrokerUrl }, { resolveScoutSenderId }] =
    await Promise.all([
      import("@openscout/runtime/client"),
      import("@openscout/runtime/daemon"),
      import("../../lib/core/broker/url.ts"),
      import("../../lib/core/broker/sender.ts"),
    ]);

  const agentId = await resolveScoutSenderId(null, context.cwd, context.env);
  const { sessionId, harness } = resolveCallerSessionEnv(context.env);
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl();
  const assetPaths = input.checkpoint.assets.map((asset) => resolve(input.worktreeRoot, asset.path));
  const defaultTitle = input.title
    ?? (input.checkpoint.subject.branch
      ? `Checkpoint ${input.checkpoint.subject.branch} (${input.checkpoint.subject.head.slice(0, 8)})`
      : `Checkpoint ${input.checkpoint.subject.head.slice(0, 8)}`);

  const body = {
    checkpoint: input.checkpoint,
    ...(assetPaths.length > 0 ? { paths: assetPaths } : {}),
    title: defaultTitle,
    ...(input.checkpoint.note ? { caption: input.checkpoint.note } : {}),
    ...(input.audience ? { audience: input.audience } : {}),
    requestId: `checkpoint-${input.checkpointId.slice(0, 24)}`,
    caller: {
      actorId: agentId,
      currentDirectory: input.worktreeRoot,
      metadata: {
        sessionId,
        harness,
      },
    },
  };

  const socketPath = resolveBrokerSocketPathForBaseUrl(baseUrl) ?? undefined;
  try {
    return await requestScoutBrokerJson<CheckpointShowPublishResult>(baseUrl, "/v1/shows", {
      method: "POST",
      body,
      socketPath,
      headers: showProofHeaders(context.env, socketPath),
    });
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      let msg = `checkpoint --show failed (${error.status})`;
      try {
        const parsed = JSON.parse(error.body) as { error?: unknown };
        if (typeof parsed.error === "string" && parsed.error) msg = parsed.error;
      } catch {}
      throw new ScoutCliError(msg);
    }
    throw error;
  }
}

type WorkTarget = { workId: string; leaseGeneration: number; expectedHeadCommit: string | null };

function workTarget(options: CreateCheckpointOptions): WorkTarget | undefined {
  const { workId, leaseGeneration, expectedHead } = options;
  if (workId === undefined && leaseGeneration === undefined && expectedHead === undefined) return;
  if (!workId || !/^[a-zA-Z0-9][\w.:-]{0,199}$/.test(workId) || !leaseGeneration || !expectedHead) {
    throw new ScoutCliError("Supply --work-id, --lease-generation and --expected-head <commit|none> together.");
  }
  if (!options.checks.length || options.show || options.out === "-") {
    throw new ScoutCliError("--work-id requires --check and cannot be combined with --show or --out -.");
  }
  return { workId, leaseGeneration, expectedHeadCommit: expectedHead === "none" ? null : expectedHead };
}

/** Publish through the same fenced task writer as MCP. Never claim, force, or complete work here. */
async function publishToWork(context: ScoutCommandContext, target: WorkTarget, verification: ScoutCheckpoint, digest: string) {
  const [{ checkpointScoutWorkItem }, { resolveScoutBrokerUrl }, { claimedSessionId, resolveScoutSenderId }, { workSenderHint }] =
    await Promise.all([
      import("../../lib/core/broker/board.ts"),
      import("../../lib/core/broker/url.ts"),
      import("../../lib/core/broker/sender.ts"),
      import("../../lib/core/broker/work-sender.ts"),
    ]);
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl();
  const actorId = await resolveScoutSenderId(await workSenderHint(baseUrl, context.env, undefined, target), context.cwd, context.env);
  const result = await checkpointScoutWorkItem(baseUrl, {
    ...target, actorId, sessionAddress: claimedSessionId(context.env), requestId: "verify-" + digest, status: "progress",
    // The score belongs to the optional Checks item. Progress always travels in a handoff.
    summary: "Recorded checks for " + verification.subject.head.slice(0, 9),
    branch: verification.subject.branch, headCommit: verification.subject.head, verification,
  });
  if (!result.ok) throw new ScoutCliError(result.conflict.error + " " + result.conflict.hint);
  return { workId: target.workId, checkpointId: result.result.checkpoint.id };
}

async function runCreateCheckpoint(
  context: ScoutCommandContext,
  options: CreateCheckpointOptions,
): Promise<void> {
  const target = workTarget(options);
  if (options.checks.length > CHECKPOINT_LIMITS.maxChecks) {
    throw new ScoutCliError(`too many --check commands (max ${CHECKPOINT_LIMITS.maxChecks})`);
  }
  if (options.attaches.length > CHECKPOINT_LIMITS.maxAssets) {
    throw new ScoutCliError(`too many --attach assets (max ${CHECKPOINT_LIMITS.maxAssets})`);
  }
  if (options.note !== undefined && options.note.length > CHECKPOINT_LIMITS.noteCharacters) {
    throw new ScoutCliError(`--note exceeds ${CHECKPOINT_LIMITS.noteCharacters} characters`);
  }

  if (options.title && !options.show) {
    throw new ScoutCliError("--title requires --show");
  }
  if (options.audience && !options.show) {
    throw new ScoutCliError("--audience requires --show");
  }
  if (options.show && options.out === "-") {
    throw new ScoutCliError("--show cannot be combined with --out -");
  }

  let source: CheckpointSource | null = null;
  if (options.session) {
    const harness = options.harness?.trim() || context.env.SCOUT_HARNESS?.trim();
    if (!harness) {
      throw new ScoutCliError("--session requires --harness <name> (or SCOUT_HARNESS in environment)");
    }
    source = {
      kind: "session",
      harness,
      nativeSessionId: options.session.trim(),
      model: options.model?.trim() || null,
    };
  } else if (options.harness || options.model) {
    throw new ScoutCliError("--harness and --model require --session <id>");
  }

  const callerCwd = await realpath(context.cwd);
  const worktreeRoot = await resolveGitWorktreeRoot(callerCwd);
  const objectFormat = await readObjectFormat(worktreeRoot);
  const head = await readHeadOid(worktreeRoot, objectFormat);
  const branchRes = await gitText(worktreeRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = branchRes.ok && branchRes.stdout ? branchRes.stdout : null;
  const base = await resolveBaseOid(worktreeRoot, objectFormat, options.base);
  const remotes = await readSanitizedRemotes(worktreeRoot);

  // Resolve repo-relative check cwd
  let checkRunAbsDir = callerCwd;
  if (options.checkCwd) {
    const candidate = isAbsolute(options.checkCwd) ? options.checkCwd : resolve(callerCwd, options.checkCwd);
    checkRunAbsDir = await realpath(candidate).catch(() => {
      throw new ScoutCliError(`--cwd directory does not exist: ${options.checkCwd}`);
    });
  }
  const checkRelCwd = toPosixRelative(worktreeRoot, checkRunAbsDir);
  if (!checkRelCwd || !isSafeCheckpointCwd(checkRelCwd)) {
    throw new ScoutCliError(`check directory must stay inside the Git worktree`);
  }

  let dirty = await isWorktreeDirty(worktreeRoot);

  const checks: CheckpointCheck[] = [];
  for (const command of options.checks) {
    const trimmedCmd = command.trim();
    if (!trimmedCmd || trimmedCmd.length > CHECKPOINT_LIMITS.commandCharacters) {
      throw new ScoutCliError(`invalid --check command`);
    }
    const dirtyBefore = await isWorktreeDirty(worktreeRoot);
    const headBefore = await readHeadOid(worktreeRoot, objectFormat);

    const { exitCode, durationMs } = await runShellCommand(trimmedCmd, {
      cwd: checkRunAbsDir,
      env: context.env,
    });

    const dirtyAfter = await isWorktreeDirty(worktreeRoot);
    const headAfter = await readHeadOid(worktreeRoot, objectFormat);
    if (dirtyBefore || dirtyAfter) {
      dirty = true;
    }

    const bound = !dirtyBefore && !dirtyAfter && headBefore === head && headAfter === head;
    checks.push({
      command: trimmedCmd,
      cwd: checkRelCwd,
      exitCode,
      revision: bound ? head : null,
      evidence: "observed",
      durationMs,
    });
  }

  const assets: CheckpointAsset[] = [];
  const seenAssetPaths = new Set<string>();
  for (const rawAttach of options.attaches) {
    const asset = await attachAsset(worktreeRoot, callerCwd, rawAttach, objectFormat);
    if (seenAssetPaths.has(asset.path)) {
      throw new ScoutCliError(`duplicate --attach asset: ${asset.path}`);
    }
    seenAssetPaths.add(asset.path);
    assets.push(asset);
  }

  const subject = {
    vcs: "git" as const,
    objectFormat,
    head,
    base,
    remotes,
    branch,
    dirty,
  };
  const missing = deriveCheckpointMissingFlags(subject, checks);

  const candidate: ScoutCheckpoint = {
    schema: CHECKPOINT_SCHEMA,
    createdAt: Date.now(),
    subject,
    checks,
    assets,
    source,
    note: options.note !== undefined ? options.note : null,
    missing,
  };

  const validated = validateCheckpoint(candidate);
  if (!validated.ok) {
    throw new ScoutCliError(`generated checkpoint failed validation: ${validated.errors.join("; ")}`);
  }

  const serialized = serializeCheckpoint(validated.checkpoint);
  const checkpointId = sha256Hex(serialized);

  if (options.out === "-") {
    context.stdout(serialized.trimEnd());
    return;
  }

  let outAbs: string | undefined;
  if (options.out) {
    outAbs = isAbsolute(options.out) ? options.out : resolve(context.cwd, options.out);
    await mkdir(dirname(outAbs), { recursive: true });
    await writeFile(outAbs, serialized, "utf8");
  }

  let showResult: CheckpointShowPublishResult | undefined;
  if (options.show) {
    showResult = await publishCheckpointToShow(context, {
      checkpoint: validated.checkpoint,
      checkpointId,
      worktreeRoot,
      title: options.title,
      audience: options.audience,
    });
  }

  if (target && await readHeadOid(worktreeRoot, objectFormat) !== head) {
    throw new ScoutCliError("HEAD changed while checking. The checkpoint was not published to the task.");
  }
  const publication = target && await publishToWork(context, target, validated.checkpoint, checkpointId);
  if (outAbs || showResult || publication) {
    context.output.writeValue(
      {
        id: checkpointId,
        ...(outAbs ? { path: outAbs } : {}),
        ...(publication ? { publication } : {}),
        ...(showResult ? { show: showResult.show, shows: showResult.shows, url: showResult.url } : {}),
        checkpoint: validated.checkpoint,
      },
      () => renderCheckpointPlain(validated.checkpoint, checkpointId, options.out, showResult, publication),
    );
    return;
  }

  if (context.output.mode === "json") {
    context.stdout(serialized.trimEnd());
    return;
  }

  context.output.writeText(renderCheckpointPlain(validated.checkpoint, checkpointId));
}

export interface CheckpointVerifyAssetResult {
  path: string;
  status: "matched_worktree" | "matched_git_blob" | "hash_mismatch" | "missing";
  expectedSha256: string;
  actualSha256?: string;
}

export interface CheckpointVerifyReport {
  ok: boolean;
  strict: boolean;
  id: string;
  schemaValid: boolean;
  headPresent: boolean;
  basePresent: boolean | null;
  baseIsAncestor: boolean | null;
  assets: CheckpointVerifyAssetResult[];
  unboundChecks: number;
  failedChecks: number;
  missing: CheckpointMissingFlag[];
  errors: string[];
  warnings: string[];
}

async function runVerifyCheckpoint(context: ScoutCommandContext, args: string[]): Promise<void> {
  let filePath: string | undefined;
  let strict = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      context.output.writeText(CHECKPOINT_HELP);
      return;
    }
    if (arg === "--strict") {
      strict = true;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new ScoutCliError(`unknown checkpoint verify option: ${arg}`);
    }
    if (filePath) {
      throw new ScoutCliError(`unexpected extra argument: ${arg}`);
    }
    filePath = arg;
  }

  if (!filePath) {
    throw new ScoutCliError("checkpoint verify requires a file path: scout checkpoint verify <file>");
  }

  const resolvedFile = isAbsolute(filePath) ? filePath : resolve(context.cwd, filePath);
  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(resolvedFile);
  } catch {
    throw new ScoutCliError(`checkpoint file not found: ${filePath}`);
  }

  const checkpointId = sha256Hex(rawBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    throw new ScoutCliError(`checkpoint file is not valid JSON: ${filePath}`);
  }

  const validated = validateCheckpoint(parsed);
  if (!validated.ok) {
    const report: CheckpointVerifyReport = {
      ok: false,
      strict,
      id: checkpointId,
      schemaValid: false,
      headPresent: false,
      basePresent: null,
      baseIsAncestor: null,
      assets: [],
      unboundChecks: 0,
      failedChecks: 0,
      missing: [],
      errors: validated.errors,
      warnings: [],
    };
    if (context.output.mode === "json") {
      context.stdout(JSON.stringify(report, null, 2));
    }
    throw new ScoutCliError(`invalid checkpoint schema: ${validated.errors.join("; ")}`);
  }

  const checkpoint = validated.checkpoint;
  const worktreeRoot = await resolveGitWorktreeRoot(await realpath(context.cwd));

  const errors: string[] = [];
  const warnings: string[] = [];

  // Check HEAD presence
  const headType = await gitText(worktreeRoot, ["cat-file", "-t", checkpoint.subject.head]);
  const headPresent = headType.ok && headType.stdout === "commit";
  if (!headPresent) {
    errors.push(`subject.head commit not found locally: ${checkpoint.subject.head}`);
  }

  // Check base presence & ancestry
  let basePresent: boolean | null = null;
  let baseIsAncestor: boolean | null = null;
  if (checkpoint.subject.base !== null) {
    const baseType = await gitText(worktreeRoot, ["cat-file", "-t", checkpoint.subject.base]);
    basePresent = baseType.ok && baseType.stdout === "commit";
    if (!basePresent) {
      errors.push(`subject.base commit not found locally: ${checkpoint.subject.base}`);
    } else if (headPresent) {
      const anc = await gitText(worktreeRoot, [
        "merge-base",
        "--is-ancestor",
        checkpoint.subject.base,
        checkpoint.subject.head,
      ]);
      baseIsAncestor = anc.ok;
      if (!baseIsAncestor) {
        errors.push("subject.base is not an ancestor of subject.head");
      }
    }
  }

  // Verify assets against worktree (or gitBlob fallback)
  const assetResults: CheckpointVerifyAssetResult[] = [];
  for (const asset of checkpoint.assets) {
    const candidatePath = resolve(worktreeRoot, asset.path);
    let matchedWorktree = false;
    let worktreeSha: string | undefined;

    try {
      const resolvedAsset = await realpath(candidatePath);
      const rel = toPosixRelative(worktreeRoot, resolvedAsset);
      if (rel === asset.path) {
        const diskBytes = await readFile(resolvedAsset);
        worktreeSha = sha256Hex(diskBytes);
        if (worktreeSha === asset.sha256) {
          matchedWorktree = true;
        }
      }
    } catch {
      // Fall through to gitBlob check if present.
    }

    if (matchedWorktree) {
      assetResults.push({
        path: asset.path,
        status: "matched_worktree",
        expectedSha256: asset.sha256,
        actualSha256: worktreeSha,
      });
      continue;
    }

    if (asset.gitBlob) {
      const blobExec = await execBinary("git", ["cat-file", "blob", asset.gitBlob], { cwd: worktreeRoot });
      if (blobExec.exitCode === 0) {
        const blobSha256 = sha256Hex(blobExec.stdout);
        if (blobSha256 === asset.sha256) {
          assetResults.push({
            path: asset.path,
            status: "matched_git_blob",
            expectedSha256: asset.sha256,
            actualSha256: blobSha256,
          });
          continue;
        }
      }
    }

    if (worktreeSha !== undefined) {
      assetResults.push({
        path: asset.path,
        status: "hash_mismatch",
        expectedSha256: asset.sha256,
        actualSha256: worktreeSha,
      });
      errors.push(`asset hash mismatch for ${asset.path}`);
    } else {
      assetResults.push({
        path: asset.path,
        status: "missing",
        expectedSha256: asset.sha256,
      });
      errors.push(`asset missing locally: ${asset.path}`);
    }
  }

  let unboundChecks = 0;
  let failedChecks = 0;
  for (const check of checkpoint.checks) {
    if (check.revision === null) {
      unboundChecks += 1;
      warnings.push(`unbound check: ${check.command} (exitCode=${check.exitCode})`);
    }
    if (check.exitCode !== 0) {
      failedChecks += 1;
      warnings.push(`failing check: ${check.command} (exitCode=${check.exitCode})`);
    }
  }

  if (checkpoint.subject.dirty) {
    warnings.push("checkpoint was captured on a dirty worktree");
  }
  if (checkpoint.checks.length === 0) {
    warnings.push("checkpoint has no recorded checks");
  }

  if (strict) {
    if (checkpoint.subject.dirty) errors.push("strict: worktree was dirty");
    if (checkpoint.checks.length === 0) errors.push("strict: no checks recorded");
    if (unboundChecks > 0) errors.push(`strict: ${unboundChecks} check(s) unbound to HEAD`);
    if (failedChecks > 0) errors.push(`strict: ${failedChecks} check(s) failed`);
    if (checkpoint.missing.length > 0) errors.push(`strict: missing flags present (${checkpoint.missing.join(", ")})`);
  }

  const ok = errors.length === 0;
  const report: CheckpointVerifyReport = {
    ok,
    strict,
    id: checkpointId,
    schemaValid: true,
    headPresent,
    basePresent,
    baseIsAncestor,
    assets: assetResults,
    unboundChecks,
    failedChecks,
    missing: checkpoint.missing,
    errors,
    warnings,
  };

  context.output.writeValue(report, (current) => {
    const lines: string[] = [];
    lines.push(
      `Checkpoint ${current.id.slice(0, 12)}: ${current.ok ? "VERIFIED" : "FAILED"}${current.strict ? " (strict)" : ""}`,
    );
    lines.push(`  head:   ${checkpoint.subject.head} (${current.headPresent ? "present" : "MISSING"})`);
    if (checkpoint.subject.base) {
      lines.push(
        `  base:   ${checkpoint.subject.base} (${current.basePresent ? (current.baseIsAncestor ? "ancestor" : "NOT ANCESTOR") : "MISSING"})`,
      );
    }
    if (current.assets.length > 0) {
      lines.push("  assets:");
      for (const a of current.assets) {
        lines.push(`    - ${a.path}: ${a.status}`);
      }
    }
    if (current.warnings.length > 0) {
      lines.push("  warnings:");
      for (const w of current.warnings) lines.push(`    - ${w}`);
    }
    if (current.errors.length > 0) {
      lines.push("  errors:");
      for (const e of current.errors) lines.push(`    - ${e}`);
    }
    return lines.join("\n");
  });

  if (!ok) {
    throw new ScoutCliError(`checkpoint verification failed: ${errors.join("; ")}`);
  }
}

export async function runCheckpointCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  if (args[0] === "verify") {
    await runVerifyCheckpoint(context, args.slice(1));
    return;
  }
  const parsed = parseCreateArgs(args);
  if (parsed === "help") {
    context.output.writeText(CHECKPOINT_HELP);
    return;
  }
  await runCreateCheckpoint(context, parsed);
}
