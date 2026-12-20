import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { ScoutCommandContext } from "../context.ts";

export const DEFAULT_TELEMETRY_ENDPOINT = "http://127.0.0.1:43160";

export const SETUP_TELEMETRY_HELP = [
  "scout setup telemetry — inspect or configure local OTLP telemetry for Codex and Claude Code",
  "",
  "Usage:",
  "  scout setup telemetry --status [--endpoint <url>] [--json]",
  "  scout setup telemetry --dry-run [--endpoint <url>] [--json]",
  "  scout setup telemetry --apply [--endpoint <url>] [--json]",
  "",
  "Options:",
  "  --status           Read-only check of ~/.codex/config.toml and ~/.claude/settings.json (default)",
  "  --dry-run          Print the exact unified diff for each file without writing",
  "  --apply            Write changes atomically (creating a .bak backup for modified files)",
  `  --endpoint <url>   OTLP/HTTP collector base URL (default: ${DEFAULT_TELEMETRY_ENDPOINT})`,
].join("\n");

export type TelemetrySetupMode = "status" | "dry-run" | "apply";

export type TelemetryTargetHarness = "codex" | "claude";

export type TelemetryTargetChange = "added" | "updated" | "unchanged";

export type TelemetryTargetPlan = {
  harness: TelemetryTargetHarness;
  path: string;
  exists: boolean;
  configured: boolean;
  status: "configured" | "needs_update" | "missing";
  change: TelemetryTargetChange;
  currentEndpoint: string | null;
  targetEndpoint: string;
  before: string;
  after: string;
  diff: string;
  details: string[];
};

export type TelemetryTargetApplyResult = TelemetryTargetPlan & {
  applied: boolean;
  backupPath: string | null;
};

export type TelemetrySetupReport = {
  schema: "scout.setup.telemetry/v1";
  mode: TelemetrySetupMode;
  endpoint: string;
  configured: boolean;
  targets: TelemetryTargetApplyResult[];
};

export type ParsedSetupTelemetryArgs = {
  help: boolean;
  mode: TelemetrySetupMode;
  endpoint: string;
};

export function normalizeTelemetryEndpoint(raw: string | undefined): string {
  const candidate = (raw ?? DEFAULT_TELEMETRY_ENDPOINT).trim();
  if (!candidate) throw new Error("telemetry endpoint must not be empty");
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`invalid telemetry endpoint URL: ${candidate}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`telemetry endpoint must use http:// or https:// (got ${parsed.protocol})`);
  }
  return candidate.replace(/\/+$/, "");
}

export function parseSetupTelemetryArgs(args: string[]): ParsedSetupTelemetryArgs {
  if (args.includes("--help") || args.includes("-h")) {
    return { help: true, mode: "status", endpoint: DEFAULT_TELEMETRY_ENDPOINT };
  }

  let mode: TelemetrySetupMode | null = null;
  let rawEndpoint: string | undefined;

  const setMode = (next: TelemetrySetupMode) => {
    if (mode && mode !== next) {
      throw new Error(`cannot combine --${mode} with --${next}`);
    }
    mode = next;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--status") {
      setMode("status");
    } else if (arg === "--dry-run") {
      setMode("dry-run");
    } else if (arg === "--apply") {
      setMode("apply");
    } else if (arg === "--endpoint") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error("missing value for --endpoint");
      rawEndpoint = value;
      i += 1;
    } else if (arg.startsWith("--endpoint=")) {
      const value = arg.slice("--endpoint=".length);
      if (!value) throw new Error("missing value for --endpoint");
      rawEndpoint = value;
    } else {
      throw new Error(`unexpected argument for setup telemetry: ${arg}`);
    }
  }

  return {
    help: false,
    mode: mode ?? "status",
    endpoint: normalizeTelemetryEndpoint(rawEndpoint),
  };
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function codexOtelLines(endpoint: string): {
  exporter: string;
  trace_exporter: string;
  metrics_exporter: string;
  log_user_prompt: string;
} {
  const safe = escapeTomlString(endpoint);
  return {
    log_user_prompt: "log_user_prompt = false",
    exporter: `exporter = { otlp-http = { endpoint = "${safe}/v1/logs", protocol = "binary" } }`,
    trace_exporter: `trace_exporter = { otlp-http = { endpoint = "${safe}/v1/traces", protocol = "binary" } }`,
    metrics_exporter: `metrics_exporter = { otlp-http = { endpoint = "${safe}/v1/metrics", protocol = "binary" } }`,
  };
}

