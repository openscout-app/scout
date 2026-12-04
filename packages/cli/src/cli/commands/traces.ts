import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import {
  applyScoutStorageHygiene,
  DEFAULT_TRACE_ROTATION_AGE_MS,
  defaultTraceArchiveRoot,
  discoverTraceCandidates,
  findReceiptByTraceId,
  GitHubForgeTraceBackend,
  inspectMacosPathHygiene,
  loadArchivedReceipts,
  LocalTraceArchiveBackend,
  resolveOpenScoutSupportPaths,
  rotateTraces,
  scoutStorageHygieneDirectories,
  SPOTLIGHT_NOINDEX_SUFFIX,
  type TraceArchiveBackend,
  type TraceHarness,
} from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const TRACES_HELP = `scout traces — rotate, digest, archive, and protect harness session traces

Usage:
  scout traces status [--include-user-harnesses] [--harness <name>]... [--json]
  scout traces rotate [--dry-run] [--backend local|github] [--repo <owner/repo>]
                      [--branch <name>] [--older-than <duration>] [--include-user-harnesses]
                      [--harness <name>]... [--evict] [--limit <n>] [--digests-only] [--json]
  scout traces protect [--json]
  scout traces fetch <trace-id> [--out <file>] [--raw]

Harnesses:
  codex-background  Scout-managed background Codex flights (default)
  codex             User ~/.codex/sessions (opt-in)
  claude            User ~/.claude/projects (opt-in)

Rules:
  - Active/open session logs (checked via lsof) and logs newer than --older-than are skipped.
  - Both Markdown digests and archived JSONL blobs are secret-redacted before writing or upload.
  - Local raw files are only deleted when --evict is passed and both digest + archive receipts verify.
  - On macOS, Scout trace archives use a .noindex directory so Spotlight skips them automatically.

Examples:
  scout traces status
  scout traces rotate --dry-run --older-than 14d
  scout traces rotate --backend github --repo owner/agent-traces --older-than 14d --evict
  scout traces protect
  scout traces fetch 01a1678c --out restored.jsonl`;

const VALID_HARNESSES = new Set<TraceHarness>(["codex-background", "codex", "claude"]);

function parseDurationMs(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?$/i.exec(raw.trim());
  if (!match) {
    throw new ScoutCliError(`Invalid --older-than duration "${raw}" (examples: 7d, 14d, 24h, 0d).`);
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? "d").toLowerCase();
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 7 * 86_400_000,
  };
  return Math.round(amount * (multipliers[unit] ?? 86_400_000));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function parseHarnesses(explicit: string[], includeUserHarnesses: boolean): TraceHarness[] {
  const set = new Set<TraceHarness>();
  if (explicit.length > 0) {
    for (const item of explicit) {
      const normalized = item.trim() as TraceHarness;
      if (!VALID_HARNESSES.has(normalized)) {
        throw new ScoutCliError(`Unknown harness "${item}". Valid: codex-background, codex, claude.`);
      }
      set.add(normalized);
    }
  } else {
    set.add("codex-background");
  }
  if (includeUserHarnesses) {
    set.add("codex");
    set.add("claude");
  }
  return [...set];
}

function nextValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new ScoutCliError(`Missing value for ${flag}.`);
  }
  return value;
}

export async function runTracesCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    context.stdout(TRACES_HELP);
    return;
  }

  const rest = args.slice(1);
  if (rest.includes("-h") || rest.includes("--help")) {
    context.stdout(TRACES_HELP);
    return;
  }

  if (sub === "status") {
    await runTracesStatus(context, rest);
    return;
  }
  if (sub === "rotate") {
    await runTracesRotate(context, rest);
    return;
  }
  if (sub === "protect") {
    await runTracesProtect(context, rest);
    return;
  }
  if (sub === "fetch") {
    await runTracesFetch(context, rest);
    return;
  }

  throw new ScoutCliError(`Unknown traces subcommand "${sub}". Use: status, rotate, protect, fetch.`);
}

