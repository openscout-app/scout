import type { LifecycleAdapter, LifecyclePoint } from "../types.js";
import { event, record, string } from "./common.js";

export function scoutAdapter(nodeId: string): LifecycleAdapter {
  return {
    harness: "scout",
    points: { sessionStart: "sessionStart", promptSubmit: "promptSubmit", turnEnd: "turnEnd", sessionEnd: "sessionEnd" },
    install: "broker",
    silentSafe: { sessionStart: false, promptSubmit: false, turnEnd: false, sessionEnd: false },
    toEvent(point: LifecyclePoint, input: unknown) {
      const raw = record(input);
      if (!raw) return null;
      const result = event("scout", point, raw, nodeId);
      if (!result) return null;
      const taskId = string(raw.task_id), flightId = string(raw.flight_id);
      return { ...result, ...(taskId ? { taskId } : {}), ...(flightId ? { flightId } : {}) };
    },
  };
}
