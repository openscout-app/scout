#!/usr/bin/env bun
/**
 * Reusable Clean-VM E2E Release Smoke & Budget Gate for @openscout/scout.
 *
 * Runs a deterministic 6-stage verification battery in total isolation
 * (/tmp/scout-vm-smoke-<runId>/, zero monorepo checkout) either on a clean
 * remote SSH host (--host <ssh-host>) or in a local temp sandbox (--local).
 *
 * Usage:
 *   bun scripts/vm-smoke-release.ts --host <ssh-host> [--build | --tarball <path> | --npm <version>] [--extension <name>=<tgz>] [--json]
 *   bun scripts/vm-smoke-release.ts --local [--build | --tarball <path> | --npm <version>] [--extension <name>=<tgz>] [--json]
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type VmSmokeTargetMode = "remote" | "local";
export type VmSmokeSourceMode = "build" | "tarball" | "npm";

export type VmSmokeExtensionSpec = {
  name: string;
  sourcePath: string;
};

export type VmSmokeBudgets = {
  maxTgzMb: number | null;
  maxDistMb: number | null;
  maxBrokerRssMb: number | null;
  maxMcpRssMb: number | null;
};

export type VmSmokeOptions = {
  help: boolean;
  targetMode: VmSmokeTargetMode;
  host: string | null;
  sourceMode: VmSmokeSourceMode;
  forceBuild: boolean;
  tarballPath: string | null;
  npmVersion: string | null;
  extensions: VmSmokeExtensionSpec[];
  budgets: VmSmokeBudgets;
  json: boolean;
  offline: boolean;
  keepTmp: boolean;
  coldRuns: number;
  sshOptions: string[];
};

export type StageStatus = "pass" | "fail" | "skip";

export type TimingSummary = {
  command: string;
  runs: number;
  samplesMs: number[];
  medianMs: number;
  minMs: number;
  maxMs: number;
};

export type FootprintMetrics = {
  installMode: "tarball" | "npm";
  installMethod: "bun-install" | "bun-add" | "offline-vendor";
  packageVersion: string | null;
  tgzBytes: number | null;
  distBytes: number | null;
  totalInstalledBytes: number | null;
  installMs: number | null;
  mcpAppGzCount: number;
  snapshotJunkCount: number;
};

export type CliMetrics = {
  version: TimingSummary | null;
  help: TimingSummary | null;
  whoami: TimingSummary | null;
  initOk: boolean;
  doctorOk: boolean;
  doctorAssessment: string | null;
  doctorBunSupported: boolean | null;
  nodeFallback: {
    available: boolean;
    ok: boolean;
    version: string | null;
    ms: number | null;
    skipped: boolean;
  };
};

export type BrokerMetrics = {
  port1: number | null;
  port2: number | null;
  boot1Ms: number | null;
  boot2Ms: number | null;
  nodeId1: string | null;
  nodeId2: string | null;
  storeId1: string | null;
  storeId2: string | null;
  seq1: number | null;
  seqAfterWrite: number | null;
  seq2: number | null;
  whoCount: number | null;
  rss1Bytes: number | null;
  rss2Bytes: number | null;
  maxRssBytes: number | null;
};

export type McpMetrics = {
  serverName: string | null;
  toolCount: number;
  requiredToolsPresent: boolean;
  missingTools: string[];
  whoamiOk: boolean;
  resourceCount: number;
  uiResourceCount: number;
  missingUiResources: string[];
  radarBytes: number | null;
  radarSha256: string | null;
  radarGzMatches: boolean;
  rssBytes: number | null;
  exitCode: number | null;
};

export type ExtensionCheckResult = {
  name: string;
  installed: boolean;
  listed: boolean;
  helpCheck: {
    ran: boolean;
    ok: boolean;
    exitCode: number | null;
    skippedReason: string | null;
  };
  removed: boolean;
  verifiedRemoved: boolean;
  error?: string;
};

export type SmokeStageResult<TDetails = Record<string, unknown>> = {
  name: string;
  status: StageStatus;
  durationMs: number;
  details: TDetails;
  error?: string;
};

export type VmSmokeRunnerResult = {
  schemaVersion: 1;
  runId: string;
  workDir: string;
  platform: string;
  arch: string;
  bunVersion: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  stages: {
    footprint: SmokeStageResult<FootprintMetrics>;
    cli: SmokeStageResult<CliMetrics>;
    broker: SmokeStageResult<BrokerMetrics>;
    mcp: SmokeStageResult<McpMetrics>;
    extensions: SmokeStageResult<{ results: ExtensionCheckResult[] }>;
  };
  stagesPassed: boolean;
};

export type BudgetCheck = {
  metric: string;
  actual: number | null;
  limit: number | null;
  unit: string;
  passed: boolean;
  skipped: boolean;
};

export type BudgetEvaluation = {
  passed: boolean;
  checks: BudgetCheck[];
};

export type VmSmokeReport = {
  schemaVersion: 1;
  ok: boolean;
  targetMode: VmSmokeTargetMode;
  target: string;
  sourceMode: VmSmokeSourceMode;
  sourceRef: string;
  runner: VmSmokeRunnerResult;
  budgets: BudgetEvaluation;
  cleanedUp: boolean;
};

export type RemoteSmokeScriptConfig = {
  runId: string;
  workDir: string;
  installMode: "tarball" | "npm";
  tarballPath: string | null;
  npmVersion: string | null;
  offline: boolean;
  offlineVendorNodeModules: string[] | null;
  coldRuns: number;
  extensions: Array<{ name: string; archivePath: string }>;
};

export const DEFAULT_BUDGETS: VmSmokeBudgets = {
  maxTgzMb: 6.5,
  maxDistMb: 16,
  maxBrokerRssMb: 200,
  maxMcpRssMb: null,
};

export const REQUIRED_MCP_TOOLS = [
  "ask",
  "reply",
  "whoami",
  "announce",
  "show",
  "host_list",
  "agent_search",
  "flight_get",
  "wait",
] as const;

export const EXPECTED_MCP_APP_RESOURCES = [
  "ui://scout/flight-tail.html",
  "ui://scout/artifacts.html",
  "ui://scout/show-preview.html",
  "ui://scout/radar.html",
  "ui://scout/rooms.html",
  "ui://scout/viewport.html",
  "ui://scout/decision.html",
  "ui://scout/board.html",
  "ui://scout/work.html",
  "ui://scout/handoff.html",
  "ui://scout/verification.html",
] as const;

const JSON_MARKER_BEGIN = "__SCOUT_VM_SMOKE_JSON_BEGIN__";
const JSON_MARKER_END = "__SCOUT_VM_SMOKE_JSON_END__";
const EXTENSION_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_HOST_RE = /^[A-Za-z0-9._@:[\]-]+$/;
const SAFE_NPM_VERSION_RE = /^[A-Za-z0-9._+-]+$/;
const BYTES_PER_MIB = 1024 * 1024;

export function renderVmSmokeUsage(): string {
  return [
    "Usage: bun scripts/vm-smoke-release.ts (--host <ssh-host> | --local) [options]",
    "",
    "Run a clean, isolated 6-stage @openscout/scout release smoke and budget gate.",
    "",
    "Target (exactly one required):",
    "  --host <ssh-host>           Run on a clean remote SSH VM under /tmp/scout-vm-smoke-<runId>/",
    "  --local                     Run in an isolated local /tmp/scout-vm-smoke-<runId>/ sandbox",
    "",
    "Artifact source (optional; defaults to packing local packages/cli):",
    "  --build                     Rebuild packages/cli (OPENSCOUT_SKIP_SCOUTD=1) before packing",
    "  --tarball <path>            Test an explicit pre-built @openscout/scout .tgz",
    "  --npm <version>             Install published @openscout/scout@<version> via bun add",
    "",
    "Optional checks & budgets:",
    "  --extension <name>=<tgz>    Verify extension install/list/help/remove lifecycle (repeatable)",
    "  --max-tgz-mb <number>       Max tarball size in MiB (default: 6.5; 'none' to disable)",
    "  --max-dist-mb <number>      Max unpacked dist/ size in MiB (default: 16; 'none' to disable)",
    "  --max-broker-rss-mb <num>   Max broker VmRSS in MiB (default: 200; 'none' to disable)",
    "  --max-mcp-rss-mb <num>      Optional max MCP server VmRSS in MiB (default: none)",
    "  --cold-runs <n>             Number of CLI cold-start timing runs (default: 5)",
    "  --offline                   Use offline dependency install (for air-gapped local sandboxes/CI)",
    "  --ssh-opt <option>          Extra option passed to ssh/scp (repeatable)",
    "  --keep-tmp                  Keep /tmp/scout-vm-smoke-<runId>/ after the run",
    "  --json                      Print structured JSON report to stdout",
    "  --help, -h                  Show this help",
  ].join("\n");
}

function parsePositiveBudget(flag: string, raw: string | undefined): number | null {
  if (raw === undefined || raw === "") {
    throw new Error(`${flag} requires a numeric value (or 'none')`);
  }
  const lowered = raw.trim().toLowerCase();
  if (lowered === "none" || lowered === "off" || lowered === "disabled") {
    return null;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${flag} must be a positive number or 'none', got: ${raw}`);
  }
  return value;
}

function parseExtensionFlag(raw: string | undefined): VmSmokeExtensionSpec {
  if (!raw) {
    throw new Error("--extension requires <name>=<tgz-or-dir>");
  }
  const eq = raw.indexOf("=");
  if (eq <= 0 || eq === raw.length - 1) {
    throw new Error(`--extension must use <name>=<path> format, got: ${raw}`);
  }
  const name = raw.slice(0, eq).trim();
  const sourcePath = raw.slice(eq + 1).trim();
  if (!EXTENSION_NAME_RE.test(name)) {
    throw new Error(`Invalid extension name "${name}": must match ${EXTENSION_NAME_RE}`);
  }
  if (!sourcePath) {
    throw new Error(`--extension "${name}" requires a non-empty archive or directory path`);
  }
  return { name, sourcePath };
}

export function parseVmSmokeArgs(argv: readonly string[]): VmSmokeOptions {
  let help = false;
  let host: string | null = null;
  let local = false;
  let forceBuild = false;
  let tarballPath: string | null = null;
  let npmVersion: string | null = null;
  const extensions: VmSmokeExtensionSpec[] = [];
  const budgets: VmSmokeBudgets = { ...DEFAULT_BUDGETS };
  let json = false;
  let offline = false;
  let keepTmp = false;
  let coldRuns = 5;
  const sshOptions: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--local") {
      local = true;
      continue;
    }
    if (token === "--build") {
      forceBuild = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--offline") {
      offline = true;
      continue;
    }
    if (token === "--keep-tmp") {
      keepTmp = true;
      continue;
    }

    if (!token.startsWith("-")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }

    const eqIndex = token.indexOf("=");
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;
    const consumeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case "--host": {
        const value = consumeValue().trim();
        if (!value || !SAFE_HOST_RE.test(value) || value.startsWith("-")) {
          throw new Error(`Invalid --host value: ${value || "(empty)"}`);
        }
        host = value;
        break;
      }
      case "--tarball": {
        const value = consumeValue().trim();
        if (!value) throw new Error("--tarball requires a path");
        tarballPath = value;
        break;
      }
      case "--npm": {
        const value = consumeValue().trim();
        if (!value || !SAFE_NPM_VERSION_RE.test(value)) {
          throw new Error(`Invalid --npm version: ${value || "(empty)"}`);
        }
        npmVersion = value;
        break;
      }
      case "--extension": {
        extensions.push(parseExtensionFlag(consumeValue()));
        break;
      }
      case "--max-tgz-mb":
        budgets.maxTgzMb = parsePositiveBudget(flag, consumeValue());
        break;
      case "--max-dist-mb":
        budgets.maxDistMb = parsePositiveBudget(flag, consumeValue());
        break;
      case "--max-broker-rss-mb":
        budgets.maxBrokerRssMb = parsePositiveBudget(flag, consumeValue());
        break;
      case "--max-mcp-rss-mb":
        budgets.maxMcpRssMb = parsePositiveBudget(flag, consumeValue());
        break;
      case "--cold-runs": {
        const raw = consumeValue();
        const parsed = Number.parseInt(raw, 10);
        if (!/^\d+$/.test(raw) || parsed < 1 || parsed > 25) {
          throw new Error(`--cold-runs must be an integer between 1 and 25, got: ${raw}`);
        }
        coldRuns = parsed;
        break;
      }
      case "--ssh-opt": {
        const value = consumeValue().trim();
        if (!value) throw new Error("--ssh-opt requires a value");
        sshOptions.push(value);
        break;
      }
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }

  if (help) {
    return {
      help: true,
      targetMode: local ? "local" : "remote",
      host,
      sourceMode: npmVersion ? "npm" : tarballPath ? "tarball" : "build",
      forceBuild,
      tarballPath,
      npmVersion,
      extensions,
      budgets,
      json,
      offline,
      keepTmp,
      coldRuns,
      sshOptions,
    };
  }

  if (host && local) {
    throw new Error("Specify either --host <ssh-host> or --local, not both.");
  }
  if (!host && !local) {
    throw new Error("A target is required: pass --host <ssh-host> or --local.");
  }

  const sourceFlags = [forceBuild, tarballPath !== null, npmVersion !== null].filter(Boolean).length;
  if (sourceFlags > 1) {
    throw new Error("Specify at most one of --build, --tarball <path>, or --npm <version>.");
  }

  const seenExt = new Set<string>();
  for (const ext of extensions) {
    if (seenExt.has(ext.name)) {
      throw new Error(`Duplicate --extension name: ${ext.name}`);
    }
    seenExt.add(ext.name);
  }

  const sourceMode: VmSmokeSourceMode = npmVersion
    ? "npm"
    : tarballPath
      ? "tarball"
      : "build";

  return {
    help: false,
    targetMode: local ? "local" : "remote",
    host,
    sourceMode,
    forceBuild,
    tarballPath,
    npmVersion,
    extensions,
    budgets,
    json,
    offline,
    keepTmp,
    coldRuns,
    sshOptions,
  };
}

function bytesToMiB(bytes: number | null): number | null {
  if (bytes === null || !Number.isFinite(bytes)) return null;
  return Math.round((bytes / BYTES_PER_MIB) * 100) / 100;
}

export function evaluateBudgets(
  runner: VmSmokeRunnerResult,
  budgets: VmSmokeBudgets,
): BudgetEvaluation {
  const checks: BudgetCheck[] = [];

  const addCheck = (metric: string, actualBytes: number | null, limitMb: number | null) => {
    const actualMb = bytesToMiB(actualBytes);
    if (limitMb === null) {
      checks.push({ metric, actual: actualMb, limit: null, unit: "MiB", passed: true, skipped: true });
      return;
    }
    if (actualMb === null) {
      // Tarball size is N/A in --npm mode; broker/dist/mcp missing when budget set should fail if stage failed or skip for npm tgz.
      const isNpmTarball = metric === "tgz_size" && runner.stages.footprint.details.installMode === "npm";
      checks.push({
        metric,
        actual: null,
        limit: limitMb,
        unit: "MiB",
        passed: isNpmTarball,
        skipped: isNpmTarball,
      });
      return;
    }
    checks.push({
      metric,
      actual: actualMb,
      limit: limitMb,
      unit: "MiB",
      passed: actualMb <= limitMb,
      skipped: false,
    });
  };

  addCheck("tgz_size", runner.stages.footprint.details.tgzBytes, budgets.maxTgzMb);
  addCheck("dist_size", runner.stages.footprint.details.distBytes, budgets.maxDistMb);
  addCheck("broker_rss", runner.stages.broker.details.maxRssBytes, budgets.maxBrokerRssMb);
  if (budgets.maxMcpRssMb !== null) {
    addCheck("mcp_rss", runner.stages.mcp.details.rssBytes, budgets.maxMcpRssMb);
  }

  return {
    passed: checks.every((check) => check.passed),
    checks,
  };
}

function formatMiB(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "N/A";
  return `${(bytes / BYTES_PER_MIB).toFixed(2)} MiB`;
}

function formatMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "N/A";
  return `${Math.round(ms)} ms`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : `${text}${" ".repeat(width - text.length)}`;
}

export function formatSmokeReport(report: VmSmokeReport): string {
  const { runner, budgets } = report;
  const lines: string[] = [];
  const verdict = report.ok ? "PASS" : "FAIL";
  const pkgVersion = runner.stages.footprint.details.packageVersion ?? "unknown";

  lines.push(`Scout Clean-VM Release Smoke & Budget Gate: ${verdict}`);
  lines.push(
    `Target: ${report.target} (${report.targetMode}) | Source: ${report.sourceMode} (${report.sourceRef}) | Version: ${pkgVersion}`,
  );
  lines.push(
    `Host env: ${runner.platform}/${runner.arch} | Bun ${runner.bunVersion} | Duration: ${formatMs(runner.durationMs)} | Cleanup: ${report.cleanedUp ? "removed" : "kept"}`,
  );
  lines.push("");

  lines.push("Stages:");
  const stageRows: Array<[string, StageStatus, string, string]> = [
    [
      "1. Footprint & Install",
      runner.stages.footprint.status,
      formatMs(runner.stages.footprint.durationMs),
      runner.stages.footprint.error
        ?? `tgz=${formatMiB(runner.stages.footprint.details.tgzBytes)}, dist=${formatMiB(runner.stages.footprint.details.distBytes)}, total=${formatMiB(runner.stages.footprint.details.totalInstalledBytes)}, install=${formatMs(runner.stages.footprint.details.installMs)} (${runner.stages.footprint.details.installMethod})`,
    ],
    [
      "2. CLI Cold-Start & Init",
      runner.stages.cli.status,
      formatMs(runner.stages.cli.durationMs),
      runner.stages.cli.error
        ?? `version=${formatMs(runner.stages.cli.details.version?.medianMs ?? null)}, help=${formatMs(runner.stages.cli.details.help?.medianMs ?? null)}, whoami=${formatMs(runner.stages.cli.details.whoami?.medianMs ?? null)}, node=${runner.stages.cli.details.nodeFallback.skipped ? "skip" : runner.stages.cli.details.nodeFallback.ok ? "ok" : "fail"}`,
    ],
    [
      "3. Spine Broker & Restart",
      runner.stages.broker.status,
      formatMs(runner.stages.broker.durationMs),
      runner.stages.broker.error
        ?? `nodeId=${runner.stages.broker.details.nodeId1 ?? "none"} (persisted), seq=${runner.stages.broker.details.seq1 ?? "?"}->${runner.stages.broker.details.seqAfterWrite ?? "?"}->${runner.stages.broker.details.seq2 ?? "?"}, rss=${formatMiB(runner.stages.broker.details.maxRssBytes)}`,
    ],
    [
      "4. MCP Stdio & Apps",
      runner.stages.mcp.status,
      formatMs(runner.stages.mcp.durationMs),
      runner.stages.mcp.error
        ?? `tools=${runner.stages.mcp.details.toolCount}, ui=${runner.stages.mcp.details.uiResourceCount}/${EXPECTED_MCP_APP_RESOURCES.length}, radar=${runner.stages.mcp.details.radarBytes ? `${Math.round(runner.stages.mcp.details.radarBytes / 1024)} KiB` : "N/A"}, rss=${formatMiB(runner.stages.mcp.details.rssBytes)}`,
    ],
    [
      "5. Extensions Lifecycle",
      runner.stages.extensions.status,
      formatMs(runner.stages.extensions.durationMs),
      runner.stages.extensions.error
        ?? (runner.stages.extensions.status === "skip"
          ? "no --extension specs provided"
          : `${runner.stages.extensions.details.results.length} extension(s) verified`),
    ],
  ];

  for (const [label, status, dur, detail] of stageRows) {
    const tag = status === "pass" ? "[PASS]" : status === "skip" ? "[SKIP]" : "[FAIL]";
    lines.push(`  ${tag} ${pad(label, 27)} ${pad(dur, 10)} ${detail}`);
  }

  lines.push("");
  lines.push("Budgets:");
  for (const check of budgets.checks) {
    const tag = check.skipped ? "[SKIP]" : check.passed ? "[PASS]" : "[FAIL]";
    const actualText = check.actual === null ? "N/A" : `${check.actual.toFixed(2)} ${check.unit}`;
    const limitText = check.limit === null ? "unbounded" : `<= ${check.limit.toFixed(2)} ${check.unit}`;
    lines.push(`  ${tag} ${pad(check.metric, 14)} ${pad(actualText, 14)} (budget: ${limitText})`);
  }

  return lines.join("\n");
}

/**
 * Generates the self-contained ES module verification runner executed inside
 * the isolated sandbox directory (both remotely via SSH and locally via --local).
 * Pure function with zero monorepo imports so it runs on any clean Linux/macOS host.
 */
