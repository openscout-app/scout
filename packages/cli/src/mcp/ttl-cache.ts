/** One in-flight or recent read per key. A failed read is not kept. */
export type TtlCacheEntry<T> = { expiresAt: number; promise: Promise<T> };

export function cachedWithTtl<T>(
  cache: Map<string, TtlCacheEntry<T>>,
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
  bypass = false,
): Promise<T> {
  if (bypass) return loader();
  const now = Date.now();
  const existing = cache.get(key);
  if (existing && existing.expiresAt > now) return existing.promise;
  const promise = loader().catch((error) => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
    throw error;
  });
  cache.set(key, { expiresAt: now + ttlMs, promise });
  return promise;
}
