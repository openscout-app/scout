export function coalesce<T>(fn: () => Promise<T>, ttlMs = 2000): () => Promise<T> {
  let inflight: Promise<T> | null = null;
  let cached: { value: T; expiresAt: number } | null = null;

  return () => {
    if (cached && Date.now() < cached.expiresAt) {
      return Promise.resolve(cached.value);
    }
    if (inflight) {
      return inflight;
    }

    inflight = fn()
      .then((value) => {
        cached = { value, expiresAt: Date.now() + ttlMs };
        inflight = null;
        return value;
      })
      .catch((error) => {
        inflight = null;
        throw error;
      });

    return inflight;
  };
}

/**
 * One read at a time per key, with nothing kept afterwards. A caller that
 * arrives during a read may have come because of a change that read already
 * missed, so it gets the next one. Everyone who arrives meanwhile shares it.
 */
export function readLatestPerKey<T>(): (key: string, read: () => Promise<T>) => Promise<T> {
  type Lane = { running: Promise<T>; next?: Promise<T> };
  const lanes = new Map<string, Lane>();
  return (key, read) => {
    const start = () => {
      const lane: Lane = { running: read() };
      lanes.set(key, lane);
      const done = () => { if (!lane.next) lanes.delete(key); };
      lane.running.then(done, done);
      return lane.running;
    };
    const lane = lanes.get(key);
    return lane ? lane.next ??= lane.running.then(start, start) : start();
  };
}