export function buildRemoteSmokeScript(config?: Partial<RemoteSmokeScriptConfig>): string {
  const defaultConfigJson = config ? JSON.stringify(config) : "null";
  return `#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

const JSON_MARKER_BEGIN = ${JSON.stringify(JSON_MARKER_BEGIN)};
const JSON_MARKER_END = ${JSON.stringify(JSON_MARKER_END)};
const REQUIRED_MCP_TOOLS = ${JSON.stringify([...REQUIRED_MCP_TOOLS])};
const EXPECTED_MCP_APP_RESOURCES = ${JSON.stringify([...EXPECTED_MCP_APP_RESOURCES])};
const INLINE_CONFIG = ${defaultConfigJson};

function loadConfig() {
  const argPath = process.argv[2];
  if (argPath) {
    return JSON.parse(readFileSync(argPath, "utf8"));
  }
  if (INLINE_CONFIG) return INLINE_CONFIG;
  throw new Error("Missing runner config path argument.");
}

function nowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function dirSizeBytes(rootPath) {
  if (!existsSync(rootPath)) return 0;
  let total = 0;
  const stack = [rootPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
          total += st.size;
        } else if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          total += st.size;
        }
      } catch {}
    }
  }
  return total;
}

function resolveOnPath(binary, envPath) {
  const dirs = (envPath || "").split(":").filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, binary);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {}
  }
  return null;
}

function runCommand(cmd, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const started = nowMs();
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    let timedOut = false;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2_000).unref();
    }, timeoutMs);
    timer.unref();
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        code: code ?? (signal ? 128 : 1),
        signal,
        stdout,
        stderr,
        timedOut,
        ms: Math.round((nowMs() - started) * 100) / 100,
      });
    });
  });
}

function readProcessRssBytes(pid) {
  if (!pid) return null;
  if (process.platform === "linux") {
    try {
      const status = readFileSync(\`/proc/\${pid}/status\`, "utf8");
      const match = /^VmRSS:\\s+(\\d+)\\s+kB$/m.exec(status);
      if (match) return Number(match[1]) * 1024;
    } catch {}
  }
  const psBin = resolveOnPath("ps", "/bin:/usr/bin:" + (process.env.PATH || "")) || "ps";
  const ps = spawnSync(psBin, ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
  if (ps.status === 0) {
    const kb = Number.parseInt((ps.stdout || "").trim(), 10);
    if (Number.isFinite(kb) && kb > 0) return kb * 1024;
  }
  return null;
}

function getFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => rejectPort(new Error("Could not allocate free TCP port")));
        return;
      }
      const port = address.port;
      server.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function stopChild(child, graceMs = 8_000) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((r) => child.once("exit", () => r(true)));
  try { child.kill("SIGTERM"); } catch {}
  const clean = await Promise.race([exited, sleep(graceMs).then(() => false)]);
  if (!clean && child.exitCode === null) {
    try { child.kill("SIGKILL"); } catch {}
    await Promise.race([exited, sleep(2_000)]);
  }
}

function httpRequestOnce(options, payload, timeoutMs = 5_000) {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({ ...options, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolveReq({ status: res.statusCode ?? 0, ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300, text, json });
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error(\`loopback \${options.method} \${options.path} timed out after \${timeoutMs}ms\`));
    });
    req.on("error", rejectReq);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function loopbackRequest(target, method, path, body = null, timeoutMs = 5_000) {
  const payload = body === null ? null : JSON.stringify(body);
  const headers = { accept: "application/json", connection: "close" };
  if (payload !== null) {
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(payload, "utf8"));
  }
  const tcpOpts = { host: "127.0.0.1", port: target.port, method, path, headers };
  if (target.preferSocket && target.socketPath && existsSync(target.socketPath)) {
    return httpRequestOnce({ socketPath: target.socketPath, method, path, headers }, payload, timeoutMs);
  }
  try {
    return await httpRequestOnce(tcpOpts, payload, timeoutMs);
  } catch (tcpError) {
    if (target.socketPath && existsSync(target.socketPath)) {
      const res = await httpRequestOnce({ socketPath: target.socketPath, method, path, headers }, payload, timeoutMs);
      target.preferSocket = true;
      return res;
    }
    throw tcpError;
  }
}

async function readBrokerRssBytes(pid, snapshotDir) {
  const direct = readProcessRssBytes(pid);
  if (direct !== null) return direct;
  if (!pid || !snapshotDir) return null;
  const regFile = join(snapshotDir, "registered", String(pid));
  if (!existsSync(regFile)) return null;
  const prefix = \`scout-broker-\${pid}-\`;
  const before = new Set(readdirSync(snapshotDir).filter((f) => f.startsWith(prefix) && f.endsWith(".json")));
  try { process.kill(pid, "SIGUSR2"); } catch { return null; }
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    const files = readdirSync(snapshotDir).filter((f) => f.startsWith(prefix) && f.endsWith(".json") && !before.has(f));
    if (files.length > 0) {
      try {
        const parsed = JSON.parse(readFileSync(join(snapshotDir, files[0]), "utf8"));
        if (typeof parsed?.rssMb === "number" && parsed.rssMb > 0) {
          return parsed.rssMb * 1024 * 1024;
        }
      } catch {}
    }
    await sleep(50);
  }
  return null;
}

async function waitForBrokerHealth(target, child, getLogs, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(\`Broker exited prematurely (code \${child.exitCode}): \${getLogs()}\`);
    }
    try {
      const res = await loopbackRequest(target, "GET", "/health", null, 1_500);
      if (res.ok) {
        if (res.json && res.json.ok === true) return res.json;
        lastError = \`/health returned \${res.text}\`;
      } else {
        lastError = \`/health HTTP \${res.status}\`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(120);
  }
  throw new Error(\`Broker did not become healthy within \${timeoutMs}ms (\${lastError}). Logs:\\n\${getLogs()}\`);
}

function stripProxyEnv(env) {
  const out = { ...env };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    delete out[key];
  }
  out.NO_PROXY = "127.0.0.1,localhost,::1";
  out.no_proxy = "127.0.0.1,localhost,::1";
  return out;
}

function createIsolatedEnv(workDir, bunPath, offline) {
  const clean = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("OPENSCOUT_") || key.startsWith("SCOUT_")) continue;
    if (!offline && (key === "BUN_INSTALL" || key === "BUN_INSTALL_CACHE_DIR")) continue;
    clean[key] = value;
  }
  const homeDir = join(workDir, "home");
  const stateDir = join(workDir, "state");
  const controlHome = join(stateDir, "control-plane");
  const supportDir = join(stateDir, "support");
  const relayHub = join(stateDir, "relay");
  const pairingHome = join(stateDir, "pairing");
  const extensionsHome = join(stateDir, "extensions");
  const snapshotDir = join(stateDir, "memory-snapshots");
  const bunCacheDir = join(workDir, "bun-cache");
  for (const dir of [homeDir, controlHome, supportDir, relayHub, pairingHome, extensionsHome, snapshotDir, bunCacheDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const bunDir = dirname(bunPath);
  const pathParts = [bunDir, ...(clean.PATH ? clean.PATH.split(":") : [])].filter(Boolean);
  const baseEnv = {
    ...clean,
    PATH: [...new Set(pathParts)].join(":"),
    HOME: homeDir,
    ...(!offline ? { BUN_INSTALL: join(homeDir, ".bun"), BUN_INSTALL_CACHE_DIR: bunCacheDir } : {}),
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_STATE_HOME: join(homeDir, ".local", "state"),
    OPENSCOUT_HOME: join(homeDir, ".openscout"),
    OPENSCOUT_CONTROL_HOME: controlHome,
    OPENSCOUT_SUPPORT_DIRECTORY: supportDir,
    OPENSCOUT_RELAY_HUB: relayHub,
    OPENSCOUT_PAIRING_HOME: pairingHome,
    OPENSCOUT_EXTENSIONS_HOME: extensionsHome,
    OPENSCOUT_INSTANCE: "prod",
    OPENSCOUT_ADVERTISE_SCOPE: "local",
    OPENSCOUT_BROKER_HOST: "127.0.0.1",
    OPENSCOUT_MESH_DISCOVERY_INTERVAL_MS: "0",
    NO_COLOR: "1",
  };
  return {
    installEnv: baseEnv,
    env: stripProxyEnv(baseEnv),
    homeDir,
    stateDir,
    controlHome,
    supportDir,
    extensionsHome,
    snapshotDir,
  };
}

function locateExtensionRoot(extractDir) {
  if (existsSync(join(extractDir, "extension.json"))) return extractDir;
  const entries = readdirSync(extractDir, { withFileTypes: true }).filter((e) => !e.name.startsWith("."));
  if (entries.length === 1 && entries[0].isDirectory()) {
    const nested = join(extractDir, entries[0].name);
    if (existsSync(join(nested, "extension.json"))) return nested;
  }
  throw new Error(\`extension.json not found in extracted archive at \${extractDir}\`);
}

function detectExtensionRuntimeAvailable(extRoot, envPath) {
  const manifest = JSON.parse(readFileSync(join(extRoot, "extension.json"), "utf8"));
  const cmdRel = typeof manifest.command === "string" ? manifest.command : "";
  if (!cmdRel) return { available: false, reason: "manifest missing command field" };
  const cmdPath = resolve(extRoot, cmdRel);
  if (!existsSync(cmdPath)) return { available: false, reason: \`missing command file \${cmdRel}\` };
  let head = "";
  try {
    head = readFileSync(cmdPath).subarray(0, 256).toString("utf8");
  } catch {
    return { available: false, reason: "unreadable command" };
  }
  if (head.startsWith("#!")) {
    const firstLine = head.split(/\\r?\\n/, 1)[0].slice(2).trim();
    const parts = firstLine.split(/\\s+/).filter(Boolean);
    if (parts.length > 0) {
      const interp = parts[0];
      if (interp.endsWith("/env") && parts[1]) {
        const target = parts[1].startsWith("-") ? parts[2] : parts[1];
        if (target && !resolveOnPath(target, envPath)) {
          return { available: false, reason: \`runtime '\${target}' not on PATH\` };
        }
      } else if (!existsSync(interp)) {
        return { available: false, reason: \`interpreter '\${interp}' not found\` };
      }
    }
  }
  return { available: true, reason: null };
}

async function runStage(name, initialDetails, fn) {
  const started = nowMs();
  try {
    const details = await fn();
    return {
      name,
      status: "pass",
      durationMs: Math.round((nowMs() - started) * 100) / 100,
      details,
    };
  } catch (error) {
    return {
      name,
      status: "fail",
      durationMs: Math.round((nowMs() - started) * 100) / 100,
      details: initialDetails,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function main() {
  const config = loadConfig();
  const startedAt = new Date().toISOString();
  const totalStart = nowMs();
  const bunPath = process.execPath;
  const workDir = resolve(config.workDir);
  mkdirSync(workDir, { recursive: true });

  const isolated = createIsolatedEnv(workDir, bunPath, Boolean(config.offline));
  const tarBin = resolveOnPath("tar", "/usr/bin:/bin:" + (isolated.env.PATH || "")) || "tar";

  let pkgDir = "";
  let installRoot = "";
  let scoutMjs = "";
  let runtimeBin = "";
  let packageVersion = null;

  // ── Stage 1: Footprint & Install Speed ───────────────────────────────────
  const footprintDefaults = {
    installMode: config.installMode,
    installMethod: config.installMode === "npm" ? "bun-add" : "bun-install",
    packageVersion: null,
    tgzBytes: null,
    distBytes: null,
    totalInstalledBytes: null,
    installMs: null,
    mcpAppGzCount: 0,
    snapshotJunkCount: 0,
  };

  function copyDeclaredRuntimeDeps(pkgJson, vendorDirs, destNodeModules) {
    const started = nowMs();
    mkdirSync(destNodeModules, { recursive: true });
    const searchDirs = (Array.isArray(vendorDirs) ? vendorDirs : [vendorDirs]).filter((d) => d && existsSync(d));
    const visited = new Set();
    const queue = [];
    for (const name of Object.keys(pkgJson.dependencies || {})) {
      queue.push({ name, required: true, extraDirs: [] });
    }
    while (queue.length > 0) {
      const { name, required, extraDirs } = queue.shift();
      if (visited.has(name)) continue;
      if (name.startsWith("@openscout/")) {
        throw new Error(\`Refusing unpublished workspace dependency in offline install: \${name}\`);
      }
      visited.add(name);
      const candidates = [...extraDirs, ...searchDirs];
      let src = null;
      for (const dir of candidates) {
        const candidate = join(dir, ...name.split("/"));
        if (existsSync(candidate)) {
          src = candidate;
          break;
        }
      }
      if (!src) {
        if (required) throw new Error(\`Offline runtime dependency missing in vendor node_modules: \${name}\`);
        continue;
      }
      const realSrc = realpathSync(src);
      const dst = join(destNodeModules, ...name.split("/"));
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(realSrc, dst, { recursive: true });
      const siblingNodeModules = name.startsWith("@") ? dirname(dirname(realSrc)) : dirname(realSrc);
      const nestedNodeModules = join(realSrc, "node_modules");
      const nextExtra = [nestedNodeModules, siblingNodeModules].filter((d) => existsSync(d));
      const depPkgPath = join(realSrc, "package.json");
      if (existsSync(depPkgPath)) {
        const depPkg = JSON.parse(readFileSync(depPkgPath, "utf8"));
        for (const child of Object.keys(depPkg.dependencies || {})) {
          queue.push({ name: child, required: true, extraDirs: nextExtra });
        }
        for (const child of Object.keys(depPkg.optionalDependencies || {})) {
          queue.push({ name: child, required: false, extraDirs: nextExtra });
        }
      }
    }
    return Math.round((nowMs() - started) * 100) / 100;
  }

  const footprintStage = await runStage("footprint", footprintDefaults, async () => {
    const metrics = { ...footprintDefaults };
    if (config.installMode === "tarball") {
      if (!config.tarballPath || !existsSync(config.tarballPath)) {
        throw new Error(\`Tarball not found: \${config.tarballPath}\`);
      }
      metrics.tgzBytes = statSync(config.tarballPath).size;
      installRoot = join(workDir, "pkg");
      pkgDir = installRoot;
      mkdirSync(pkgDir, { recursive: true });
      const unpack = await runCommand(tarBin, ["-xzf", config.tarballPath, "-C", pkgDir, "--strip-components=1"], {
        env: isolated.env,
      });
      if (unpack.code !== 0) {
        throw new Error(\`tar extract failed (exit \${unpack.code}): \${unpack.stderr || unpack.stdout}\`);
      }
      // Strip devDependencies from the unpacked sandbox copy so bun install resolves
      // only runtime dependencies (matching an npm registry install of @openscout/scout).
      const pkgJsonPath = join(pkgDir, "package.json");
      const unpackedPkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      if (unpackedPkg.devDependencies) {
        delete unpackedPkg.devDependencies;
        writeFileSync(pkgJsonPath, JSON.stringify(unpackedPkg, null, 2) + "\\n", "utf8");
      }
      const installArgs = ["install", "--production", "--no-save"];
      if (config.offline) {
        installArgs.push("--offline", "--omit=optional");
      }
      const installRes = await runCommand(bunPath, installArgs, {
        cwd: pkgDir,
        env: isolated.installEnv,
        timeoutMs: 180_000,
      });
      if (installRes.code === 0) {
        metrics.installMethod = "bun-install";
        metrics.installMs = installRes.ms;
      } else if (config.offline && Array.isArray(config.offlineVendorNodeModules) && config.offlineVendorNodeModules.length > 0) {
        metrics.installMs = copyDeclaredRuntimeDeps(
          unpackedPkg,
          config.offlineVendorNodeModules,
          join(pkgDir, "node_modules"),
        );
        metrics.installMethod = "offline-vendor";
      } else {
        throw new Error(\`bun \${installArgs.join(" ")} failed (exit \${installRes.code}): \${installRes.stderr || installRes.stdout}\`);
      }
    } else {
      installRoot = join(workDir, "install");
      mkdirSync(installRoot, { recursive: true });
      writeFileSync(
        join(installRoot, "package.json"),
        JSON.stringify({ name: "scout-vm-smoke-sandbox", private: true }, null, 2) + "\\n",
        "utf8",
      );
      const spec = \`@openscout/scout@\${config.npmVersion}\`;
      const addArgs = ["add", spec];
      if (config.offline) addArgs.push("--offline");
      const addRes = await runCommand(bunPath, addArgs, {
        cwd: installRoot,
        env: isolated.installEnv,
        timeoutMs: 180_000,
      });
      if (addRes.code !== 0) {
        throw new Error(\`bun \${addArgs.join(" ")} failed (exit \${addRes.code}): \${addRes.stderr || addRes.stdout}\`);
      }
      metrics.installMs = addRes.ms;
      pkgDir = join(installRoot, "node_modules", "@openscout", "scout");
      if (!existsSync(pkgDir)) {
        throw new Error(\`Installed package directory missing: \${pkgDir}\`);
      }
    }

    const pkgManifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    packageVersion = typeof pkgManifest.version === "string" ? pkgManifest.version : null;
    metrics.packageVersion = packageVersion;

    const distDir = join(pkgDir, "dist");
    if (!existsSync(distDir)) {
      throw new Error(\`Missing unpacked dist/ directory at \${distDir}\`);
    }
    metrics.distBytes = dirSizeBytes(distDir);
    metrics.totalInstalledBytes = dirSizeBytes(installRoot);

    const mcpAppsDir = join(distDir, "mcp-apps");
    if (existsSync(mcpAppsDir)) {
      const brBundlePath = join(mcpAppsDir, "bundle.json.br");
      if (existsSync(brBundlePath)) {
        const parsedBundle = JSON.parse(brotliDecompressSync(readFileSync(brBundlePath)).toString("utf8"));
        if (parsedBundle && typeof parsedBundle === "object" && !Array.isArray(parsedBundle)) {
          metrics.mcpAppGzCount = Object.keys(parsedBundle).filter(
            (k) => k.endsWith(".html") && typeof parsedBundle[k] === "string",
          ).length;
        }
      } else {
        metrics.mcpAppGzCount = readdirSync(mcpAppsDir).filter((f) => f.endsWith(".html.gz")).length;
      }
    }
    if (metrics.mcpAppGzCount < EXPECTED_MCP_APP_RESOURCES.length) {
      throw new Error(\`Expected at least \${EXPECTED_MCP_APP_RESOURCES.length} compressed MCP apps in dist/mcp-apps (bundle.json.br or *.html.gz), found \${metrics.mcpAppGzCount}\`);
    }

    const drizzleMetaDir = join(distDir, "drizzle", "meta");
    if (existsSync(drizzleMetaDir)) {
      metrics.snapshotJunkCount = readdirSync(drizzleMetaDir).filter((f) => /^\\d+_snapshot\\.json$/.test(f)).length;
    }
    if (metrics.snapshotJunkCount > 0) {
      throw new Error(\`Found \${metrics.snapshotJunkCount} dev-only drizzle snapshot JSON file(s) in dist/drizzle/meta\`);
    }

    scoutMjs = join(pkgDir, "bin", "scout.mjs");
    runtimeBin = join(pkgDir, "bin", "openscout-runtime.mjs");
    if (!existsSync(scoutMjs)) throw new Error(\`Missing CLI entrypoint: \${scoutMjs}\`);
    if (!existsSync(runtimeBin)) throw new Error(\`Missing runtime entrypoint: \${runtimeBin}\`);
    try { chmodSync(join(pkgDir, "bin", "scout"), 0o755); } catch {}
    try { chmodSync(scoutMjs, 0o755); } catch {}
    try { chmodSync(runtimeBin, 0o755); } catch {}

    return metrics;
  });

  const canContinue = footprintStage.status === "pass";

  // ── Stage 2: CLI Cold-Start & Onboarding ─────────────────────────────────
  const cliDefaults = {
    version: null,
    help: null,
    whoami: null,
    initOk: false,
    doctorOk: false,
    doctorAssessment: null,
    doctorBunSupported: null,
    nodeFallback: { available: false, ok: false, version: null, ms: null, skipped: true },
  };

  const cliStage = canContinue
    ? await runStage("cli", cliDefaults, async () => {
      const metrics = { ...cliDefaults, nodeFallback: { ...cliDefaults.nodeFallback } };
      const coldRuns = Math.max(1, Number(config.coldRuns) || 5);
      const cliWorkDir = join(workDir, "cli-cwd");
      mkdirSync(cliWorkDir, { recursive: true });
      const unusedPort = await getFreePort();
      const cliEnv = {
        ...isolated.env,
        OPENSCOUT_BROKER_PORT: String(unusedPort),
        OPENSCOUT_BROKER_URL: \`http://127.0.0.1:\${unusedPort}\`,
      };

      async function benchCommand(label, args, validator) {
        const samplesMs = [];
        for (let i = 0; i < coldRuns; i += 1) {
          const res = await runCommand(bunPath, [scoutMjs, ...args], { cwd: cliWorkDir, env: cliEnv, timeoutMs: 30_000 });
          if (res.code !== 0) {
            throw new Error(\`scout \${args.join(" ")} failed on run \${i + 1} (exit \${res.code}): \${res.stderr || res.stdout}\`);
          }
          validator(res.stdout, res.stderr);
          samplesMs.push(res.ms);
        }
        return {
          command: label,
          runs: coldRuns,
          samplesMs,
          medianMs: Math.round(median(samplesMs) * 100) / 100,
          minMs: Math.round(Math.min(...samplesMs) * 100) / 100,
          maxMs: Math.round(Math.max(...samplesMs) * 100) / 100,
        };
      }

      metrics.version = await benchCommand("scout --version", ["--version"], (out) => {
        const trimmed = out.trim();
        if (!trimmed) throw new Error("scout --version produced empty output");
        if (packageVersion && !trimmed.includes(packageVersion)) {
          throw new Error(\`scout --version output "\${trimmed}" did not contain expected version \${packageVersion}\`);
        }
      });

      metrics.help = await benchCommand("scout help", ["help"], (out) => {
        if (!/scout/i.test(out) || out.trim().length < 40) {
          throw new Error("scout help output was unexpectedly short or missing 'scout'");
        }
      });

      metrics.whoami = await benchCommand("scout whoami --json", ["whoami", "--json"], (out) => {
        const parsed = JSON.parse(out);
        if (!parsed || typeof parsed.defaultSenderId !== "string" || !parsed.defaultSenderId) {
          throw new Error(\`scout whoami --json missing defaultSenderId: \${out.slice(0, 200)}\`);
        }
      });

      const initRes = await runCommand(bunPath, [scoutMjs, "init", "--force"], {
        cwd: cliWorkDir,
        env: cliEnv,
        timeoutMs: 30_000,
      });
      if (initRes.code !== 0) {
        throw new Error(\`scout init failed (exit \${initRes.code}): \${initRes.stderr || initRes.stdout}\`);
      }
      metrics.initOk = true;

      const doctorRes = await runCommand(bunPath, [scoutMjs, "doctor", "--json"], {
        cwd: cliWorkDir,
        env: cliEnv,
        timeoutMs: 30_000,
      });
      // Doctor exits non-zero when the broker service is not yet started; verify structured NDJSON completion and Bun support.
      const doctorLines = doctorRes.stdout
        .split(/\\r?\\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const doctorRecords = doctorLines.map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
      const complete = doctorRecords.find((rec) => rec.phase === "complete" && rec.schema === "scout.doctor.core/v1");
      if (!complete) {
        throw new Error(\`scout doctor --json did not emit a scout.doctor.core/v1 completion record (exit \${doctorRes.code}): \${doctorRes.stderr || doctorRes.stdout.slice(0, 300)}\`);
      }
      if (!complete.bun || complete.bun.supported !== true) {
        throw new Error(\`scout doctor --json reported unsupported Bun runtime: \${JSON.stringify(complete.bun)}\`);
      }
      metrics.doctorOk = true;
      metrics.doctorAssessment = typeof complete.assessment === "string" ? complete.assessment : null;
      metrics.doctorBunSupported = complete.bun.supported === true;

      const nodeBin = resolveOnPath("node", isolated.env.PATH);
      if (nodeBin) {
        const nodeRes = await runCommand(nodeBin, [scoutMjs, "--version"], {
          cwd: cliWorkDir,
          env: cliEnv,
          timeoutMs: 20_000,
        });
        const nodeVer = nodeRes.stdout.trim();
        const nodeOk = nodeRes.code === 0 && Boolean(nodeVer) && (!packageVersion || nodeVer.includes(packageVersion));
        metrics.nodeFallback = {
          available: true,
          ok: nodeOk,
          version: nodeVer || null,
          ms: nodeRes.ms,
          skipped: false,
        };
        if (!nodeOk) {
          throw new Error(\`Node fallback 'node bin/scout.mjs --version' failed (exit \${nodeRes.code}): \${nodeRes.stderr || nodeRes.stdout}\`);
        }
      }

      return metrics;
    })
    : { name: "cli", status: "skip", durationMs: 0, details: cliDefaults };

  // ── Stage 3: Spine Broker Lifecycle & Restart Persistence ────────────────
  const brokerDefaults = {
    port1: null,
    port2: null,
    boot1Ms: null,
    boot2Ms: null,
    nodeId1: null,
    nodeId2: null,
    storeId1: null,
    storeId2: null,
    seq1: null,
    seqAfterWrite: null,
    seq2: null,
    whoCount: null,
    rss1Bytes: null,
    rss2Bytes: null,
    maxRssBytes: null,
  };

  const brokerStage = canContinue
    ? await runStage("broker", brokerDefaults, async () => {
      const metrics = { ...brokerDefaults };
      let broker1 = null;
      let broker2 = null;

      async function bootBroker(port) {
        const baseUrl = \`http://127.0.0.1:\${port}\`;
        const socketPath = join(isolated.controlHome, "broker.sock");
        const target = { port, socketPath, preferSocket: false };
        const brokerEnv = {
          ...isolated.env,
          OPENSCOUT_BROKER_PORT: String(port),
          OPENSCOUT_BROKER_URL: baseUrl,
          OPENSCOUT_BROKER_SOCKET_PATH: socketPath,
          OPENSCOUT_PROBES_SOCKET: join(isolated.controlHome, "missing-probes.sock"),
          OPENSCOUT_MEMORY_SNAPSHOT_DIR: isolated.snapshotDir,
          OPENSCOUT_PARENT_PID: String(process.pid),
        };
        const bootStart = nowMs();
        const child = spawn(bunPath, [runtimeBin, "broker"], {
          cwd: workDir,
          env: brokerEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let logs = "";
        const append = (chunk) => { logs = (logs + chunk.toString("utf8")).slice(-16_384); };
        child.stdout.on("data", append);
        child.stderr.on("data", append);
        await waitForBrokerHealth(target, child, () => logs, 20_000);
        const bootMs = Math.round((nowMs() - bootStart) * 100) / 100;
        return { child, port, target, baseUrl, brokerEnv, bootMs, getLogs: () => logs };
      }

      try {
        const port1 = await getFreePort();
        metrics.port1 = port1;
        const b1 = await bootBroker(port1);
        broker1 = b1.child;
        metrics.boot1Ms = b1.bootMs;

        const node1Res = await loopbackRequest(b1.target, "GET", "/v1/node");
        if (!node1Res.ok) throw new Error(\`Broker #1 GET /v1/node failed: HTTP \${node1Res.status}\`);
        const node1 = node1Res.json;
        metrics.nodeId1 = typeof node1?.id === "string" ? node1.id : null;
        if (!metrics.nodeId1) throw new Error(\`Broker #1 /v1/node missing id: \${node1Res.text}\`);

        const head1Res = await loopbackRequest(b1.target, "GET", "/v1/head");
        if (!head1Res.ok) throw new Error(\`Broker #1 GET /v1/head failed: HTTP \${head1Res.status}\`);
        const head1 = head1Res.json;
        metrics.storeId1 = typeof head1?.storeId === "string" ? head1.storeId : null;
        metrics.seq1 = typeof head1?.seq === "number" ? head1.seq : null;
        if (metrics.seq1 === null) throw new Error(\`Broker #1 /v1/head missing numeric seq: \${head1Res.text}\`);

        metrics.rss1Bytes = await readBrokerRssBytes(broker1.pid, isolated.snapshotDir);

        const actorRes = await loopbackRequest(b1.target, "POST", "/v1/actors", {
          id: "smoke-actor",
          kind: "agent",
          displayName: "Smoke Actor",
          handle: "smoke-actor",
          labels: ["smoke"],
          metadata: { source: "vm-smoke-release" },
        });
        if (!actorRes.ok) {
          throw new Error(\`Broker #1 POST /v1/actors failed (HTTP \${actorRes.status}): \${actorRes.text}\`);
        }

        const whoRes = await runCommand(bunPath, [scoutMjs, "who", "--json"], {
          cwd: workDir,
          env: b1.brokerEnv,
          timeoutMs: 20_000,
        });
        if (whoRes.code !== 0) {
          throw new Error(\`scout who --json against Broker #1 failed (exit \${whoRes.code}): \${whoRes.stderr || whoRes.stdout}\`);
        }
        const whoParsed = JSON.parse(whoRes.stdout);
        if (!Array.isArray(whoParsed)) {
          throw new Error(\`scout who --json did not return an array: \${whoRes.stdout.slice(0, 200)}\`);
        }
        metrics.whoCount = whoParsed.length;

        const headAfterRes = await loopbackRequest(b1.target, "GET", "/v1/head");
        if (!headAfterRes.ok) throw new Error(\`Broker #1 post-write GET /v1/head failed: HTTP \${headAfterRes.status}\`);
        const headAfter = headAfterRes.json;
        metrics.seqAfterWrite = typeof headAfter?.seq === "number" ? headAfter.seq : null;
        if (metrics.seqAfterWrite === null || metrics.seqAfterWrite <= metrics.seq1) {
          throw new Error(\`Broker #1 seq did not advance after POST /v1/actors (\${metrics.seq1} -> \${metrics.seqAfterWrite})\`);
        }

        await stopChild(broker1);
        broker1 = null;
        await sleep(150);

        const port2 = await getFreePort();
        metrics.port2 = port2;
        const b2 = await bootBroker(port2);
        broker2 = b2.child;
        metrics.boot2Ms = b2.bootMs;

        const node2Res = await loopbackRequest(b2.target, "GET", "/v1/node");
        if (!node2Res.ok) throw new Error(\`Broker #2 GET /v1/node failed: HTTP \${node2Res.status}\`);
        const node2 = node2Res.json;
        metrics.nodeId2 = typeof node2?.id === "string" ? node2.id : null;
        if (metrics.nodeId2 !== metrics.nodeId1) {
          throw new Error(\`Broker nodeId changed across restart: \${metrics.nodeId1} !== \${metrics.nodeId2}\`);
        }

        const head2Res = await loopbackRequest(b2.target, "GET", "/v1/head");
        if (!head2Res.ok) throw new Error(\`Broker #2 GET /v1/head failed: HTTP \${head2Res.status}\`);
        const head2 = head2Res.json;
        metrics.storeId2 = typeof head2?.storeId === "string" ? head2.storeId : null;
        metrics.seq2 = typeof head2?.seq === "number" ? head2.seq : null;
        if (metrics.storeId1 && metrics.storeId2 && metrics.storeId1 !== metrics.storeId2) {
          throw new Error(\`Broker storeId changed across restart: \${metrics.storeId1} !== \${metrics.storeId2}\`);
        }
        if (metrics.seq2 === null || metrics.seq2 < metrics.seqAfterWrite) {
          throw new Error(\`Broker seq regressed across restart: \${metrics.seqAfterWrite} -> \${metrics.seq2}\`);
        }

        await sleep(200);
        metrics.rss2Bytes = await readBrokerRssBytes(broker2.pid, isolated.snapshotDir);
        const rssSamples = [metrics.rss1Bytes, metrics.rss2Bytes].filter((v) => typeof v === "number");
        metrics.maxRssBytes = rssSamples.length > 0 ? Math.max(...rssSamples) : null;

        await stopChild(broker2);
        broker2 = null;
        return metrics;
      } finally {
        await stopChild(broker1);
        await stopChild(broker2);
      }
    })
    : { name: "broker", status: "skip", durationMs: 0, details: brokerDefaults };

  // ── Stage 4: MCP Stdio Server & Gzipped MCP Apps ─────────────────────────
  const mcpDefaults = {
    serverName: null,
    toolCount: 0,
    requiredToolsPresent: false,
    missingTools: [],
    whoamiOk: false,
    resourceCount: 0,
    uiResourceCount: 0,
    missingUiResources: [],
    radarBytes: null,
    radarSha256: null,
    radarGzMatches: false,
    rssBytes: null,
    exitCode: null,
  };

  const mcpStage = canContinue
    ? await runStage("mcp", mcpDefaults, async () => {
      const metrics = { ...mcpDefaults };
      const unusedPort = await getFreePort();
      const mcpEnv = {
        ...isolated.env,
        OPENSCOUT_AGENT: "vm-smoke",
        OPENSCOUT_BROKER_PORT: String(unusedPort),
        OPENSCOUT_BROKER_URL: \`http://127.0.0.1:\${unusedPort}\`,
      };
      const child = spawn(bunPath, [scoutMjs, "mcp", "--context-root", workDir], {
        cwd: workDir,
        env: mcpEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const messages = [];
      let stdoutBuf = "";
      let stderrText = "";
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        let idx;
        while ((idx = stdoutBuf.indexOf("\\n")) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            messages.push(JSON.parse(line));
          } catch {}
        }
      });
      child.stderr.on("data", (chunk) => {
        stderrText = (stderrText + chunk.toString("utf8")).slice(-16_384);
      });

      const send = (payload) => {
        child.stdin.write(JSON.stringify(payload) + "\\n");
      };

      const waitResponse = async (id, timeoutMs = 15_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const hit = messages.find((m) => m && m.id === id);
          if (hit) return hit;
          if (child.exitCode !== null) {
            throw new Error(\`MCP server exited (code \${child.exitCode}) waiting for id=\${id}: \${stderrText}\`);
          }
          await sleep(15);
        }
        throw new Error(\`Timed out waiting for MCP JSON-RPC response id=\${id}. stderr: \${stderrText}\`);
      };

      try {
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "scout-vm-smoke", version: "1.0.0" },
          },
        });
        const initResp = await waitResponse(1);
        if (initResp.error) throw new Error(\`MCP initialize error: \${JSON.stringify(initResp.error)}\`);
        metrics.serverName = initResp.result?.serverInfo?.name ?? null;
        if (!metrics.serverName) throw new Error("MCP initialize missing serverInfo.name");

        send({ jsonrpc: "2.0", method: "notifications/initialized" });

        send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        const toolsResp = await waitResponse(2);
        if (toolsResp.error) throw new Error(\`MCP tools/list error: \${JSON.stringify(toolsResp.error)}\`);
        const tools = Array.isArray(toolsResp.result?.tools) ? toolsResp.result.tools : [];
        const toolNames = new Set(tools.map((t) => t.name));
        metrics.toolCount = tools.length;
        metrics.missingTools = REQUIRED_MCP_TOOLS.filter((name) => !toolNames.has(name));
        metrics.requiredToolsPresent = metrics.missingTools.length === 0;
        if (!metrics.requiredToolsPresent) {
          throw new Error(\`MCP tools/list missing required tools: \${metrics.missingTools.join(", ")}\`);
        }

        send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "whoami", arguments: {} } });
        const whoamiResp = await waitResponse(3);
        if (whoamiResp.error || whoamiResp.result?.isError) {
          throw new Error(\`MCP tools/call whoami failed: \${JSON.stringify(whoamiResp.error || whoamiResp.result)}\`);
        }
        const whoamiContent = whoamiResp.result?.content;
        if (!Array.isArray(whoamiContent) || whoamiContent.length === 0) {
          throw new Error("MCP tools/call whoami returned empty content");
        }
        metrics.whoamiOk = true;

        send({ jsonrpc: "2.0", id: 4, method: "resources/list" });
        const resourcesResp = await waitResponse(4);
        if (resourcesResp.error) throw new Error(\`MCP resources/list error: \${JSON.stringify(resourcesResp.error)}\`);
        const resources = Array.isArray(resourcesResp.result?.resources) ? resourcesResp.result.resources : [];
        metrics.resourceCount = resources.length;
        const resourceUris = new Set(resources.map((r) => r.uri));
        metrics.uiResourceCount = [...resourceUris].filter((uri) => typeof uri === "string" && uri.startsWith("ui://scout/")).length;
        metrics.missingUiResources = EXPECTED_MCP_APP_RESOURCES.filter((uri) => !resourceUris.has(uri));
        if (metrics.missingUiResources.length > 0) {
          throw new Error(\`MCP resources/list missing UI resources: \${metrics.missingUiResources.join(", ")}\`);
        }

        send({ jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "ui://scout/radar.html" } });
        const radarResp = await waitResponse(5);
        if (radarResp.error) throw new Error(\`MCP resources/read radar.html error: \${JSON.stringify(radarResp.error)}\`);
        const radarHtml = radarResp.result?.contents?.[0]?.text;
        if (typeof radarHtml !== "string" || !/^<!doctype html>/i.test(radarHtml.trimStart())) {
          throw new Error("MCP resources/read ui://scout/radar.html did not return a <!doctype html> document");
        }
        const radarBytes = Buffer.byteLength(radarHtml, "utf8");
        metrics.radarBytes = radarBytes;
        // Pruned MCP app bundles are ~28-45 KiB; enforce a non-trivial floor
        // and verify exact SHA-256 parity against dist/mcp-apps/bundle.json.br below.
        if (radarBytes < 10 * 1024) {
          throw new Error(\`Expected ui://scout/radar.html >= 10 KiB, got \${radarBytes} bytes\`);
        }
        const radarSha = createHash("sha256").update(radarHtml, "utf8").digest("hex");
        metrics.radarSha256 = radarSha;

        const brBundlePath = join(pkgDir, "dist", "mcp-apps", "bundle.json.br");
        const gzPath = join(pkgDir, "dist", "mcp-apps", "radar.html.gz");
        let expectedRadarHtml = null;
        if (existsSync(brBundlePath)) {
          const parsedBundle = JSON.parse(brotliDecompressSync(readFileSync(brBundlePath)).toString("utf8"));
          if (typeof parsedBundle?.["radar.html"] !== "string") {
            throw new Error(\`Expected radar.html entry missing from \${brBundlePath}\`);
          }
          expectedRadarHtml = parsedBundle["radar.html"];
        } else if (existsSync(gzPath)) {
          expectedRadarHtml = gunzipSync(readFileSync(gzPath)).toString("utf8");
        } else {
          throw new Error(\`Expected compressed MCP app asset missing at \${brBundlePath} or \${gzPath}\`);
        }
        const assetSha = createHash("sha256").update(expectedRadarHtml, "utf8").digest("hex");
        metrics.radarGzMatches = assetSha === radarSha;
        if (!metrics.radarGzMatches) {
          throw new Error(\`radar.html SHA-256 mismatch against compressed dist/mcp-apps asset (\${radarSha} !== \${assetSha})\`);
        }

        metrics.rssBytes = readProcessRssBytes(child.pid);

        const exitPromise = new Promise((r) => child.once("exit", (code) => r(code)));
        child.stdin.end();
        const exitCode = await Promise.race([exitPromise, sleep(8_000).then(() => null)]);
        if (exitCode === null) {
          throw new Error("MCP server did not exit cleanly after stdin EOF");
        }
        metrics.exitCode = exitCode;
        if (exitCode !== 0) {
          throw new Error(\`MCP server exited with non-zero code \${exitCode}: \${stderrText}\`);
        }
        return metrics;
      } finally {
        await stopChild(child, 3_000);
      }
    })
    : { name: "mcp", status: "skip", durationMs: 0, details: mcpDefaults };

  // ── Stage 5: Optional Extension Lifecycle ────────────────────────────────
  const extensionSpecs = Array.isArray(config.extensions) ? config.extensions : [];
  const extensionsStage = !canContinue || extensionSpecs.length === 0
    ? { name: "extensions", status: "skip", durationMs: 0, details: { results: [] } }
    : await runStage("extensions", { results: [] }, async () => {
      const results = [];
      for (const spec of extensionSpecs) {
        const record = {
          name: spec.name,
          installed: false,
          listed: false,
          helpCheck: { ran: false, ok: true, exitCode: null, skippedReason: null },
          removed: false,
          verifiedRemoved: false,
        };
        const extractDir = join(workDir, \`ext-src-\${spec.name}\`);
        mkdirSync(extractDir, { recursive: true });
        if (!existsSync(spec.archivePath)) {
          throw new Error(\`Extension archive not found for \${spec.name}: \${spec.archivePath}\`);
        }
        const unpack = await runCommand(tarBin, ["-xzf", spec.archivePath, "-C", extractDir], { env: isolated.env });
        if (unpack.code !== 0) {
          throw new Error(\`Failed to unpack extension \${spec.name}: \${unpack.stderr || unpack.stdout}\`);
        }
        const extRoot = locateExtensionRoot(extractDir);

        const installRes = await runCommand(bunPath, [scoutMjs, "extensions", "install", spec.name, extRoot], {
          cwd: workDir,
          env: isolated.env,
          timeoutMs: 30_000,
        });
        if (installRes.code !== 0) {
          throw new Error(\`scout extensions install \${spec.name} failed (exit \${installRes.code}): \${installRes.stderr || installRes.stdout}\`);
        }
        record.installed = true;

        const listRes = await runCommand(bunPath, [scoutMjs, "--json", "extensions"], {
          cwd: workDir,
          env: isolated.env,
          timeoutMs: 20_000,
        });
        if (listRes.code !== 0) {
          throw new Error(\`scout --json extensions failed (exit \${listRes.code}): \${listRes.stderr || listRes.stdout}\`);
        }
        const listedPayload = JSON.parse(listRes.stdout);
        const listedEntries = Array.isArray(listedPayload?.extensions) ? listedPayload.extensions : [];
        const entry = listedEntries.find((item) => item && item.name === spec.name);
        if (!entry || entry.refused || entry.disabled) {
          throw new Error(\`Extension \${spec.name} was not listed as installed: \${listRes.stdout.slice(0, 300)}\`);
        }
        record.listed = true;

        const runtimeProbe = detectExtensionRuntimeAvailable(extRoot, isolated.env.PATH);
        if (runtimeProbe.available) {
          const helpRes = await runCommand(bunPath, [scoutMjs, spec.name, "--help"], {
            cwd: workDir,
            env: isolated.env,
            timeoutMs: 20_000,
          });
          record.helpCheck = {
            ran: true,
            ok: helpRes.code === 0,
            exitCode: helpRes.code,
            skippedReason: null,
          };
          if (helpRes.code !== 0) {
            throw new Error(\`scout \${spec.name} --help failed (exit \${helpRes.code}): \${helpRes.stderr || helpRes.stdout}\`);
          }
        } else {
          record.helpCheck = {
            ran: false,
            ok: true,
            exitCode: null,
            skippedReason: runtimeProbe.reason,
          };
        }

        const removeRes = await runCommand(bunPath, [scoutMjs, "extensions", "remove", spec.name], {
          cwd: workDir,
          env: isolated.env,
          timeoutMs: 20_000,
        });
        if (removeRes.code !== 0) {
          throw new Error(\`scout extensions remove \${spec.name} failed (exit \${removeRes.code}): \${removeRes.stderr || removeRes.stdout}\`);
        }
        record.removed = true;

        const listAfterRes = await runCommand(bunPath, [scoutMjs, "--json", "extensions"], {
          cwd: workDir,
          env: isolated.env,
          timeoutMs: 20_000,
        });
        if (listAfterRes.code !== 0) {
          throw new Error(\`scout --json extensions after remove failed (exit \${listAfterRes.code})\`);
        }
        const afterPayload = JSON.parse(listAfterRes.stdout);
        const afterEntries = Array.isArray(afterPayload?.extensions) ? afterPayload.extensions : [];
        const stillActive = afterEntries.some((item) => item && item.name === spec.name && !item.disabled && !item.refused);
        if (stillActive) {
          throw new Error(\`Extension \${spec.name} still appeared active after removal\`);
        }
        record.verifiedRemoved = true;
        results.push(record);
      }
      return { results };
    });

  const stages = {
    footprint: footprintStage,
    cli: cliStage,
    broker: brokerStage,
    mcp: mcpStage,
    extensions: extensionsStage,
  };
  const stagesPassed = Object.values(stages).every((s) => s.status !== "fail");

  const result = {
    schemaVersion: 1,
    runId: config.runId,
    workDir,
    platform: process.platform,
    arch: process.arch,
    bunVersion: typeof Bun !== "undefined" ? Bun.version : process.version,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round((nowMs() - totalStart) * 100) / 100,
    stages,
    stagesPassed,
  };

  process.stdout.write(\`\${JSON_MARKER_BEGIN}\\n\${JSON.stringify(result)}\\n\${JSON_MARKER_END}\\n\`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack || err.message) : String(err));
  process.exit(1);
});
`;
}

