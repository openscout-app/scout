import { expect, test } from "bun:test";
import { cachedWithTtl, type TtlCacheEntry } from "./ttl-cache.ts";
import { createInvocationContextReader } from "./apps/register-mcp-apps.ts";

test("writes sweep stale keys and evict the oldest live read at capacity", async () => {
  const cache = new Map<string, TtlCacheEntry<number>>();
  await cachedWithTtl(cache, "expired", 0, async () => -1);
  for (let i = 0; i <= 256; i++) await cachedWithTtl(cache, String(i), Infinity, async () => i);
  expect(cache.size).toBe(256);
  expect(cache.has("expired")).toBe(false);
  expect(cache.has("0")).toBe(false);
  expect(await cachedWithTtl(cache, "1", Infinity, async () => -1)).toBe(1);
});

test("app invocation contexts keep 200 successes and retry failed reads", async () => {
  let reads = 0;
  const read = createInvocationContextReader(async (_, id) => {
    if (++reads === 1) throw Error("offline");
    return { prompt: id, targetNodeId: null };
  });
  expect((await read("local", "0")).prompt).toBeNull();
  for (let i = 0; i <= 200; i++) expect((await read("local", String(i))).prompt).toBe(String(i));
  await read("local", "1");
  expect(reads).toBe(202);
  await read("local", "0");
  expect(reads).toBe(203);
});
