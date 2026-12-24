/**
 * Host auth: the host bridge credential lasts 90 days. The relay closes an
 * expired credential's socket with 4006 and a revoked one with 4003, answers
 * HTTP 401 with `token_expired` or `token_revoked` plus the step to take, and
 * reports a `hostAuth` readout. These helpers are the host's side of that
 * contract, shared by every bridge client.
 */
export const BRIDGE_CLOSE_REPLACED = 4001;
export const BRIDGE_CLOSE_CREDENTIAL_REVOKED = 4003;
export const BRIDGE_CLOSE_CREDENTIAL_EXPIRED = 4006;

/** `hostAuth.state` turns to `expiring` this long before the end. */
export const HOST_AUTH_EXPIRING_MS = 14 * 24 * 60 * 60 * 1000;

export const HOST_AUTH_RENEW_ACTION =
  "Run `scout mesh bridge connect` on this host to sign in again; nothing else needs to change.";
export const HOST_AUTH_RELINK_ACTION =
  "Re-link this host with `scout mesh bridge connect`, using the same sign-in provider.";
export const HOST_AUTH_OFFLINE_ACTION =
  "The bridge is not connected. Start Scout on this host, or run `scout mesh bridge connect` if it has never been linked.";

export type HostAuthState = "active" | "expiring" | "expired" | "revoked" | "offline";

export interface HostAuthReadout {
  state: HostAuthState;
  expiresAt: string | null;
  nextAction: string | null;
}

export type BridgeCredentialStatus = "credential_expired" | "credential_revoked";

export interface TerminalBridgeClose {
  code: number;
  reason: string;
  status: "replaced" | BridgeCredentialStatus;
  message: string;
  /** The relay's own recovery step, when a 401 body carried one. */
  nextAction?: string;
}

const HOST_AUTH_STATES: ReadonlySet<unknown> = new Set(["active", "expiring", "expired", "revoked", "offline"]);
const MAX_NEXT_ACTION_LENGTH = 600;

/** Relay text is printed as written, minus control characters and beyond a fixed length. */
export function readNextAction(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim().slice(0, MAX_NEXT_ACTION_LENGTH);
  return text || null;
}

function readIsoTime(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** A `hostAuth` object as the relay reports it, or null when it is absent or malformed. */
export function readHostAuth(value: unknown): HostAuthReadout | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!HOST_AUTH_STATES.has(record.state)) return null;
  return {
    state: record.state as HostAuthState,
    expiresAt: readIsoTime(record.expiresAt),
    nextAction: readNextAction(record.nextAction),
  };
}

/**
 * The host's own readout. A credential the relay refused outranks the stored
 * expiry; a legacy credential has no `expiresAt` and never warns.
 */
export function deriveHostAuth(input: {
  expiresAt?: string | null;
  refusal?: { status: BridgeCredentialStatus; nextAction?: string | null } | null;
  bridgeConnected?: boolean;
  now?: number;
}): HostAuthReadout {
  const now = input.now ?? Date.now();
  const expiresAt = readIsoTime(input.expiresAt);
  if (input.refusal?.status === "credential_expired") {
    return { state: "expired", expiresAt, nextAction: readNextAction(input.refusal.nextAction) ?? HOST_AUTH_RENEW_ACTION };
  }
  if (input.refusal?.status === "credential_revoked") {
    return { state: "revoked", expiresAt: null, nextAction: readNextAction(input.refusal.nextAction) ?? HOST_AUTH_RELINK_ACTION };
  }
  const at = expiresAt === null ? null : Date.parse(expiresAt);
  if (at !== null && at <= now) return { state: "expired", expiresAt, nextAction: HOST_AUTH_RENEW_ACTION };
  if (at !== null && at - now <= HOST_AUTH_EXPIRING_MS) return { state: "expiring", expiresAt, nextAction: HOST_AUTH_RENEW_ACTION };
  if (input.bridgeConnected === false) return { state: "offline", expiresAt, nextAction: HOST_AUTH_OFFLINE_ACTION };
  return { state: "active", expiresAt, nextAction: null };
}

/** Whole days left, rounded up; null without an expiry. */
export function hostAuthDaysLeft(expiresAt: string | null, now = Date.now()): number | null {
  const at = readIsoTime(expiresAt);
  return at === null ? null : Math.max(0, Math.ceil((Date.parse(at) - now) / (24 * 60 * 60 * 1000)));
}

export interface BridgeAuthFailure {
  status: BridgeCredentialStatus;
  /** `token_expired`, `token_revoked`, or null when the body named neither. */
  error: "token_expired" | "token_revoked" | null;
  nextAction: string | null;
}

/**
 * Read a relay 401 body. `token_expired` is the only renewable refusal; any
 * other 401, JSON or not, keeps the re-link path it always had.
 */
export function parseBridgeAuthFailure(bodyText: string | null | undefined): BridgeAuthFailure {
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(bodyText ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: a proxy page or an older relay.
  }
  const error = body.error === "token_expired" || body.error === "token_revoked" ? body.error : null;
  return {
    status: error === "token_expired" ? "credential_expired" : "credential_revoked",
    error,
    nextAction: readNextAction(body.nextAction),
  };
}

const MAX_AUTH_FAILURE_BYTES = 16 * 1024;

