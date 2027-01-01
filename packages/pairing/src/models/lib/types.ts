import type { ObserveData as ServedObserveData, ObserveEvent as ServedObserveEvent } from "../../shared/api/observe.ts";

/**
 * An observe event as the client handles it. The floor view also builds
 * events from tail records and marks agent-to-agent messages with
 * `communication`; the server never sends that field.
 */
export type ObserveEvent = ServedObserveEvent & {
  communication?: { from: string; to: string; received: true; bodyAvailable: boolean };
};

export type ObserveData = Omit<ServedObserveData, "events"> & { events: ObserveEvent[] };