function extractCodexCurrentEndpoint(sectionLines: readonly string[]): string | null {
  for (const line of sectionLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^(?:exporter|trace_exporter|metrics_exporter)\s*=.*endpoint\s*=\s*"([^"]+)"/);
    if (match?.[1]) {
      return match[1].replace(/\/v1\/(?:logs|traces|metrics)$/, "");
    }
  }
  return null;
}

export function mergeCodexOtelToml(
  source: string | null,
  endpoint: string,
): {
  before: string;
  after: string;
  change: TelemetryTargetChange;
  currentEndpoint: string | null;
  configured: boolean;
  details: string[];
} {
  const before = source ?? "";
  const normalized = before.replace(/\r\n/g, "\n");
  const lines = normalized.length === 0 ? [] : normalized.split("\n");
  // Drop trailing empty split entry caused by trailing newline so line indexing is clean.
  const hadTrailingNewline = normalized.endsWith("\n");
  if (hadTrailingNewline) lines.pop();

  const target = codexOtelLines(endpoint);
  const headerIndex = lines.findIndex((line) => /^\s*\[otel\]\s*(?:#.*)?$/.test(line));

  if (headerIndex < 0) {
    const block = [
      "[otel]",
      target.log_user_prompt,
      target.exporter,
      target.trace_exporter,
      target.metrics_exporter,
    ];
    const nextLines = lines.length === 0
      ? block
      : lines[lines.length - 1]!.trim() === ""
        ? [...lines, ...block]
        : [...lines, "", ...block];
    const after = `${nextLines.join("\n")}\n`;
    return {
      before,
      after,
      change: source === null ? "added" : "updated",
      currentEndpoint: null,
      configured: false,
      details: ["Missing [otel] section in Codex config.toml"],
    };
  }

  let sectionEnd = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i]!)) {
      sectionEnd = i;
      break;
    }
  }

  const sectionBody = lines.slice(headerIndex + 1, sectionEnd);
  const currentEndpoint = extractCodexCurrentEndpoint(sectionBody);

  let foundExporter = false;
  let foundTrace = false;
  let foundMetrics = false;
  let foundLogPrompt = false;

  const updatedBody = sectionBody.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) return line;
    if (/^exporter\s*=/.test(trimmed)) {
      foundExporter = true;
      return target.exporter;
    }
    if (/^trace_exporter\s*=/.test(trimmed)) {
      foundTrace = true;
      return target.trace_exporter;
    }
    if (/^metrics_exporter\s*=/.test(trimmed)) {
      foundMetrics = true;
      return target.metrics_exporter;
    }
    if (/^log_user_prompt\s*=/.test(trimmed)) {
      foundLogPrompt = true;
      return line;
    }
    return line;
  });

  // Insert missing keys right before any trailing blank lines in the [otel] section.
  let insertAt = updatedBody.length;
  while (insertAt > 0 && updatedBody[insertAt - 1]!.trim() === "") {
    insertAt -= 1;
  }
  const missing: string[] = [];
  if (!foundLogPrompt) missing.push(target.log_user_prompt);
  if (!foundExporter) missing.push(target.exporter);
  if (!foundTrace) missing.push(target.trace_exporter);
  if (!foundMetrics) missing.push(target.metrics_exporter);
  if (missing.length > 0) {
    updatedBody.splice(insertAt, 0, ...missing);
  }

  const nextLines = [
    ...lines.slice(0, headerIndex + 1),
    ...updatedBody,
    ...lines.slice(sectionEnd),
  ];
  const after = `${nextLines.join("\n")}\n`;
  const unchanged = after === before || after === `${normalized}${hadTrailingNewline ? "" : "\n"}` && before === after;

  const details: string[] = [];
  if (unchanged) {
    details.push(`Codex [otel] already points to ${endpoint}`);
  } else {
    if (!foundExporter) details.push("Add [otel].exporter");
    else if (currentEndpoint !== endpoint) details.push(`Update [otel].exporter from ${currentEndpoint ?? "custom"} to ${endpoint}`);
    if (!foundTrace) details.push("Add [otel].trace_exporter");
    if (!foundMetrics) details.push("Add [otel].metrics_exporter");
    if (!foundLogPrompt) details.push("Set [otel].log_user_prompt = false");
  }

  return {
    before,
    after: unchanged ? before : after,
    change: unchanged ? "unchanged" : "updated",
    currentEndpoint,
    configured: unchanged,
    details,
  };
}

