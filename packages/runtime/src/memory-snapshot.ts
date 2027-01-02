/**
 * Memory snapshots on request. scoutd watches every Scout process's footprint and the host's memory pressure
 * (crates/scoutd/src/memory_watch.rs) and decides what to do; a process only describes what it holds when asked.
 *
 * When `OPENSCOUT_MEMORY_SNAPSHOT_DIR` is set, the process registers in `<dir>/registered/<pid>` and, on SIGUSR2,
 * writes `<dir>/<role>-<pid>-<time>.json`: its memory use, its heap's most common object types, and its probes.
 * scoutd signals only registered processes, because SIGUSR2's default action ends a process that has no handler.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MB = 1024 * 1024;
export const MEMORY_SNAPSHOT_DIR_ENV = "OPENSCOUT_MEMORY_SNAPSHOT_DIR";

/** The JavaScript heap's most common live object types: a growing type names what is being kept. */
type HeapStats = { heapSize: number; objectCount: number; objectTypeCounts: Record<string, number> };
let heapStats: (() => HeapStats) | undefined;
// Loaded lazily: the module stays importable outside Bun, where it reports without heap types.
const heapStatsReady: Promise<void> = typeof Bun === "undefined"
  ? Promise.resolve()
  : import("bun:jsc").then((jsc) => { heapStats = jsc.heapStats as () => HeapStats; }, () => {});

export function heapObjectTypes(limit = 20): { heapSizeMb?: number; objectCount?: number; types?: [string, number][] } {
  try {
    if (!heapStats) return {};
    const stats = heapStats();
    return {
      heapSizeMb: Math.round(stats.heapSize / MB),
      objectCount: stats.objectCount,
      types: Object.entries(stats.objectTypeCounts).sort((a, b) => b[1] - a[1]).slice(0, limit),
    };
  } catch {
    return {};
  }
}

export function memoryUsageMb(): { rssMb: number; heapUsedMb: number; heapTotalMb: number; externalMb: number; arrayBuffersMb: number } {
  const usage = process.memoryUsage();
  return {
    rssMb: Math.round(usage.rss / MB),
    heapUsedMb: Math.round(usage.heapUsed / MB),
    heapTotalMb: Math.round(usage.heapTotal / MB),
    externalMb: Math.round(usage.external / MB),
    arrayBuffersMb: Math.round(usage.arrayBuffers / MB),
  };
}

/** Run each named report; one that throws reports its error instead of losing the snapshot. */
export function runMemoryProbes(probes: Record<string, () => unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, probe] of Object.entries(probes)) {
    try { out[name] = probe(); } catch (error) { out[name] = { error: error instanceof Error ? error.message : String(error) }; }
  }
  return out;
}

export function memorySnapshot(role: string, probes?: Record<string, () => unknown>, now = Date.now()) {
  return {
    role,
    pid: process.pid,
    at: new Date(now).toISOString(),
    uptimeS: Math.round(process.uptime()),
    ...memoryUsageMb(),
    jsc: heapObjectTypes(),
    probes: runMemoryProbes(probes),
  };
}

/**
 * Register for snapshots and answer SIGUSR2. Returns a function that unregisters; without the env var it does nothing.
 */
export function installMemorySnapshot(options: {
  role: string;
  probes?: Record<string, () => unknown>;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}): () => void {
  const dir = (options.env ?? process.env)[MEMORY_SNAPSHOT_DIR_ENV]?.trim();
  if (!dir) return () => {};
  const log = options.log ?? ((line: string) => console.warn(line));
  const registration = join(dir, "registered", String(process.pid));
  const onSignal = async () => {
    try {
      await heapStatsReady;
      const snapshot = memorySnapshot(options.role, options.probes);
      const file = join(dir, `${options.role}-${process.pid}-${snapshot.at.replace(/[:.]/g, "-")}.json`);
      writeFileSync(file, JSON.stringify(snapshot, null, 2));
      log(`[memory-snapshot] ${options.role} rss=${snapshot.rssMb}MB heap=${snapshot.heapUsedMb}MB -> ${file}`);
    } catch (error) {
      log(`[memory-snapshot] ${options.role} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const unregister = () => { try { rmSync(registration, { force: true }); } catch { /* scoutd drops it on exit */ } };
  process.on("SIGUSR2", onSignal);
  try {
    mkdirSync(join(dir, "registered"), { recursive: true });
    writeFileSync(registration, options.role);
  } catch (error) {
    log(`[memory-snapshot] ${options.role} could not register: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.once("exit", unregister);
  return () => {
    process.off("SIGUSR2", onSignal);
    process.off("exit", unregister);
    unregister();
  };
}

type TrimResult = {
  beforeRssMb: number; afterRssMb: number; beforeHeapMb: number; afterHeapMb: number;
  durationMs: number; evicted: Record<string, number>; at: number; reason: string;
};

export type MemoryTrimRequestOptions = {
  /** Gentle trim respects the hot recency window instead of clearing all terminal caches. */
  gentle?: boolean;
};

export class MemoryTrim {
  last?: TrimResult;
  private lastFullAt = 0;
  private lastGentleAt = 0;
  private running = false;

  constructor(private rotate: (clearTerminalCache?: boolean) => Record<string, number>, private shrink: () => void) {}

  run(reason: string, options: MemoryTrimRequestOptions = {}): TrimResult | undefined {
    const gentle = options.gentle === true;
    const now = Date.now();
    // A gentle host-pressure trim must never block a subsequent full tripwire trim.
    const cooledDown = gentle
      ? (this.lastGentleAt > 0 && now - this.lastGentleAt < 60_000) || (this.lastFullAt > 0 && now - this.lastFullAt < 60_000)
      : (this.lastFullAt > 0 && now - this.lastFullAt < 60_000);
    if (this.running || cooledDown) return;
    this.running = true;
    try {
      const start = performance.now();
      const before = memoryUsageMb();
      const evicted = this.rotate(!gentle);
      this.shrink();
      if (typeof Bun !== "undefined") Bun.gc?.(true);
      const after = memoryUsageMb();
      const finishedAt = Date.now();
      if (gentle) this.lastGentleAt = finishedAt;
      else this.lastFullAt = finishedAt;
      return this.last = {
        at: finishedAt, reason, durationMs: Math.round(performance.now() - start), evicted,
        beforeRssMb: before.rssMb, beforeHeapMb: before.heapUsedMb,
        afterRssMb: after.rssMb, afterHeapMb: after.heapUsedMb,
      };
    } finally { this.running = false; }
  }

  request(
    unixListener: boolean,
    context?: import("./portable-types.js").RuntimeRequestTransportContext,
    options: MemoryTrimRequestOptions = {},
  ) {
    if (!unixListener || context?.transport !== "unix-socket" || !context.operator || context.peer) {
      return { status: 403, body: { error: "local_admin_required" } };
    }
    const result = this.run(options.gentle ? "pressure-trim" : "local-admin", options);
    return result ? { status: 200, body: result } : { status: 429, body: { error: "trim_cooldown" } };
  }
}
