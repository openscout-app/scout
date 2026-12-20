// voice-switchboard: native mobile bridge RPCs for Scout's full-duplex Voice
// Switchboard. Carries room state, line/app control, CodexVoice GUI triggers,
// and 24kHz mono PCM uplink/downlink over Scout's encrypted pairing bridge
// (LAN, Tailscale, and Scout Relay) — no Tailscale Serve URL or WebView needed.

import { resolveWebAuthToken, resolveWebPort } from "@openscout/runtime/config";

const DEFAULT_TIMEOUT_MS = 10_000;
const AUDIO_TIMEOUT_MS = 3_000;
export const MAX_SWITCHBOARD_AUDIO_BASE64_BYTES = 64 * 1024;

export interface SwitchboardBridgeDeps {
  fetch?: typeof fetch;
  baseUrl?: () => string;
  token?: () => string;
}

export interface SwitchboardStreamEnvelope {
  event: string;
  data: unknown;
}

function resolveBaseUrl(deps: SwitchboardBridgeDeps): string {
  if (deps.baseUrl) return deps.baseUrl();
  const override = process.env.OPENSCOUT_SWITCHBOARD_WEB_URL?.trim();
  if (override) return override.replace(/\/$/, "");
  return `http://127.0.0.1:${resolveWebPort()}`;
}

function authHeaders(deps: SwitchboardBridgeDeps, contentType?: string): Record<string, string> {
  const token = deps.token?.() ?? resolveWebAuthToken();
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
  };
  if (contentType) {
    headers["content-type"] = contentType;
  }
  return headers;
}

async function fetchJson(
  path: string,
  init: { method: "GET" | "POST"; body?: unknown; timeoutMs?: number },
  deps: SwitchboardBridgeDeps,
): Promise<unknown> {
  const fetchImpl = deps.fetch ?? fetch;
  const baseUrl = resolveBaseUrl(deps);
  const response = await fetchImpl(new URL(path, baseUrl), {
    method: init.method,
    headers: authHeaders(deps, init.body !== undefined ? "application/json" : undefined),
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (response.status === 204) return { ok: true };
  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text.slice(0, 300) };
    }
  }
  if (!response.ok) {
    const errMsg =
      parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `Switchboard host returned HTTP ${response.status}`;
    throw new Error(errMsg);
  }
  return parsed;
}

export async function readSwitchboardBridgeState(
  callId?: string,
  deps: SwitchboardBridgeDeps = {},
): Promise<{ room: unknown; setup: unknown }> {
  const qs = callId ? `?callId=${encodeURIComponent(callId)}` : "";
  const [room, setup] = await Promise.all([
    fetchJson(`/api/voice/switchboard/state${qs}`, { method: "GET" }, deps),
    fetchJson("/api/voice/switchboard/setup", { method: "GET" }, deps).catch(() => null),
  ]);
  return { room, setup };
}

export async function connectSwitchboardBridge(
  callId?: string,
  deps: SwitchboardBridgeDeps = {},
): Promise<unknown> {
  return await fetchJson(
    "/api/voice/switchboard/native/connect",
    { method: "POST", body: callId ? { callId } : {} },
    deps,
  );
}

export async function disconnectSwitchboardBridge(
  callId?: string,
  deps: SwitchboardBridgeDeps = {},
): Promise<{ ok: boolean }> {
  await fetchJson(
    "/api/voice/switchboard/native/disconnect",
    { method: "POST", body: callId ? { callId } : {} },
    deps,
  );
  return { ok: true };
}

export async function sendSwitchboardBridgeCommand(
  input: { callId?: string; event: Record<string, unknown> },
  deps: SwitchboardBridgeDeps = {},
): Promise<unknown> {
  return await fetchJson(
    "/api/voice/switchboard/command",
    {
      method: "POST",
      body: {
        ...(input.callId ? { callId: input.callId } : {}),
        event: input.event,
      },
    },
    deps,
  );
}

export async function sendSwitchboardBridgeAudio(
  input: { callId?: string; pcmBase64: string },
  deps: SwitchboardBridgeDeps = {},
): Promise<{ ok: boolean }> {
  if (input.pcmBase64.length > MAX_SWITCHBOARD_AUDIO_BASE64_BYTES) {
    throw new Error("Switchboard audio chunk exceeds size limit.");
  }
  await fetchJson(
    "/api/voice/switchboard/native/audio",
    {
      method: "POST",
      body: {
        ...(input.callId ? { callId: input.callId } : {}),
        pcmBase64: input.pcmBase64,
      },
      timeoutMs: AUDIO_TIMEOUT_MS,
    },
    deps,
  );
  return { ok: true };
}

/**
 * Streams parsed Switchboard SSE events (`room.snapshot`, `meters`, `audio`,
 * `phase`, `operator.notice`, `error`) from the host web server over the
 * encrypted bridge subscription.
 */
export async function* streamSwitchboardBridge(
  callId: string | undefined,
  signal: AbortSignal | undefined,
  deps: SwitchboardBridgeDeps = {},
): AsyncGenerator<SwitchboardStreamEnvelope> {
  const fetchImpl = deps.fetch ?? fetch;
  const baseUrl = resolveBaseUrl(deps);
  const token = deps.token?.() ?? resolveWebAuthToken();
  const qs = callId ? `?callId=${encodeURIComponent(callId)}` : "";
  const response = await fetchImpl(new URL(`/api/voice/switchboard/native/stream${qs}`, baseUrl), {
    method: "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "text/event-stream",
    },
    redirect: "error",
    signal,
  });

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!response.ok || !contentType.includes("text/event-stream") || !response.body) {
    await response.body?.cancel();
    throw new Error(`Switchboard stream unavailable (HTTP ${response.status}).`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        if (line.length === 0) {
          if (dataLines.length > 0) {
            const payload = dataLines.join("\n");
            let parsed: unknown = payload;
            try {
              parsed = JSON.parse(payload);
            } catch {
              // Keep raw text when not JSON.
            }
            yield { event: currentEvent, data: parsed };
            currentEvent = "message";
            dataLines = [];
          }
        } else if (line.startsWith(":")) {
          // Keepalive comment.
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice("event:".length).trim() || "message";
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice("data:".length).trimStart());
        }

        newlineIdx = buffer.indexOf("\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
