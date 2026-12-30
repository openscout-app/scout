import { flightSessionTrace } from "@openscout/protocol";
import type { LifecycleEvent } from "./lifecycle/types.js";
import type { BrokerJournalEntry } from "./broker-mutations.js";

export type SessionObservation = {
  host: string; harness: string; sessionId: string; state: string; flightId?: string;
};

export function sessionObservation(entry: BrokerJournalEntry): SessionObservation | undefined {
  if (entry.kind === "agent.endpoint.upsert") {
    const { nodeId, harness, sessionId, state } = entry.endpoint;
    if (!sessionId) return;
    const normalized = state === "active" ? "working" :
      ["offline", "stopped", "failed"].includes(state) ? "exited" : state;
    return { host: nodeId, harness, sessionId, state: normalized };
  }
  if (entry.kind !== "flight.record") return;
  const f = entry.flight;
  const trace = flightSessionTrace(f).at(-1);
  if (!trace?.nodeId || !trace.harness) return;
  const state = f.state === "running" ? "working" :
    f.state === "waiting" && ["permission", "question", "auth"].includes(f.waitingOn?.kind ?? "") ? "waiting_for_approval" :
    ["completed", "failed", "cancelled"].includes(f.state) ? "idle" : undefined;
  if (state) return { host: trace.nodeId, harness: trace.harness, sessionId: trace.sessionId, state, flightId: f.id };
}

export function lifecycleObservation(event: LifecycleEvent): SessionObservation | undefined {
  if (event.harness === "scout" || event.sessionId === "unknown") return;
  const state = event.point === "promptSubmit" ? "working" :
    event.point === "turnEnd" || event.point === "turnFailed" ? "idle" :
    event.point === "sessionEnd" ? "exited" : undefined;
  if (state) return { host: event.nodeId, harness: event.harness, sessionId: event.sessionId, state };
}
