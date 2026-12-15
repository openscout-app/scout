export function histogram(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const p = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return { n: values.length, p50: p(0.5), p95: p(0.95), p99: p(0.99) };
}
export type Sample = {
  ms: number;
  round: number;
  rss: number;
  heapUsed: number;
  db: number;
  wal: number;
  fds: number;
  maxBytes: number;
};
// Within-round least squares: restarting a process must not hide drift.
export function slope(samples: Sample[]) {
  let xy = 0,
    xx = 0;
  for (const round of new Set(samples.map((s) => s.round))) {
    const group = samples.filter((s) => s.round === round);
    const mean = group.reduce((sum, s) => sum + s.ms, 0) / group.length;
    for (const s of group) {
      xy += (s.ms - mean) * s.rss;
      xx += (s.ms - mean) ** 2;
    }
  }
  return xx ? ((xy / xx) * 60000) / 1e6 : 0;
}
export interface Metrics {
  latency: Record<string, ReturnType<typeof histogram>>;
  peakRss: number;
  rssMBMin: number;
  maxBytes: number;
  lost: number;
  divergent: number;
  streams: { silent: number };
}
export function regressions(score: Metrics, base?: Metrics) {
  const errors: string[] = [];
  if (score.maxBytes > 256 * 1024) errors.push("payload > 256 KiB");
  if (score.lost || score.divergent) errors.push("acknowledged state did not converge");
  if (score.streams.silent) errors.push("healthy subscriber stalled");
  if (score.peakRss > 1024 ** 3) errors.push("RSS > 1 GiB");
  if (base) {
    if (!Number.isFinite(base.peakRss) || !Number.isFinite(base.rssMBMin) || !base.latency)
      throw new Error("Invalid baseline");
    if (score.peakRss > base.peakRss * 1.25 || score.rssMBMin > Math.max(0, base.rssMBMin) + 100)
      errors.push("RSS drift");
    for (const [op, old] of Object.entries(base.latency)) {
      if (!Number.isFinite(old.p99) || !score.latency[op] || score.latency[op].p99 > old.p99 * 1.5 + 2)
        errors.push(op + " p99");
    }
  }
  return errors;
}
