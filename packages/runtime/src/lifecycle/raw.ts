import { antigravityAdapter } from "./adapters/antigravity.js";
import { claudeAdapter } from "./adapters/claude.js";
import type { LifecycleAdapter, LifecycleHookMeta, LifecyclePoint } from "./types.js";

/** The adapter and Scout point for a raw hook call, by harness name and the harness's hook name (or Scout's point name). */
export function resolveRawLifecycle(harness: string | null, rawPoint: string | null, nodeId: string): { adapter: LifecycleAdapter; point: LifecyclePoint } | null {
  const adapter = harness === "claude" ? claudeAdapter(nodeId) : harness === "antigravity" ? antigravityAdapter(nodeId) : null;
  if (!adapter) return null;
  const point = Object.entries(adapter.points).find(([key, value]) => key === rawPoint || value === rawPoint)?.[0] as LifecyclePoint | undefined;
  return point ? { adapter, point } : null;
}

type Headers = Record<string, string | string[] | undefined>;

function header(headers: Headers, name: string): string | undefined {
  const value = headers[name];
  const text = (Array.isArray(value) ? value[0] : value)?.trim();
  return text ? text : undefined;
}

function positiveInt(text: string | undefined): number | undefined {
  if (!text || !/^\d{1,10}$/.test(text)) return undefined;
  const value = Number(text);
  return value > 0 ? value : undefined;
}

/** What the hook script reports about itself in `x-openscout-*` headers. Version 1 hooks send none. */
export function hookMetaFromHeaders(headers: Headers): LifecycleHookMeta | undefined {
  const hookVersion = positiveInt(header(headers, "x-openscout-hook"));
  const pid = positiveInt(header(headers, "x-openscout-pid"));
  const agent = header(headers, "x-openscout-agent")?.slice(0, 200);
  const eventId = header(headers, "x-openscout-event");
  const id = eventId && /^\d{1,12}\.\d{1,10}$/.test(eventId) ? eventId : undefined;
  if (hookVersion === undefined && pid === undefined && !agent && !id) return undefined;
  return {
    ...(hookVersion !== undefined ? { hookVersion } : {}),
    ...(id ? { eventId: id } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(agent ? { agent } : {}),
  };
}