/** The auth failure a relay response carries, or null when it is not a 401. */
export async function readBridgeAuthFailure(response: Response): Promise<BridgeAuthFailure | null> {
  // Any other response is left unread for the caller.
  if (response.status !== 401) return null;
  if (!response.body || response.body.locked) return parseBridgeAuthFailure(null);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_AUTH_FAILURE_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return parseBridgeAuthFailure(new TextDecoder().decode(bytes.subarray(0, length)));
      if (length + value.byteLength > bytes.length) {
        void reader.cancel().catch(() => {});
        return parseBridgeAuthFailure(null);
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch {
    return parseBridgeAuthFailure(null);
  } finally {
    reader.releaseLock();
  }
}

/**
 * The refusal a health check gives a bridge that is already connected, or null.
 * A plain 401 says nothing about the credential: some relay hosts do not serve
 * `/healthz`. Only a named refusal may end a live bridge.
 */
export async function readNamedBridgeAuthFailure(response: Response): Promise<BridgeAuthFailure | null> {
  const failure = await readBridgeAuthFailure(response);
  return failure?.error ? failure : null;
}

function credentialMessage(status: BridgeCredentialStatus, via: string, nextAction?: string | null): string {
  const step = readNextAction(nextAction)
    ?? (status === "credential_expired"
      ? "Renew it with `scout mesh bridge connect`."
      : "Re-link this host with `scout mesh bridge connect`.");
  return `bridge: ${status} (${via}); stopping reconnect. ${step}`;
}

/** A terminal close built from a relay 401 body; `nextAction` is printed as the relay wrote it. */
export function terminalBridgeCloseFromAuthFailure(failure: BridgeAuthFailure, code = 1006, reason = ""): TerminalBridgeClose {
  return {
    code,
    reason,
    status: failure.status,
    message: credentialMessage(failure.status, "HTTP 401", failure.nextAction),
    ...(failure.nextAction ? { nextAction: failure.nextAction } : {}),
  };
}

/**
 * Closes after which reconnecting cannot help: 4001 replaced, 4003 revoked,
 * 4006 expired, or a 401 on the upgrade. Anything else is transient.
 */
export function classifyTerminalBridgeClose(
  code: number,
  reason: string,
  lastErrorMessage?: string,
): TerminalBridgeClose | null {
  if (code === BRIDGE_CLOSE_REPLACED) {
    return {
      code,
      reason,
      status: "replaced",
      message:
        "bridge: relay replaced this connection (4001); stopping reconnect. Run `scout mesh bridge connect --node <unique-name>` if two hosts share one node name.",
    };
  }
  if (code === BRIDGE_CLOSE_CREDENTIAL_EXPIRED) {
    return { code, reason, status: "credential_expired", message: credentialMessage("credential_expired", "4006") };
  }
  if (code === BRIDGE_CLOSE_CREDENTIAL_REVOKED) {
    return { code, reason, status: "credential_revoked", message: credentialMessage("credential_revoked", "4003") };
  }
  const combined = `${reason} ${lastErrorMessage ?? ""}`;
  if (/token_expired|credential_expired/iu.test(combined)) {
    return { code, reason, status: "credential_expired", message: credentialMessage("credential_expired", "HTTP 401") };
  }
  if (/\b401\b|unauthorized|credential_revoked|token_revoked/iu.test(combined)) {
    return { code, reason, status: "credential_revoked", message: credentialMessage("credential_revoked", "HTTP 401") };
  }
  return null;
}

/** True when the close was inferred from a failed upgrade, so the 401 body is worth reading. */
export function isHandshakeAuthClose(terminal: TerminalBridgeClose): boolean {
  return terminal.status !== "replaced"
    && terminal.code !== BRIDGE_CLOSE_CREDENTIAL_EXPIRED
    && terminal.code !== BRIDGE_CLOSE_CREDENTIAL_REVOKED;
}

/**
 * A WebSocket client never sees the body of a refused upgrade. Ask the relay
 * over HTTPS with the same credential, each probe in turn, and use the first
 * 401 it answers; otherwise keep what the close itself said.
 */
export async function refineHandshakeAuthClose(
  terminal: TerminalBridgeClose,
  ...probes: Array<() => Promise<Response>>
): Promise<TerminalBridgeClose> {
  if (!isHandshakeAuthClose(terminal)) return terminal;
  for (const probe of probes) {
    try {
      const response = await probe();
      const failure = await readBridgeAuthFailure(response);
      if (failure) return terminalBridgeCloseFromAuthFailure(failure, terminal.code, terminal.reason);
      void response.body?.cancel().catch(() => {});
    } catch {
      // An unreachable relay says nothing about the credential.
    }
  }
  return terminal;
}

/** What a bridge process leaves behind for `scout mesh bridge status` when the relay refuses its credential. */
export interface HostAuthRefusalRecord {
  status: BridgeCredentialStatus;
  code: number;
  nextAction: string | null;
  at: number;
}

export function hostAuthRefusalRecord(terminal: TerminalBridgeClose, now = Date.now()): HostAuthRefusalRecord | null {
  if (terminal.status === "replaced") return null;
  return { status: terminal.status, code: terminal.code, nextAction: readNextAction(terminal.nextAction), at: now };
}

export function readHostAuthRefusalRecord(value: unknown): HostAuthRefusalRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.status !== "credential_expired" && record.status !== "credential_revoked") return null;
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return null;
  return {
    status: record.status,
    code: typeof record.code === "number" && Number.isInteger(record.code) ? record.code : 0,
    nextAction: readNextAction(record.nextAction),
    at: record.at,
  };
}
