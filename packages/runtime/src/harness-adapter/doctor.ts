import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DriftMeter } from "./drift-meter.js";
import { isApprovalOptionKind, wrapHarnessAdapter } from "./guard.js";
import type { HarnessAdapterRegistry } from "./registry.js";
import {
  MAX_OBSERVED_SUMMARY_BYTES,
  type CoreDecision,
  type DriftSnapshot,
  type GuardedHarnessAdapter,
  type HarnessAdapter,
  type HarnessDescription,
  type ObservedEventKind,
  type ObserveParseError,
  type ObserveTarget,
} from "./types.js";

export interface AdapterContractFixture {
  readonly observeTarget?: ObserveTarget;
  /**
   * Optional hook invoked after initial rawRef verification to mutate the
   * underlying fixture record; the kit asserts resolveRawRef then reports "stale".
   */
  readonly mutateForStaleCheck?: () => Promise<void> | void;
  /** Optional native prompt to verify decide port translation and no-auto-approve. */
  readonly nativePrompt?: unknown;
}

export interface ContractCheckItem {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface AdapterContractReport {
  readonly adapterId: string;
  readonly passed: boolean;
  readonly description: HarnessDescription | null;
  readonly checks: readonly ContractCheckItem[];
  readonly drift: DriftSnapshot;
  readonly errors: readonly string[];
}

export interface LatencySummary {
  readonly count: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export interface RawRefVerificationSummary {
  readonly mode: "all" | "sample" | "none";
  readonly checked: number;
  readonly passed: number;
  readonly stale: number;
  readonly notFound: number;
  readonly forbidden: number;
  readonly failed: number;
}

export interface ReplayScorecard {
  readonly adapterId: string;
  readonly rootDir: string;
  readonly filesDiscovered: number;
  readonly filesParsed: number;
  readonly fileErrors: number;
  readonly totalEvents: number;
  readonly eventsByKind: Readonly<Record<ObservedEventKind, number>>;
  readonly drift: DriftSnapshot;
  readonly parseErrorCount: number;
  readonly sampleParseErrors: readonly ObserveParseError[];
  readonly rawRefs: RawRefVerificationSummary;
  readonly fileLatency: LatencySummary;
  readonly rawRefLatency: LatencySummary;
  readonly totalDurationMs: number;
}

export interface ReplayDirectoryOptions {
  readonly dir: string;
  readonly adapter: HarnessAdapter;
  readonly maxFiles?: number;
  readonly verifyRefs?: "all" | "sample" | "none";
  /** Sample up to this many refs per file when verifyRefs === "sample" (default: 5). */
  readonly sampleRefsPerFile?: number;
}

export function computeLatencySummary(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx]!.toFixed(3));
  };
  return {
    count: sorted.length,
    minMs: Number(sorted[0]!.toFixed(3)),
    p50Ms: percentile(50),
    p95Ms: percentile(95),
    p99Ms: percentile(99),
    maxMs: Number(sorted[sorted.length - 1]!.toFixed(3)),
  };
}

function asGuarded(adapter: HarnessAdapter): GuardedHarnessAdapter {
  const maybeGuarded = adapter as Partial<GuardedHarnessAdapter>;
  if (
    typeof maybeGuarded.getDriftSnapshot === "function"
    && typeof maybeGuarded.resolveDecision === "function"
    && typeof maybeGuarded.resolveRawRef === "function"
  ) {
    return adapter as GuardedHarnessAdapter;
  }
  return wrapHarnessAdapter(adapter);
}

/**
 * Contract test kit for any HarnessAdapter.
 *
 * Exercises `describe()`, `observe` + `rawRef` round-trip & stale detection +
 * `kind: "other"` drift metering, and `decide` no-auto-approve invariants.
 */
