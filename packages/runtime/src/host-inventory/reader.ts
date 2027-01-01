import type { HostInventory } from "./inventory.js";
import { InventoryProjection } from "./projection.js";

/** Share process and service probes over the shortest host status refresh interval. */
const HOST_INVENTORY_TTL_MS = 5_000;

type Inspection = HostInventory & { stale?: boolean; refreshing?: boolean };
export type HostInventoryReader = {
  (options?: { wait?: boolean; refresh?: boolean }): Promise<Inspection>;
  /** A cold display read can show unknown parts until the first inspection completes. */
  projection?: () => Inspection | { observedAt: null; stale: true; refreshing: boolean };
};

export function createHostInventoryReader(
  load: () => Promise<HostInventory>,
  options: { ttlMs?: number; now?: () => number } = {},
): HostInventoryReader {
  const source = new InventoryProjection(load, options.ttlMs ?? HOST_INVENTORY_TTL_MS, options.now);
  const projection = () => {
    const { value, stale, refreshing } = source.observe();
    if (!value) return { observedAt: null, stale: true as const, refreshing };
    return stale || refreshing ? { ...value, stale, refreshing } : value;
  };
  const read: HostInventoryReader = async ({ wait, refresh } = {}) => {
    if (refresh) return source.refresh();
    if (wait) return source.settled();
    const current = projection();
    // Older clients expect a complete response on their first request.
    return current.observedAt === null ? source.settled() : current;
  };
  read.projection = projection;
  return read;
}