function resolveExecutable(name: string): string {
  if (name === "bun" && typeof (globalThis as Record<string, unknown>).Bun !== "undefined") {
    return process.execPath;
  }
  const candidates: string[] = [];
  if (name === "bun") {
    candidates.push(join(homedir(), ".bun", "bin", "bun"));
  }
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir) candidates.push(join(dir, name));
  }
  for (const fallback of ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"]) {
    candidates.push(join(fallback, name));
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // keep scanning
    }
  }
  return name;
}

function execCommand(
  binary: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    inheritStderr?: boolean;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const resolved = isAbsolute(binary) ? binary : resolveExecutable(binary);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(resolved, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      if (options.inheritStderr) process.stderr.write(text);
    });
    const timer = options.timeoutMs
      ? setTimeout(() => {
        try { child.kill("SIGTERM"); } catch {}
        setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2_000).unref();
      }, options.timeoutMs)
      : null;
    timer?.unref();
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code: code ?? 1, stdout, stderr });
    });
  });
}

function findRepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..");
}

function collectWorkspaceVersions(repoRoot: string): Map<string, string> {
  const versions = new Map<string, string>();
  const packagesDir = join(repoRoot, "packages");
  if (!existsSync(packagesDir)) return versions;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = join(packagesDir, entry.name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string; version?: string };
    if (parsed.name && parsed.version) {
      versions.set(parsed.name, parsed.version);
    }
  }
  return versions;
}

