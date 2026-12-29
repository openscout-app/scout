// @openscout/core — Thin typed HTTP client for the v2 switchboard.

import type {
  ChangeEntry,
  ControlRequest,
  ControlResult,
  DeliveryRequest,
  DispatchResult,
  Flight,
  FyiRequest,
  FyiResult,
  Gate,
  GateAnswer,
  InspectResult,
  Message,
  Session,
  SessionTarget,
} from "./types.js";

export interface ScoutClientOptions {
  readonly baseUrl: string;
}

export class ScoutClient {
  private readonly baseUrl: string;

  constructor(options: ScoutClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
  }

  async health(): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.baseUrl}/v2/health`);
    return (await res.json()) as Record<string, unknown>;
  }

  async dispatch(req: DeliveryRequest): Promise<DispatchResult> {
    const res = await fetch(`${this.baseUrl}/v2/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    return (await res.json()) as DispatchResult;
  }

  async waitForFlight(flightId: string, timeoutMs = 30_000): Promise<Flight | null> {
    const res = await fetch(`${this.baseUrl}/v2/flights/${encodeURIComponent(flightId)}/wait?timeoutMs=${timeoutMs}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { readonly ok: boolean; readonly flight?: Flight };
    return data.flight ?? null;
  }

  async inspect(target: SessionTarget): Promise<InspectResult> {
    const res = await fetch(`${this.baseUrl}/v2/inspect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target }),
    });
    return (await res.json()) as InspectResult;
  }

  async control(req: ControlRequest): Promise<ControlResult> {
    const res = await fetch(`${this.baseUrl}/v2/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    return (await res.json()) as ControlResult;
  }

  async answerGate(gateId: string, answer: GateAnswer, senderId = "operator"): Promise<ControlResult> {
    const res = await fetch(`${this.baseUrl}/v2/gates/${encodeURIComponent(gateId)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ senderId, answer }),
    });
    return (await res.json()) as ControlResult;
  }

  async sendFyi(req: FyiRequest): Promise<FyiResult> {
    const res = await fetch(`${this.baseUrl}/v2/fyi`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    return (await res.json()) as FyiResult;
  }

  async listSessions(): Promise<readonly Session[]> {
    const res = await fetch(`${this.baseUrl}/v2/sessions`);
    const data = (await res.json()) as { readonly sessions?: Session[] };
    return data.sessions ?? [];
  }

  async listConversationMessages(conversationId: string, limit = 100): Promise<readonly Message[]> {
    const res = await fetch(`${this.baseUrl}/v2/conversations/${encodeURIComponent(conversationId)}/messages?limit=${limit}`);
    const data = (await res.json()) as { readonly messages?: Message[] };
    return data.messages ?? [];
  }

  async listOpenGates(sessionId?: string): Promise<readonly Gate[]> {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
    const res = await fetch(`${this.baseUrl}/v2/gates${qs}`);
    const data = (await res.json()) as { readonly gates?: Gate[] };
    return data.gates ?? [];
  }

  async listChanges(since = 0, limit = 200): Promise<{ readonly epoch: string; readonly latestSeq: number; readonly changes: readonly ChangeEntry[] }> {
    const res = await fetch(`${this.baseUrl}/v2/changes?since=${since}&limit=${limit}`);
    return (await res.json()) as { readonly epoch: string; readonly latestSeq: number; readonly changes: readonly ChangeEntry[] };
  }
}
