import type { HostInventory } from "./inventory.js";

/** Long enough to absorb a view that polls, short enough that a change shows on the next look. */
const HOST_INVENTORY_TTL_MS = 5_000;

export type HostInventoryReader = () => Promise<HostInventory>;

/** One inspection at a time, reused for a few seconds, so callers cannot stack up `ps` and `launchctl` runs. */
export function createHostInventoryReader(
  load: () => Promise<HostInventory>,
  options: { ttlMs?: number; now?: () => number } = {},
): HostInventoryReader {
  const ttlMs = options.ttlMs ?? HOST_INVENTORY_TTL_MS;
  const now = options.now ?? Date.now;
  let cached: { inventory: HostInventory; at: number } | null = null;
  let pending: Promise<HostInventory> | null = null;
  return () => {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.inventory);
    pending ??= load()
      .then((inventory) => {
        cached = { inventory, at: now() };
        return inventory;
      })
      .finally(() => { pending = null; });
    return pending;
  };
}