function normalizePublishManifest(pkg: Record<string, unknown>, versions: Map<string, string>): Record<string, unknown> {
  const copy: Record<string, unknown> = structuredClone(pkg);
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = copy[section] as Record<string, string> | undefined;
    if (!deps || typeof deps !== "object") continue;
    for (const [depName, range] of Object.entries(deps)) {
      if (typeof range !== "string" || !range.startsWith("workspace:")) continue;
      if (section === "devDependencies") {
        delete deps[depName];
        continue;
      }
      const ver = versions.get(depName);
      if (!ver) continue;
      const spec = range.slice("workspace:".length);
      deps[depName] = !spec || spec === "*" ? ver : spec === "^" || spec === "~" ? `${spec}${ver}` : spec;
    }
    if (Object.keys(deps).length === 0) {
      delete copy[section];
    }
  }
  return copy;
}

export async function packLocalCliTarball(
  repoRoot: string,
  destDir: string,
  options: { build?: boolean } = {},
): Promise<{ tarballPath: string; version: string }> {
  const cliDir = join(repoRoot, "packages", "cli");
  const manifestPath = join(cliDir, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Could not find packages/cli/package.json under ${repoRoot}`);
  }
  const distMain = join(cliDir, "dist", "main.mjs");
  const shouldBuild = options.build === true || !existsSync(distMain);

  if (shouldBuild) {
    const buildEnv: NodeJS.ProcessEnv = {
      ...process.env,
      OPENSCOUT_SKIP_SCOUTD: process.env.OPENSCOUT_REQUIRE_SCOUTD === "1"
        ? (process.env.OPENSCOUT_SKIP_SCOUTD ?? "0")
        : (process.env.OPENSCOUT_SKIP_SCOUTD ?? "1"),
    };
    const steps: Array<[string, string[]]> = [
      ["protocol build", ["run", "--cwd", join(repoRoot, "packages", "protocol"), "build"]],
      ["runtime build", ["run", "--cwd", join(repoRoot, "packages", "runtime"), "build"]],
      ["cli build", [join(cliDir, "scripts", "build.mjs")]],
    ];
    for (const [label, args] of steps) {
      const res = await execCommand("bun", args, { cwd: repoRoot, env: buildEnv, timeoutMs: 180_000 });
      if (res.code !== 0) {
        throw new Error(`${label} failed (exit ${res.code}):\n${res.stderr || res.stdout}`);
      }
    }
  }

  const rawManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  const version = typeof rawManifest.version === "string" ? rawManifest.version : "0.0.0";
  const filesList = Array.isArray(rawManifest.files)
    ? (rawManifest.files.filter((item): item is string => typeof item === "string"))
    : ["bin", "skills", "dist", "README.md", "NOTICE"];

  const stagingRoot = mkdtempSync(join(destDir, "pack-stage-"));
  const packageStage = join(stagingRoot, "package");
  mkdirSync(packageStage, { recursive: true });

  try {
    const publishManifest = normalizePublishManifest(rawManifest, collectWorkspaceVersions(repoRoot));
    writeFileSync(join(packageStage, "package.json"), `${JSON.stringify(publishManifest, null, 2)}\n`, "utf8");

    const includes = filesList.filter((entry) => !entry.startsWith("!"));
    const excludes = filesList.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1));

    for (const rel of includes) {
      const src = join(cliDir, rel);
      if (!existsSync(src)) continue;
      cpSync(src, join(packageStage, rel), { recursive: true });
    }
    for (const rel of excludes) {
      rmSync(join(packageStage, rel), { recursive: true, force: true });
    }
    // Always exclude local native scoutd binary and dev-only drizzle snapshots from portable tarballs.
    rmSync(join(packageStage, "bin", "scoutd"), { force: true });
    const metaDir = join(packageStage, "dist", "drizzle", "meta");
    if (existsSync(metaDir)) {
      for (const entry of readdirSync(metaDir, { withFileTypes: true })) {
        if (entry.isFile() && /^\d+_snapshot\.json$/.test(entry.name)) {
          rmSync(join(metaDir, entry.name), { force: true });
        }
      }
    }

    const tarballPath = join(destDir, `openscout-scout-${version}.tgz`);
    const tarRes = await execCommand("tar", ["-czf", tarballPath, "-C", stagingRoot, "package"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      timeoutMs: 60_000,
    });
    if (tarRes.code !== 0 || !existsSync(tarballPath)) {
      throw new Error(`Failed to pack CLI tarball (exit ${tarRes.code}): ${tarRes.stderr || tarRes.stdout}`);
    }
    return { tarballPath, version };
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

async function prepareExtensionArchive(
  spec: VmSmokeExtensionSpec,
  stagingDir: string,
): Promise<string> {
  const resolvedPath = resolve(spec.sourcePath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`Extension "${spec.name}" path not found: ${resolvedPath}`);
  }
  const st = statSync(resolvedPath);
  if (st.isFile()) {
    return resolvedPath;
  }
  if (st.isDirectory()) {
    const archivePath = join(stagingDir, `ext-${spec.name}.tgz`);
    const res = await execCommand("tar", ["-czf", archivePath, "-C", resolvedPath, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      timeoutMs: 60_000,
    });
    if (res.code !== 0) {
      throw new Error(`Failed to archive extension directory "${spec.name}": ${res.stderr || res.stdout}`);
    }
    return archivePath;
  }
  throw new Error(`Extension "${spec.name}" must be a .tgz file or directory: ${resolvedPath}`);
}

export function extractRunnerResultFromOutput(stdout: string): VmSmokeRunnerResult {
  const begin = stdout.lastIndexOf(JSON_MARKER_BEGIN);
  const end = stdout.lastIndexOf(JSON_MARKER_END);
  if (begin < 0 || end < 0 || end <= begin) {
    throw new Error(`Smoke runner did not emit structured JSON output.\nOutput tail:\n${stdout.slice(-1500)}`);
  }
  const payload = stdout.slice(begin + JSON_MARKER_BEGIN.length, end).trim();
  return JSON.parse(payload) as VmSmokeRunnerResult;
}

export async function runVmSmokeRelease(
  options: VmSmokeOptions,
  context: { repoRoot?: string } = {},
): Promise<VmSmokeReport> {
  const repoRoot = context.repoRoot ?? findRepoRoot();
  const runId = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const workDir = `/tmp/scout-vm-smoke-${runId}`;
  const localStageDir = mkdtempSync(join(tmpdir(), `scout-vm-smoke-stage-${runId}-`));
  let cleanedUp = false;

  try {
    let localTarballPath: string | null = null;
    let sourceRef = "";

    if (options.sourceMode === "npm") {
      sourceRef = `@openscout/scout@${options.npmVersion}`;
    } else if (options.sourceMode === "tarball") {
      const resolvedTarball = resolve(options.tarballPath!);
      if (!existsSync(resolvedTarball)) {
        throw new Error(`Tarball not found: ${resolvedTarball}`);
      }
      localTarballPath = resolvedTarball;
      sourceRef = resolvedTarball;
    } else {
      const packed = await packLocalCliTarball(repoRoot, localStageDir, { build: options.forceBuild });
      localTarballPath = packed.tarballPath;
      sourceRef = options.forceBuild ? `local-build (${packed.version})` : `local-pack (${packed.version})`;
    }

    const preparedExtensions: Array<{ name: string; localArchive: string }> = [];
    for (const ext of options.extensions) {
      const localArchive = await prepareExtensionArchive(ext, localStageDir);
      preparedExtensions.push({ name: ext.name, localArchive });
    }

    const runnerScriptSource = buildRemoteSmokeScript();
    let runnerResult: VmSmokeRunnerResult;

    if (options.targetMode === "local") {
      mkdirSync(workDir, { recursive: true });
      const runnerPath = join(workDir, "runner.mjs");
      const configPath = join(workDir, "config.json");
      const runnerConfig: RemoteSmokeScriptConfig = {
        runId,
        workDir,
        installMode: options.sourceMode === "npm" ? "npm" : "tarball",
        tarballPath: localTarballPath,
        npmVersion: options.npmVersion,
        offline: options.offline,
        offlineVendorNodeModules: options.offline
          ? [join(repoRoot, "packages", "cli", "node_modules"), join(repoRoot, "node_modules")]
          : null,
        coldRuns: options.coldRuns,
        extensions: preparedExtensions.map((ext) => ({ name: ext.name, archivePath: ext.localArchive })),
      };
      writeFileSync(runnerPath, runnerScriptSource, "utf8");
      writeFileSync(configPath, `${JSON.stringify(runnerConfig, null, 2)}\n`, "utf8");

      try {
        const execRes = await execCommand("bun", [runnerPath, configPath], {
          cwd: workDir,
          timeoutMs: 300_000,
        });
        if (execRes.code !== 0) {
          throw new Error(`Local smoke runner exited with code ${execRes.code}:\n${execRes.stderr || execRes.stdout}`);
        }
        runnerResult = extractRunnerResultFromOutput(execRes.stdout);
      } finally {
        if (!options.keepTmp) {
          rmSync(workDir, { recursive: true, force: true });
          cleanedUp = true;
        }
      }
    } else {
      const host = options.host!;
      const sshArgsBase = [...options.sshOptions, host];
      const remoteRunnerPath = `${workDir}/runner.mjs`;
      const remoteConfigPath = `${workDir}/config.json`;
      const remoteTarballPath = localTarballPath ? `${workDir}/scout.tgz` : null;

      const localRunnerPath = join(localStageDir, "runner.mjs");
      const localConfigPath = join(localStageDir, "config.json");
      const runnerConfig: RemoteSmokeScriptConfig = {
        runId,
        workDir,
        installMode: options.sourceMode === "npm" ? "npm" : "tarball",
        tarballPath: remoteTarballPath,
        npmVersion: options.npmVersion,
        offline: options.offline,
        offlineVendorNodeModules: null,
        coldRuns: options.coldRuns,
        extensions: preparedExtensions.map((ext) => ({
          name: ext.name,
          archivePath: `${workDir}/ext-${ext.name}.tgz`,
        })),
      };
      writeFileSync(localRunnerPath, runnerScriptSource, "utf8");
      writeFileSync(localConfigPath, `${JSON.stringify(runnerConfig, null, 2)}\n`, "utf8");

      const mkdirRes = await execCommand("ssh", [...sshArgsBase, `mkdir -p ${workDir}`], { timeoutMs: 30_000 });
      if (mkdirRes.code !== 0) {
        throw new Error(`Failed to create remote workspace on ${host}: ${mkdirRes.stderr || mkdirRes.stdout}`);
      }

      try {
        const uploads: Array<[string, string]> = [
          [localRunnerPath, `${host}:${remoteRunnerPath}`],
          [localConfigPath, `${host}:${remoteConfigPath}`],
        ];
        if (localTarballPath && remoteTarballPath) {
          uploads.push([localTarballPath, `${host}:${remoteTarballPath}`]);
        }
        for (const ext of preparedExtensions) {
          uploads.push([ext.localArchive, `${host}:${workDir}/ext-${ext.name}.tgz`]);
        }

        for (const [src, dst] of uploads) {
          const scpRes = await execCommand("scp", [...options.sshOptions, src, dst], { timeoutMs: 120_000 });
          if (scpRes.code !== 0) {
            throw new Error(`scp upload failed (${src} -> ${dst}): ${scpRes.stderr || scpRes.stdout}`);
          }
        }

        const remoteCmd = [
          'export PATH="$HOME/.bun/bin:$PATH"',
          'if ! command -v bun >/dev/null 2>&1; then echo "ERROR: bun is not installed on remote host" >&2; exit 127; fi',
          `bun ${remoteRunnerPath} ${remoteConfigPath}`,
        ].join(" && ");

        const sshRes = await execCommand("ssh", [...sshArgsBase, remoteCmd], { timeoutMs: 360_000 });
        if (sshRes.code !== 0) {
          throw new Error(`Remote smoke runner failed on ${host} (exit ${sshRes.code}):\n${sshRes.stderr || sshRes.stdout}`);
        }
        runnerResult = extractRunnerResultFromOutput(sshRes.stdout);
      } finally {
        if (!options.keepTmp) {
          const cleanupRes = await execCommand("ssh", [...sshArgsBase, `rm -rf ${workDir}`], { timeoutMs: 30_000 })
            .catch(() => ({ code: 1, stdout: "", stderr: "" }));
          cleanedUp = cleanupRes.code === 0;
        }
      }
    }

    const budgets = evaluateBudgets(runnerResult, options.budgets);
    const ok = runnerResult.stagesPassed && budgets.passed;

    return {
      schemaVersion: 1,
      ok,
      targetMode: options.targetMode,
      target: options.targetMode === "local" ? "local" : options.host!,
      sourceMode: options.sourceMode,
      sourceRef,
      runner: runnerResult,
      budgets,
      cleanedUp,
    };
  } finally {
    rmSync(localStageDir, { recursive: true, force: true });
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const options = parseVmSmokeArgs(argv);
  if (options.help) {
    console.log(renderVmSmokeUsage());
    return;
  }
  const report = await runVmSmokeRelease(options);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatSmokeReport(report));
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`vm-smoke-release failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