export function mergeClaudeTelemetrySettings(
  source: string | null,
  endpoint: string,
): {
  before: string;
  after: string;
  change: TelemetryTargetChange;
  currentEndpoint: string | null;
  configured: boolean;
  details: string[];
} {
  const before = source ?? "";
  let parsed: Record<string, unknown> = {};

  if (source !== null && source.trim().length > 0) {
    let raw: unknown;
    try {
      raw = JSON.parse(source);
    } catch (error) {
      throw new Error(`failed to parse Claude settings.json: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Claude settings.json must contain a top-level JSON object");
    }
    parsed = { ...(raw as Record<string, unknown>) };
  }

  const existingEnv = parsed.env && typeof parsed.env === "object" && !Array.isArray(parsed.env)
    ? { ...(parsed.env as Record<string, unknown>) }
    : {};

  const currentTelemetry = typeof existingEnv.CLAUDE_CODE_ENABLE_TELEMETRY === "string"
    ? existingEnv.CLAUDE_CODE_ENABLE_TELEMETRY
    : null;
  const currentEndpoint = typeof existingEnv.OTEL_EXPORTER_OTLP_ENDPOINT === "string"
    ? existingEnv.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, "")
    : null;
  const currentProtocol = typeof existingEnv.OTEL_EXPORTER_OTLP_PROTOCOL === "string"
    ? existingEnv.OTEL_EXPORTER_OTLP_PROTOCOL
    : null;

  const alreadyConfigured = currentTelemetry === "1"
    && currentEndpoint === endpoint
    && currentProtocol === "http/json";

  if (alreadyConfigured && source !== null) {
    return {
      before,
      after: before,
      change: "unchanged",
      currentEndpoint,
      configured: true,
      details: [`Claude Code telemetry env already points to ${endpoint} (http/json)`],
    };
  }

  const nextEnv: Record<string, unknown> = {
    ...existingEnv,
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  };
  const nextObject: Record<string, unknown> = {
    ...parsed,
    env: nextEnv,
  };
  const after = `${JSON.stringify(nextObject, null, 2)}\n`;

  const details: string[] = [];
  if (currentTelemetry !== "1") details.push('Set env.CLAUDE_CODE_ENABLE_TELEMETRY = "1"');
  if (currentEndpoint !== endpoint) details.push(`Set env.OTEL_EXPORTER_OTLP_ENDPOINT = "${endpoint}"`);
  if (currentProtocol !== "http/json") details.push('Set env.OTEL_EXPORTER_OTLP_PROTOCOL = "http/json"');

  return {
    before,
    after,
    change: source === null ? "added" : "updated",
    currentEndpoint,
    configured: false,
    details,
  };
}

export function renderUnifiedDiff(filePath: string, before: string, after: string): string {
  if (before === after) return "";
  const oldLines = before.length === 0 ? [] : before.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const newLines = after.length === 0 ? [] : after.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const contextBefore = Math.max(0, prefix - 2);
  const oldChangeEnd = oldLines.length - suffix;
  const newChangeEnd = newLines.length - suffix;
  const contextAfterOld = Math.min(oldLines.length, oldChangeEnd + 2);
  const contextAfterNew = Math.min(newLines.length, newChangeEnd + 2);

  const oldCount = contextAfterOld - contextBefore;
  const newCount = contextAfterNew - contextBefore;
  const oldStart = oldCount === 0 ? 0 : contextBefore + 1;
  const newStart = newCount === 0 ? 0 : contextBefore + 1;

  const out = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
  ];

  for (let i = contextBefore; i < prefix; i += 1) {
    out.push(` ${oldLines[i]}`);
  }
  for (let i = prefix; i < oldChangeEnd; i += 1) {
    out.push(`-${oldLines[i]}`);
  }
  for (let i = prefix; i < newChangeEnd; i += 1) {
    out.push(`+${newLines[i]}`);
  }
  for (let i = oldChangeEnd; i < contextAfterOld; i += 1) {
    out.push(` ${oldLines[i]}`);
  }

  return out.join("\n");
}

function readOptionalFile(path: string): { exists: boolean; content: string | null } {
  if (!existsSync(path)) return { exists: false, content: null };
  return { exists: true, content: readFileSync(path, "utf8") };
}

function writeAtomicallyWithBackup(targetPath: string, content: string, exists: boolean): string | null {
  mkdirSync(dirname(targetPath), { recursive: true });
  let backupPath: string | null = null;
  if (exists) {
    backupPath = `${targetPath}.bak`;
    copyFileSync(targetPath, backupPath);
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw error;
  }
  return backupPath;
}

export function planTelemetrySetup(options: { homeDir?: string; endpoint?: string } = {}): {
  endpoint: string;
  configured: boolean;
  targets: TelemetryTargetPlan[];
} {
  const home = options.homeDir ?? homedir();
  const endpoint = normalizeTelemetryEndpoint(options.endpoint);

  const codexPath = join(home, ".codex", "config.toml");
  const codexFile = readOptionalFile(codexPath);
  const codexMerged = mergeCodexOtelToml(codexFile.content, endpoint);
  const codexPlan: TelemetryTargetPlan = {
    harness: "codex",
    path: codexPath,
    exists: codexFile.exists,
    configured: codexMerged.configured,
    status: codexMerged.configured ? "configured" : codexFile.exists ? "needs_update" : "missing",
    change: codexMerged.change,
    currentEndpoint: codexMerged.currentEndpoint,
    targetEndpoint: endpoint,
    before: codexMerged.before,
    after: codexMerged.after,
    diff: renderUnifiedDiff(codexPath, codexMerged.before, codexMerged.after),
    details: codexMerged.details,
  };

  const claudePath = join(home, ".claude", "settings.json");
  const claudeFile = readOptionalFile(claudePath);
  const claudeMerged = mergeClaudeTelemetrySettings(claudeFile.content, endpoint);
  const claudePlan: TelemetryTargetPlan = {
    harness: "claude",
    path: claudePath,
    exists: claudeFile.exists,
    configured: claudeMerged.configured,
    status: claudeMerged.configured ? "configured" : claudeFile.exists ? "needs_update" : "missing",
    change: claudeMerged.change,
    currentEndpoint: claudeMerged.currentEndpoint,
    targetEndpoint: endpoint,
    before: claudeMerged.before,
    after: claudeMerged.after,
    diff: renderUnifiedDiff(claudePath, claudeMerged.before, claudeMerged.after),
    details: claudeMerged.details,
  };

  const targets = [codexPlan, claudePlan];
  return {
    endpoint,
    configured: targets.every((target) => target.configured),
    targets,
  };
}

export function inspectTelemetrySetup(options: { homeDir?: string; endpoint?: string } = {}): TelemetrySetupReport {
  const plan = planTelemetrySetup(options);
  return {
    schema: "scout.setup.telemetry/v1",
    mode: "status",
    endpoint: plan.endpoint,
    configured: plan.configured,
    targets: plan.targets.map((target) => ({ ...target, applied: false, backupPath: null })),
  };
}

export function applyTelemetrySetup(options: { homeDir?: string; endpoint?: string } = {}): TelemetrySetupReport {
  const plan = planTelemetrySetup(options);
  const results: TelemetryTargetApplyResult[] = plan.targets.map((target) => {
    if (target.change === "unchanged") {
      return { ...target, applied: false, backupPath: null };
    }
    const backupPath = writeAtomicallyWithBackup(target.path, target.after, target.exists);
    return {
      ...target,
      exists: true,
      configured: true,
      status: "configured",
      applied: true,
      backupPath,
    };
  });

  return {
    schema: "scout.setup.telemetry/v1",
    mode: "apply",
    endpoint: plan.endpoint,
    configured: results.every((target) => target.configured),
    targets: results,
  };
}

function formatTelemetryReport(report: TelemetrySetupReport): string {
  const lines: string[] = [
    `Scout telemetry setup (${report.mode}) — endpoint ${report.endpoint}`,
  ];
  for (const target of report.targets) {
    const label = target.harness === "codex" ? "Codex" : "Claude Code";
    const state = report.mode === "apply"
      ? target.applied
        ? `${target.change}${target.backupPath ? ` (backup: ${target.backupPath})` : ""}`
        : "unchanged"
      : target.status;
    lines.push(`- ${label} (${target.path}): ${state}`);
    for (const detail of target.details) {
      lines.push(`    ${detail}`);
    }
    if (report.mode === "dry-run" && target.diff) {
      lines.push("");
      lines.push(target.diff);
      lines.push("");
    }
  }
  if (report.mode === "status" && !report.configured) {
    lines.push("Run `scout setup telemetry --dry-run` to preview changes or `scout setup telemetry --apply` to write them.");
  }
  return lines.join("\n");
}

export async function runSetupTelemetryCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const parsed = parseSetupTelemetryArgs(args);
  if (parsed.help) {
    context.output.writeText(SETUP_TELEMETRY_HELP);
    return;
  }
  const homeDir = context.env.HOME?.trim() || undefined;
  let report: TelemetrySetupReport;
  if (parsed.mode === "apply") {
    report = applyTelemetrySetup({ homeDir, endpoint: parsed.endpoint });
  } else if (parsed.mode === "dry-run") {
    const plan = planTelemetrySetup({ homeDir, endpoint: parsed.endpoint });
    report = {
      schema: "scout.setup.telemetry/v1",
      mode: "dry-run",
      endpoint: plan.endpoint,
      configured: plan.configured,
      targets: plan.targets.map((target) => ({ ...target, applied: false, backupPath: null })),
    };
  } else {
    report = inspectTelemetrySetup({ homeDir, endpoint: parsed.endpoint });
  }

  context.output.writeValue(report, formatTelemetryReport);
}