async function runTracesStatus(context: ScoutCommandContext, args: string[]): Promise<void> {
  let json = false;
  let includeUserHarnesses = false;
  const harnessFlags: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--include-user-harnesses") includeUserHarnesses = true;
    else if (arg === "--harness") {
      harnessFlags.push(nextValue(args, i, arg));
      i += 1;
    } else {
      throw new ScoutCliError(`Unknown option "${arg}" for scout traces status.`);
    }
  }

  const harnesses = parseHarnesses(harnessFlags, includeUserHarnesses);
  const supportPaths = resolveOpenScoutSupportPaths();
  const archiveRoot = defaultTraceArchiveRoot(supportPaths.supportDirectory);
  const candidates = await discoverTraceCandidates({
    harnesses,
    supportDirectory: supportPaths.supportDirectory,
  });
  const receipts = loadArchivedReceipts(archiveRoot);
  const hygiene = await inspectMacosPathHygiene(scoutStorageHygieneDirectories(supportPaths));

  const byHarness: Record<string, { count: number; bytes: number; open: number }> = {};
  for (const h of harnesses) byHarness[h] = { count: 0, bytes: 0, open: 0 };
  for (const c of candidates) {
    const bucket = byHarness[c.harness] ?? (byHarness[c.harness] = { count: 0, bytes: 0, open: 0 });
    bucket.count += 1;
    bucket.bytes += c.sizeBytes;
    if (c.openByProcess) bucket.open += 1;
  }

  const payload = {
    archiveRoot,
    harnesses: byHarness,
    totalCandidates: candidates.length,
    totalBytes: candidates.reduce((s, c) => s + c.sizeBytes, 0),
    archivedReceipts: receipts.length,
    hygiene,
  };

  if (json) {
    context.stdout(JSON.stringify(payload, null, 2));
    return;
  }

  const lines: string[] = [
    `Trace archive root: ${archiveRoot}`,
    `Archived receipts:  ${receipts.length}`,
    "",
    "Local session traces:",
  ];
  for (const [harness, stats] of Object.entries(byHarness)) {
    lines.push(`  ${harness.padEnd(18)} ${String(stats.count).padStart(5)} files  ${formatBytes(stats.bytes).padStart(10)}  (${stats.open} open)`);
  }
  if (process.platform === "darwin") {
    lines.push("", "macOS indexing & snapshot hygiene:");
    for (const item of hygiene) {
      if (!item.exists) continue;
      const tm = item.timeMachineExcluded === true ? "TM:excluded" : item.timeMachineExcluded === false ? "TM:included" : "TM:unknown";
      const sp = item.spotlightSpared ? "Spotlight:spared" : "Spotlight:indexed";
      lines.push(`  [${sp} | ${tm}] ${item.path}`);
    }
  }
  context.stdout(lines.join("\n"));
}

async function runTracesRotate(context: ScoutCommandContext, args: string[]): Promise<void> {
  let json = false;
  let dryRun = false;
  let evictRaw = false;
  let includeUserHarnesses = false;
  let digestsOnly = false;
  let backendKind: "local" | "github" = "local";
  let repo: string | undefined;
  let branch = "main";
  let olderThanMs = DEFAULT_TRACE_ROTATION_AGE_MS;
  let limit: number | undefined;
  const harnessFlags: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") json = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--evict") evictRaw = true;
    else if (arg === "--include-user-harnesses") includeUserHarnesses = true;
    else if (arg === "--digests-only") digestsOnly = true;
    else if (arg === "--backend") {
      const val = nextValue(args, i, arg);
      if (val !== "local" && val !== "github") {
        throw new ScoutCliError(`Unsupported --backend "${val}". Use "local" or "github".`);
      }
      backendKind = val;
      i += 1;
    } else if (arg === "--repo") {
      repo = nextValue(args, i, arg);
      i += 1;
    } else if (arg === "--branch") {
      branch = nextValue(args, i, arg);
      i += 1;
    } else if (arg === "--older-than") {
      olderThanMs = parseDurationMs(nextValue(args, i, arg));
      i += 1;
    } else if (arg === "--limit") {
      const parsed = Number(nextValue(args, i, arg));
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new ScoutCliError("--limit must be a positive integer.");
      }
      limit = parsed;
      i += 1;
    } else if (arg === "--harness") {
      harnessFlags.push(nextValue(args, i, arg));
      i += 1;
    } else {
      throw new ScoutCliError(`Unknown option "${arg}" for scout traces rotate.`);
    }
  }

  const harnesses = parseHarnesses(harnessFlags, includeUserHarnesses);
  const supportPaths = resolveOpenScoutSupportPaths();
  const archiveRoot = defaultTraceArchiveRoot(supportPaths.supportDirectory);

  let backend: TraceArchiveBackend;
  if (backendKind === "github") {
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new ScoutCliError("--backend github requires --repo <owner/repo>.");
    }
    const suffix = process.platform === "darwin" ? SPOTLIGHT_NOINDEX_SUFFIX : "";
    backend = new GitHubForgeTraceBackend({
      repo,
      branch,
      checkoutDir: join(supportPaths.supportDirectory, `trace-forge-repo${suffix}`),
      stagingDir: join(archiveRoot, "staging"),
      uploadReleaseBlobs: !digestsOnly,
    });
  } else {
    backend = new LocalTraceArchiveBackend(archiveRoot);
  }

  const report = await rotateTraces({
    harnesses,
    olderThanMs,
    dryRun,
    evictRaw,
    maxTraces: limit,
    supportDirectory: supportPaths.supportDirectory,
    archiveRoot,
    backend,
  });

  if (json) {
    context.stdout(JSON.stringify(report, null, 2));
    return;
  }

  const prefix = report.dryRun ? "[dry-run] " : "";
  const lines = [
    `${prefix}Trace rotation (${report.backend}) for harnesses: ${report.harnesses.join(", ")}`,
    `  Discovered: ${report.discovered}  Eligible: ${report.eligible}  Skipped(open=${report.skippedOpen}, too-new=${report.skippedTooNew}, archived=${report.skippedAlreadyArchived})`,
    `  Archived:   ${report.archived}  (${formatBytes(report.rawBytesProcessed)} raw -> ${formatBytes(report.compressedBytesWritten)} compressed, ${report.redactionsTotal} secret redactions)`,
    `  Evicted:    ${report.evicted}  (${formatBytes(report.bytesFreed)} freed)`,
  ];
  if (report.errors.length > 0) {
    lines.push(`  Errors:     ${report.errors.length}`);
    for (const err of report.errors.slice(0, 5)) {
      lines.push(`    - ${err.traceId}: ${err.error}`);
    }
  }
  context.stdout(lines.join("\n"));
}

