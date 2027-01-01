import type { TailDiscoveryScope } from "./types.js";

const levels = ["hot", "shallow", "deep"] as const;
type Level = typeof levels[number];
type Clock = {
  now(): number;
  after(ms: number, wake: () => Promise<void>): () => void;
};
const monotonic: Clock = {
  now: () => performance.now(),
  after(ms, wake) {
    const timer = setTimeout(() => { void wake(); }, ms);
    return () => clearTimeout(timer);
  },
};

/**
 * One wakeup for the next due pass. A deeper scan covers the lighter
 * work due at the same time. A request already in progress can return a
 * narrower scope, so credit the pass actually completed. A failed pass
 * waits for its next deadline rather than retrying in a tight loop.
 */
export function scheduleDiscoveryPasses(
  periods: Record<Level, number>,
  run: (level: Level) => Promise<TailDiscoveryScope>,
  clock: Clock = monotonic,
): () => void {
  const started = clock.now();
  const jobs = levels.map(level => ({ level, period: periods[level], due: started + periods[level] }));
  let cancel: (() => void) | undefined;
  let stopped = false;
  function arm() {
    const next = Math.min(...jobs.map(job => job.due));
    cancel = clock.after(Math.max(0, Math.ceil(next - clock.now())), wake);
  }
  async function wake() {
    if (stopped) return;
    cancel = undefined;
    const now = clock.now();
    const due = jobs.filter(job => job.due <= now).at(-1);
    if (due) {
      let completed: TailDiscoveryScope = due.level;
      try { completed = await run(due.level); } catch { /* wait for the next scheduled attempt */ }
      if (stopped) return;
      const end = clock.now();
      for (const job of jobs) {
        if (job.due <= end) job.due += (Math.floor((end - job.due) / job.period) + 1) * job.period;
        if (job.level === completed) break;
      }
    }
    arm();
  }
  arm();
  return () => { stopped = true; cancel?.(); };
}
