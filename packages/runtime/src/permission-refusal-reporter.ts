import type { FlightRecord } from "@openscout/protocol";

import type { ContinuationAuditEntry } from "./continuation/grants.js";
import { permissionRefusalNotice, withFlightRefusal, type PermissionRefusal } from "./permission-refusals.js";

/** The same refused call again within this window adds to the record, not to the operator's inbox. */
const REPEAT_NOTICE_MS = 10 * 60_000;

export type PermissionRefusalNoticeInput = {
  refusal: PermissionRefusal;
  text: string;
  agentId: string;
  flight: FlightRecord | null;
};

export type PermissionRefusalReporterDeps = {
  /** The flight the session was working on at that moment. */
  flightFor(sessionId: string, at: number): FlightRecord | null;
  /** Rewrites a flight's refusals inside the flight writer, so no status update in between is lost. */
  updateFlight(flightId: string, refusals: (flight: FlightRecord) => ReturnType<typeof withFlightRefusal>): Promise<void>;
  agentName(actorId: string): string;
  notify(input: PermissionRefusalNoticeInput): Promise<void>;
  audit(refusal: PermissionRefusal, agentId: string): void;
  warn?(message: string): void;
  now?(): number;
};

/**
 * Tells everyone who has to know that a session with no dialog was refused a
 * call: the operator, whoever sent the work, and the permission record. The
 * agent already has the reason in its denial text.
 */
export class PermissionRefusalReporter {
  private readonly told = new Map<string, number>();

  constructor(private readonly deps: PermissionRefusalReporterDeps) {}

  /** A refusal the runtime made. Whatever cannot be written is said in the runtime's log. */
  async report(refusal: PermissionRefusal): Promise<void> {
    const flight = this.deps.flightFor(refusal.sessionId, refusal.at);
    await this.tellOperator(refusal, flight).catch((error) => this.warn("tell the operator about", error));
    await this.finish(refusal, flight);
  }

  /** A refusal a hook made while it could not reach the runtime. Throws while the operator cannot be told, so the note stays. */
  async reportSpooled(refusal: PermissionRefusal): Promise<void> {
    const flight = this.deps.flightFor(refusal.sessionId, refusal.at);
    await this.tellOperator(refusal, flight);
    await this.finish(refusal, flight);
  }

  private async finish(refusal: PermissionRefusal, flight: FlightRecord | null): Promise<void> {
    // The operator's answer and a rule's denial are already in the record.
    if (refusal.refusedBy === "scout") this.deps.audit(refusal, actorFor(refusal, flight));
    if (!flight) return;
    await this.deps.updateFlight(flight.id, (current) => withFlightRefusal(current, refusal))
      .catch((error) => this.warn("record on its flight", error));
  }

  private async tellOperator(refusal: PermissionRefusal, flight: FlightRecord | null): Promise<void> {
    // The operator does not need to hear about their own no.
    if (refusal.refusedBy === "operator") return;
    const now = (this.deps.now ?? Date.now)();
    for (const [key, at] of this.told) if (now - at >= REPEAT_NOTICE_MS) this.told.delete(key);
    const key = JSON.stringify([refusal.sessionId, refusal.tool, refusal.command, refusal.reason]);
    if (this.told.has(key)) return;
    this.told.set(key, now);
    const agentId = actorFor(refusal, flight);
    try {
      await this.deps.notify({ refusal, agentId, flight, text: permissionRefusalNotice(refusal, this.deps.agentName(agentId)) });
    } catch (error) {
      this.told.delete(key);
      throw error;
    }
  }

  private warn(what: string, error: unknown): void {
    this.deps.warn?.(`[openscout-runtime] could not ${what} a refused permission request: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function actorFor(refusal: PermissionRefusal, flight: FlightRecord | null): string {
  return flight?.targetAgentId ?? `native:${refusal.harness}:${refusal.sessionId}`;
}

/** The record's line for a call nobody could decide. No rule or person refused it, so it names Scout. */
export function permissionRefusalAuditEntry(refusal: PermissionRefusal): ContinuationAuditEntry {
  return {
    at: refusal.at, outcome: "denied", decision: "denied", rule: "no decision", list: "scout",
    backend: `native:${refusal.harness}`, sessionId: refusal.sessionId, projectRoot: refusal.cwd, tool: refusal.tool,
    ...(refusal.requestId ? { requestId: refusal.requestId } : {}),
    level: "ask", grant: "default", command: refusal.command?.slice(0, 500) ?? null, risk: "unknown",
    keys: null, source: "rules", reason: refusal.reason,
  };
}
