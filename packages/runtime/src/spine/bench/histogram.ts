/**
 * Latency histogram statistics and formatting utilities for spine benchmarks.
 */

export interface LatencyHistogram {
  count: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.min(1, Math.max(0, p));
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * clamped));
  return sorted[index]!;
}

export function computeHistogram(samplesMs: readonly number[]): LatencyHistogram {
  if (samplesMs.length === 0) {
    return {
      count: 0,
      minMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    sum += sorted[i]!;
  }
  return {
    count: sorted.length,
    minMs: round3(sorted[0]!),
    meanMs: round3(sum / sorted.length),
    p50Ms: round3(percentile(sorted, 0.5)),
    p95Ms: round3(percentile(sorted, 0.95)),
    p99Ms: round3(percentile(sorted, 0.99)),
    maxMs: round3(sorted[sorted.length - 1]!),
  };
}

export function measureSync(iterations: number, fn: (iteration: number) => void): LatencyHistogram {
  // Brief warmup so JIT / statement caches stabilize before timing.
  const warmup = Math.min(16, Math.max(2, Math.floor(iterations * 0.05)));
  for (let i = 0; i < warmup; i += 1) {
    fn(i);
  }
  const samples: number[] = new Array(iterations);
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    fn(i);
    samples[i] = performance.now() - start;
  }
  return computeHistogram(samples);
}

export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function formatMs(ms: number): string {
  return `${ms.toFixed(3)} ms`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}