async function runTracesProtect(context: ScoutCommandContext, args: string[]): Promise<void> {
  const json = args.includes("--json");
  const supportPaths = resolveOpenScoutSupportPaths();
  const report = await applyScoutStorageHygiene(supportPaths);
  const hygiene = await inspectMacosPathHygiene(scoutStorageHygieneDirectories(supportPaths));

  if (json) {
    context.stdout(JSON.stringify({ report, hygiene }, null, 2));
    return;
  }

  if (report.platform !== "darwin") {
    context.stdout(`macOS Spotlight/Time Machine protection is only needed on darwin (current: ${report.platform}).`);
    return;
  }
  const lines = [
    `Protected ${report.excludedPaths.length} Scout storage directory(s) from Time Machine snapshots:`,
    ...report.excludedPaths.map((p) => `  ✓ ${p}`),
  ];
  if (report.failedPaths.length > 0) {
    lines.push("Failed:");
    for (const f of report.failedPaths) lines.push(`  ✗ ${f.path}: ${f.error}`);
  }
  context.stdout(lines.join("\n"));
}

async function runTracesFetch(context: ScoutCommandContext, args: string[]): Promise<void> {
  const traceId = args[0];
  if (!traceId || traceId.startsWith("-")) {
    throw new ScoutCliError("Usage: scout traces fetch <trace-id> [--out <file>] [--raw]");
  }
  let outPath: string | undefined;
  let raw = false;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--raw") raw = true;
    else if (arg === "--out") {
      outPath = nextValue(args, i, arg);
      i += 1;
    } else {
      throw new ScoutCliError(`Unknown option "${arg}" for scout traces fetch.`);
    }
  }

  const supportPaths = resolveOpenScoutSupportPaths();
  const archiveRoot = defaultTraceArchiveRoot(supportPaths.supportDirectory);
  const receipt = findReceiptByTraceId(traceId, archiveRoot);
  if (!receipt) {
    throw new ScoutCliError(`No archived trace receipt found matching "${traceId}" in ${archiveRoot}.`);
  }

  let compressed: Buffer;
  if (receipt.backend === "local") {
    const backend = new LocalTraceArchiveBackend(archiveRoot);
    compressed = await backend.fetchBlob(receipt.blobRef);
  } else if (receipt.backend === "github") {
    const match = /^github-release:\/\/([^/]+\/[^/]+)\//.exec(receipt.blobRef);
    if (!match?.[1]) {
      throw new ScoutCliError(`Malformed GitHub blobRef in receipt: ${receipt.blobRef}`);
    }
    const suffix = process.platform === "darwin" ? SPOTLIGHT_NOINDEX_SUFFIX : "";
    const backend = new GitHubForgeTraceBackend({
      repo: match[1],
      checkoutDir: join(supportPaths.supportDirectory, `trace-forge-repo${suffix}`),
      stagingDir: join(archiveRoot, "staging"),
    });
    compressed = await backend.fetchBlob(receipt.blobRef);
  } else {
    throw new ScoutCliError(`Fetching from backend "${receipt.backend}" requires a configured HTTP resolver.`);
  }

  const output = raw ? compressed : gunzipSync(compressed);
  if (outPath) {
    writeFileSync(outPath, output);
    context.stdout(`Restored ${receipt.traceId} (${formatBytes(output.byteLength)}) to ${outPath}`);
  } else if (raw) {
    process.stdout.write(output);
  } else {
    context.stdout(output.toString("utf8"));
  }
}