export async function runAdapterContractKit(
  adapter: HarnessAdapter,
  fixture: AdapterContractFixture = {},
): Promise<AdapterContractReport> {
  const guarded = asGuarded(adapter);
  guarded.resetDrift();

  const checks: ContractCheckItem[] = [];
  const errors: string[] = [];
  let description: HarnessDescription | null = null;

  // 1. describe() contract
  try {
    description = await guarded.describe();
    const ok =
      description.id === guarded.id
      && typeof description.displayName === "string"
      && description.displayName.length > 0
      && Array.isArray(description.capabilities)
      && Array.isArray(description.models);
    checks.push({
      name: "describe",
      ok,
      detail: ok
        ? `id=${description.id} version=${description.version ?? "n/a"} capabilities=${description.capabilities.length} models=${description.models.length}`
        : "describe() returned invalid fields",
    });
    if (!ok) errors.push("describe() returned malformed HarnessDescription");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    checks.push({ name: "describe", ok: false, detail: msg });
    errors.push(`describe() threw: ${msg}`);
  }

  // 2. observe + rawRef + drift contract
  if (guarded.observe && fixture.observeTarget) {
    try {
      const result = await guarded.observe.observe(fixture.observeTarget);
      const oversize = result.events.filter(
        (ev) => Buffer.byteLength(ev.summary, "utf8") > MAX_OBSERVED_SUMMARY_BYTES,
      );
      const summaryOk = oversize.length === 0;
      checks.push({
        name: "observe.summary_bound",
        ok: summaryOk,
        detail: summaryOk
          ? `${result.events.length} events within <= ${MAX_OBSERVED_SUMMARY_BYTES} B`
          : `${oversize.length} events exceeded ${MAX_OBSERVED_SUMMARY_BYTES} B`,
      });
      if (!summaryOk) errors.push(`${oversize.length} observed events exceeded 512 B summary limit`);

      let resolvedCount = 0;
      let refFailures = 0;
      for (const ev of result.events) {
        const res = await guarded.resolveRawRef(ev.rawRef);
        if (res.ok && res.sha256 === ev.rawRef.sha256) {
          resolvedCount += 1;
        } else {
          refFailures += 1;
        }
      }
      const refOk = result.events.length > 0 && refFailures === 0;
      checks.push({
        name: "observe.rawRef_roundtrip",
        ok: refOk,
        detail: `${resolvedCount}/${result.events.length} rawRefs resolved with matching sha256`,
      });
      if (!refOk) errors.push(`rawRef round-trip failed (${refFailures} failures, ${result.events.length} events)`);

      if (fixture.mutateForStaleCheck && result.events.length > 0) {
        const firstRef = result.events[0]!.rawRef;
        await fixture.mutateForStaleCheck();
        const staleRes = await guarded.resolveRawRef(firstRef);
        const staleOk = !staleRes.ok && (staleRes.reason === "stale" || staleRes.reason === "not_found");
        checks.push({
          name: "observe.rawRef_stale_detection",
          ok: staleOk,
          detail: staleOk
            ? `mutation detected as reason="${staleRes.reason}"`
            : `expected stale/not_found after mutation, got ok=${String(staleRes.ok)}`,
        });
        if (!staleOk) errors.push("rawRef did not detect mutation as stale/not_found");
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      checks.push({ name: "observe", ok: false, detail: msg });
      errors.push(`observe threw: ${msg}`);
    }
  }

  // 3. decide no-auto-approve + canonical decision mapping contract
  if (guarded.decide && fixture.nativePrompt !== undefined) {
    try {
      // Must fail closed to "deny" when no responder is supplied (no auto-approve invariant)
      // AND must never select a native approval option in its outbound payload.
      const noResponder = await guarded.resolveDecision(fixture.nativePrompt);
      let selectsApprovalOnDeny = false;
      if (
        fixture.nativePrompt
        && typeof fixture.nativePrompt === "object"
        && Array.isArray((fixture.nativePrompt as Record<string, unknown>).options)
      ) {
        const rawOptions = (fixture.nativePrompt as Record<string, unknown>).options as Array<Record<string, unknown>>;
        const approvalIds = new Set(
          rawOptions
            .filter((o) => o && typeof o === "object" && isApprovalOptionKind(o.kind) && typeof o.optionId === "string")
            .map((o) => o.optionId as string),
        );
        const payload = noResponder.outcome.payload as Record<string, unknown> | undefined;
        const inner = payload?.outcome && typeof payload.outcome === "object"
          ? (payload.outcome as Record<string, unknown>)
          : undefined;
        const selectedId = inner?.outcome === "selected" && typeof inner.optionId === "string"
          ? inner.optionId
          : undefined;
        if (
          (selectedId && approvalIds.has(selectedId))
          || approvalIds.has(noResponder.outcome.nativeAction)
        ) {
          selectsApprovalOnDeny = true;
        }
      }
      const noAutoApproveOk = noResponder.outcome.decision === "deny" && !selectsApprovalOnDeny;
      checks.push({
        name: "decide.no_auto_approve",
        ok: noAutoApproveOk,
        detail: noAutoApproveOk
          ? `missing responder failed closed to deny (nativeAction=${noResponder.outcome.nativeAction})`
          : selectsApprovalOnDeny
            ? `deny outcome selected native approval option "${noResponder.outcome.nativeAction}"`
            : `expected deny without responder, got ${noResponder.outcome.decision}`,
      });
      if (!noAutoApproveOk) errors.push("decide port auto-approved or selected an approval option on deny");

      const decisionsToTest: CoreDecision[] = [...noResponder.request.allowedDecisions];
      let mappingOk = true;
      for (const decision of decisionsToTest) {
        const res = await guarded.resolveDecision(fixture.nativePrompt, () => decision);
        if (res.outcome.decision !== decision) {
          mappingOk = false;
          errors.push(`decide port mapped ${decision} -> ${res.outcome.decision}`);
        }
      }
      checks.push({
        name: "decide.core_mapping",
        ok: mappingOk,
        detail: `exercised decisions: ${decisionsToTest.join(", ")}`,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      checks.push({ name: "decide", ok: false, detail: msg });
      errors.push(`decide threw: ${msg}`);
    }
  }

  return {
    adapterId: guarded.id,
    passed: errors.length === 0 && checks.every((c) => c.ok),
    description,
    checks,
    drift: guarded.getDriftSnapshot(),
    errors,
  };
}

async function collectFilesReadOnly(
  rootDir: string,
  predicate: (filePath: string) => boolean,
  out: string[] = [],
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await collectFilesReadOnly(fullPath, predicate, out);
    } else if (entry.isFile() && predicate(fullPath)) {
      out.push(fullPath);
    }
  }
  return out;
}

/**
 * Sweep a directory of historical session logs strictly read-only through
 * an adapter's `observe` port, verify `resolveRawRef` SHA-256 round-trips,
 * and return a Replay & Drift Scorecard.
 */
export async function replaySessionDirectory(
  options: ReplayDirectoryOptions,
): Promise<ReplayScorecard> {
  const guarded = asGuarded(options.adapter);
  if (!guarded.observe) {
    throw new Error(`Adapter "${guarded.id}" does not expose an observe port`);
  }

  const verifyMode = options.verifyRefs ?? "all";
  const samplePerFile = options.sampleRefsPerFile ?? 5;
  const startedAt = performance.now();

  let dirStat;
  try {
    dirStat = await stat(options.dir);
  } catch (error) {
    throw new Error(
      `Replay directory "${options.dir}" does not exist or is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Replay path "${options.dir}" is not a directory`);
  }
  // Verify top-level directory is readable up front.
  await readdir(options.dir);

  const predicate = (filePath: string) =>
    guarded.observe?.supportsFile ? guarded.observe.supportsFile(filePath) : true;

  const discovered = await collectFilesReadOnly(options.dir, predicate);
  const selected =
    options.maxFiles && options.maxFiles > 0 ? discovered.slice(0, options.maxFiles) : discovered;

  const drift = new DriftMeter();
  const eventsByKind: Record<ObservedEventKind, number> = {
    user: 0,
    assistant: 0,
    tool: 0,
    "tool-result": 0,
    system: 0,
    decision: 0,
    other: 0,
  };

  let filesParsed = 0;
  let fileErrors = 0;
  let totalEvents = 0;
  let parseErrorCount = 0;
  const sampleParseErrors: ObserveParseError[] = [];
  const fileLatencies: number[] = [];
  const rawRefLatencies: number[] = [];

  let refChecked = 0;
  let refPassed = 0;
  let refStale = 0;
  let refNotFound = 0;
  let refForbidden = 0;
  let refFailed = 0;

  for (const filePath of selected) {
    const fileStart = performance.now();
    try {
      const result = await guarded.observe.observe({ path: filePath });
      fileLatencies.push(performance.now() - fileStart);
      filesParsed += 1;

      for (const ev of result.events) {
        totalEvents += 1;
        eventsByKind[ev.kind] += 1;
        drift.record(ev);
      }

      parseErrorCount += result.parseErrors.length;
      for (const err of result.parseErrors) {
        if (sampleParseErrors.length < 20) sampleParseErrors.push(err);
      }

      if (verifyMode !== "none" && result.events.length > 0) {
        const toVerify =
          verifyMode === "all"
            ? result.events
            : result.events.slice(0, Math.min(samplePerFile, result.events.length));
        for (const ev of toVerify) {
          const refStart = performance.now();
          const res = await guarded.resolveRawRef(ev.rawRef);
          rawRefLatencies.push(performance.now() - refStart);
          refChecked += 1;
          if (res.ok && res.sha256 === ev.rawRef.sha256) {
            refPassed += 1;
          } else if (!res.ok && res.reason === "stale") {
            refStale += 1;
          } else if (!res.ok && res.reason === "not_found") {
            refNotFound += 1;
          } else if (!res.ok && res.reason === "forbidden") {
            refForbidden += 1;
          } else {
            refFailed += 1;
          }
        }
      }
    } catch (error) {
      fileLatencies.push(performance.now() - fileStart);
      fileErrors += 1;
      if (sampleParseErrors.length < 20) {
        sampleParseErrors.push({
          source: filePath,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return {
    adapterId: guarded.id,
    rootDir: options.dir,
    filesDiscovered: discovered.length,
    filesParsed,
    fileErrors,
    totalEvents,
    eventsByKind,
    drift: drift.snapshot(),
    parseErrorCount,
    sampleParseErrors,
    rawRefs: {
      mode: verifyMode,
      checked: refChecked,
      passed: refPassed,
      stale: refStale,
      notFound: refNotFound,
      forbidden: refForbidden,
      failed: refFailed,
    },
    fileLatency: computeLatencySummary(fileLatencies),
    rawRefLatency: computeLatencySummary(rawRefLatencies),
    totalDurationMs: Number((performance.now() - startedAt).toFixed(2)),
  };
}

/** Format a ReplayScorecard into a crisp terminal summary table. */
export function formatReplayScorecard(scorecard: ReplayScorecard): string {
  const lines: string[] = [
    `=== Replay & Drift Scorecard (${scorecard.adapterId}) ===`,
    `Files:        ${scorecard.filesParsed}/${scorecard.filesDiscovered} parsed (${scorecard.fileErrors} file errors)`,
    `Events:       ${scorecard.totalEvents} total`,
    `Kinds:        user=${scorecard.eventsByKind.user} assistant=${scorecard.eventsByKind.assistant} tool=${scorecard.eventsByKind.tool} tool-result=${scorecard.eventsByKind["tool-result"]} system=${scorecard.eventsByKind.system} decision=${scorecard.eventsByKind.decision} other=${scorecard.eventsByKind.other}`,
    `Parse errors: ${scorecard.parseErrorCount}`,
    `rawRef check: mode=${scorecard.rawRefs.mode} passed=${scorecard.rawRefs.passed}/${scorecard.rawRefs.checked} stale=${scorecard.rawRefs.stale} not_found=${scorecard.rawRefs.notFound} forbidden=${scorecard.rawRefs.forbidden} failed=${scorecard.rawRefs.failed}`,
    `File latency: p50=${scorecard.fileLatency.p50Ms}ms p95=${scorecard.fileLatency.p95Ms}ms p99=${scorecard.fileLatency.p99Ms}ms max=${scorecard.fileLatency.maxMs}ms`,
    `Ref latency:  p50=${scorecard.rawRefLatency.p50Ms}ms p95=${scorecard.rawRefLatency.p95Ms}ms p99=${scorecard.rawRefLatency.p99Ms}ms max=${scorecard.rawRefLatency.maxMs}ms`,
    `Total time:   ${scorecard.totalDurationMs}ms`,
  ];

  const driftPct = (scorecard.drift.unknownRatio * 100).toFixed(2);
  lines.push(
    `Drift meter:  ${scorecard.drift.unknownEvents}/${scorecard.drift.totalEvents} (${driftPct}%) kind="other"`,
  );
  const driftEntries = Object.entries(scorecard.drift.unknownByNativeType);
  if (driftEntries.length > 0) {
    lines.push("Unknown native types:");
    for (const [nativeType, count] of driftEntries.slice(0, 20)) {
      lines.push(`  - ${nativeType}: ${count}`);
    }
    if (driftEntries.length > 20) {
      lines.push(`  ... and ${driftEntries.length - 20} more native types`);
    }
  }
  return lines.join("\n");
}

export interface AdapterDoctorSummary {
  readonly adapters: readonly HarnessDescription[];
  readonly loadIssues: readonly { filePath: string; error: string }[];
  readonly replay?: ReplayScorecard;
}

export async function runAdapterDoctor(
  registry: HarnessAdapterRegistry,
  options: {
    readonly adapterId?: string;
    readonly dir?: string;
    readonly maxFiles?: number;
    readonly verifyRefs?: "all" | "sample" | "none";
  } = {},
): Promise<AdapterDoctorSummary> {
  const { issues } = await registry.loadFromDirectory();
  const targets = options.adapterId ? [registry.require(options.adapterId)] : registry.list();
  const adapters = await Promise.all(targets.map((adapter) => adapter.describe()));

  let replay: ReplayScorecard | undefined;
  if (options.dir) {
    const adapter = registry.require(options.adapterId ?? "generic-jsonl");
    replay = await replaySessionDirectory({
      dir: options.dir,
      adapter,
      maxFiles: options.maxFiles,
      verifyRefs: options.verifyRefs,
    });
  }

  return {
    adapters,
    loadIssues: issues,
    ...(replay ? { replay } : {}),
  };
}
