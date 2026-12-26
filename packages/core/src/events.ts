// @openscout/core — Typed event bus for live streaming and change notifications.

import type { ChangeEntry, DispatchError, FlightState, Gate, GateAnswer, SessionStatus } from "./types.js";

export type CoreEvent =
  | { readonly type: "change"; readonly change: ChangeEntry }
  | { readonly type: "flight.reserved"; readonly flightId: string; readonly sessionId: string; readonly requestId: string | null }
  | { readonly type: "flight.state"; readonly flightId: string; readonly sessionId: string; readonly state: FlightState; readonly adapterId: string | null }
  | { readonly type: "turn.delta"; readonly flightId: string; readonly sessionId: string; readonly text: string }
  | { readonly type: "gate.opened"; readonly gate: Gate }
  | { readonly type: "gate.resolved"; readonly gateId: string; readonly flightId: string; readonly sessionId: string; readonly answer: GateAnswer | null }
  | { readonly type: "session.status"; readonly sessionId: string; readonly status: SessionStatus; readonly nativeId: string | null }
  | {
      readonly type: "dispatch.completed";
      readonly ok: boolean;
      readonly requestId: string | null;
      readonly flightId?: string;
      readonly sessionId?: string;
      readonly error?: DispatchError;
    };

export type EventListener = (event: CoreEvent) => void;

export class EventBus {
  private readonly listeners = new Set<EventListener>();

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: CoreEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures from pipeline execution.
      }
    }
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}
