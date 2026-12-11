import { epochMs } from "@openscout/protocol";

export function normalizeUnixTimestamp(value: unknown): number | null {
  const ms = epochMs(value);
  return ms === null ? null : Math.floor(ms / 1000);
}

export function formatScoutTimestamp(timestamp: number): string {
  const value = new Date(timestamp * 1000);
  const hh = String(value.getHours()).padStart(2, "0");
  const mm = String(value.getMinutes()).padStart(2, "0");
  const ss = String(value.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

/**
 * A time today reads as the clock alone. Any other day carries its date, so an
 * agent last seen weeks ago does not read as seen this morning.
 */
export function formatScoutLastSeen(timestamp: number, now: number = Date.now()): string {
  const value = new Date(timestamp * 1000);
  const clock = formatScoutTimestamp(timestamp);
  if (value.toDateString() === new Date(now).toDateString()) return clock;
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${value.getFullYear()}-${month}-${day} ${clock}`;
}
