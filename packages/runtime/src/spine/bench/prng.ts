/**
 * Deterministic seeded PRNG (Mulberry32) and statistical distributions for
 * repeatable spine torture fixtures and benchmark sampling.
 */

export class SeededPrng {
  private state: number;

  constructor(seed: number) {
    this.state = (seed >>> 0) || 0x9e3779b9;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    if (max <= min) return min;
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** Pick an element from a non-empty readonly array. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error("SeededPrng.pick called with empty array");
    }
    return items[Math.floor(this.next() * items.length)]!;
  }

  /** Return true with probability p in [0, 1]. */
  chance(p: number): boolean {
    return this.next() < p;
  }

  /** Approximate standard normal via Box-Muller transform. */
  normal(): number {
    const u1 = Math.max(this.next(), 1e-12);
    const u2 = this.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  /** Log-normal integer centered around median, clamped to [min, max]. */
  logNormalInt(median: number, sigma: number, min: number, max: number): number {
    const sample = Math.round(median * Math.exp(sigma * this.normal()));
    if (sample < min) return min;
    if (sample > max) return max;
    return sample;
  }

  /**
   * Zipf-like skewed index in [0, count - 1]: lower indices receive heavily
   * concentrated traffic while long-tail indices remain populated.
   */
  zipfIndex(count: number, exponent = 1.15): number {
    if (count <= 1) return 0;
    const u = Math.max(this.next(), 1e-9);
    const scaled = Math.pow(u, exponent);
    const idx = Math.floor(scaled * count);
    return Math.min(count - 1, Math.max(0, idx));
  }
}

const CORPUS_TOKENS = [
  "handoff",
  "receipt",
  "marker",
  "flight",
  "lease",
  "index",
  "thread",
  "reply",
  "delta",
  "commit",
  "epoch",
  "kernel",
  "status",
  "stream",
  "branch",
  "review",
  "digest",
  "target",
  "worker",
  "signal",
  "window",
  "replay",
  "verify",
  "budget",
  "member",
  "schema",
  "anchor",
  "header",
  "client",
  "packet",
  "filter",
  "result",
] as const;

const FILLER_BLOCK = Array.from({ length: 64 }, (_, i) =>
  `${CORPUS_TOKENS[i % CORPUS_TOKENS.length]}-${String(i).padStart(2, "0")}`,
).join(" ") + "\n";

/**
 * Generate a deterministic UTF-8 message body of the requested exact byte length.
 * Keeps allocation overhead minimal so 100k-1M fixtures seed in seconds.
 */
export function buildDeterministicBody(tag: string, targetBytes: number): string {
  const header = `[${tag}] `;
  if (targetBytes <= header.length) {
    return header.slice(0, Math.max(1, targetBytes));
  }
  const remaining = targetBytes - header.length;
  const repeats = Math.ceil(remaining / FILLER_BLOCK.length);
  return header + FILLER_BLOCK.repeat(repeats).slice(0, remaining);
}

/**
 * Generate a deterministic Buffer of exact byte size for oversized (> 64 KiB)
 * external blob payloads without duplicating giant JS strings unnecessarily.
 */
export function buildDeterministicBlobBuffer(tag: string, targetBytes: number): Buffer {
  const buf = Buffer.allocUnsafe(targetBytes);
  const pattern = Buffer.from(`[blob:${tag}] ${FILLER_BLOCK}`, "utf8");
  let offset = 0;
  while (offset < targetBytes) {
    const chunk = Math.min(pattern.length, targetBytes - offset);
    pattern.copy(buf, offset, 0, chunk);
    offset += chunk;
  }
  return buf;
}
