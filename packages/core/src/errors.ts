// @openscout/core — Pure error construction and operator-honest failure mapping.

import type { DispatchError, ErrorCode, SurfaceChoice } from "./types.js";

const RETRYABLE_CODES = new Set<ErrorCode>([
  "session_busy",
  "surface_unavailable",
  "remote_unavailable",
  "activity_unknown",
]);

const POST_WIRE_CODES = new Set<ErrorCode>([
  "uncertain_delivery",
  "turn_failed",
  "cancelled",
]);

export interface FailureOptions {
  readonly message?: string;
  readonly hint?: string;
  readonly nothingSent?: boolean;
  readonly uncertain?: boolean;
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export function makeError(code: ErrorCode, opts: FailureOptions = {}): DispatchError {
  const uncertain = opts.uncertain ?? code === "uncertain_delivery";
  const nothingSent = opts.nothingSent ?? (!uncertain && !POST_WIRE_CODES.has(code));
  const retryable = opts.retryable ?? (!uncertain && RETRYABLE_CODES.has(code));

  return {
    code,
    message: opts.message ?? defaultMessage(code, opts.details),
    hint: opts.hint ?? defaultHint(code, opts.details),
    retryable,
    nothingSent,
    uncertain,
    details: opts.details,
  };
}

export function toDispatchFailure(err: unknown, context?: { readonly postWire?: boolean }): DispatchError {
  if (isDispatchError(err)) {
    return err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (context?.postWire) {
    return makeError("uncertain_delivery", {
      message: `Delivery status is uncertain after crossing the wire: ${msg}`,
      nothingSent: false,
      uncertain: true,
      retryable: false,
    });
  }
  return makeError("internal_error", {
    message: msg,
    nothingSent: true,
    uncertain: false,
    retryable: false,
  });
}

export function isDispatchError(value: unknown): value is DispatchError {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.code === "string"
    && typeof v.message === "string"
    && typeof v.retryable === "boolean"
    && typeof v.nothingSent === "boolean"
    && typeof v.uncertain === "boolean"
  );
}

function defaultMessage(code: ErrorCode, details?: Readonly<Record<string, unknown>>): string {
  switch (code) {
    case "session_not_found":
      return "Session was not found.";
    case "ambiguous_session":
      return "Target matches more than one session, so nothing was sent.";
    case "ambiguous_harness": {
      const list = Array.isArray(details?.harnesses) ? (details.harnesses as string[]).join(", ") : "multiple harnesses";
      return `Session matches multiple harnesses (${list}), so nothing was sent.`;
    }
    case "harness_mismatch": {
      const expected = typeof details?.expectedHarness === "string" ? details.expectedHarness : "another harness";
      const requested = typeof details?.requestedHarness === "string" ? details.requestedHarness : "requested harness";
      return `Session belongs to ${expected}, not ${requested}, so nothing was sent.`;
    }
    case "harness_required":
      return "No harness was specified for this new session, so nothing was sent.";
    case "unsupported_harness":
      return `Harness "${String(details?.harness ?? "unknown")}" has no registered provider or adapter.`;
    case "no_adapter":
      return "No compatible delivery adapter is available for this session and mode.";
    case "surface_unavailable":
      return "The target surface could not be verified or is unavailable, so nothing was sent.";
    case "multiple_surfaces": {
      const surfaces = Array.isArray(details?.surfaces) ? (details.surfaces as SurfaceChoice[]) : [];
      const locs = surfaces.map((s) => `${s.adapterId} (${s.location})`).join(", ");
      return locs
        ? `This session is open on multiple live surfaces (${locs}); pick one explicitly so nothing was sent.`
        : "This session is open on multiple live surfaces; pick one explicitly so nothing was sent.";
    }
    case "live_session_not_attachable": {
      const loc = typeof details?.location === "string" ? ` (${details.location})` : "";
      return `This session is already live in another process${loc} with no structured control channel, so Scout refused to spawn a competing writer.`;
    }
    case "session_busy":
      return "This session is currently busy processing a turn, so nothing was sent.";
    case "session_waiting":
      return "This session is waiting for an answer to a pending prompt or approval gate.";
    case "activity_unknown":
      return "Could not verify whether this live surface is idle or busy, so nothing was sent.";
    case "mode_unsupported":
      return `Delivery mode "${String(details?.mode ?? "unknown")}" is not supported by the selected adapter.`;
    case "policy_denied":
      return "Delivery blocked by session policy.";
    case "gate_not_found":
      return "The requested approval or question gate was not found.";
    case "gate_already_resolved":
      return "This gate has already been resolved.";
    case "identity_conflict":
      return "The harness reported a native session ID already owned by another Scout session.";
    case "turn_failed":
      return "The message was delivered, but the harness reported an error during the turn.";
    case "cancelled":
      return "The turn was cancelled.";
    case "uncertain_delivery":
      return "Input crossed the wire without confirmation; check the session before retrying.";
    case "remote_unavailable":
      return "Remote peer is unreachable.";
    case "remote_rejected":
      return "Remote peer rejected the request.";
    case "invalid_request":
      return "The request is invalid.";
    case "internal_error":
      return "An unexpected internal error occurred.";
  }
}

function defaultHint(code: ErrorCode, details?: Readonly<Record<string, unknown>>): string | undefined {
  switch (code) {
    case "ambiguous_harness":
      return "Pass an explicit harness name or the canonical Scout session ID.";
    case "harness_mismatch":
      return typeof details?.expectedHarness === "string"
        ? `Retry with harness "${details.expectedHarness}" or omit the harness override.`
        : "Retry with the session's actual harness.";
    case "harness_required":
      return "Specify `harness` in the request or configure a default harness on the runtime.";
    case "multiple_surfaces":
      return "Pass `surface: { adapterId, location }` from the choices in `details.surfaces`.";
    case "live_session_not_attachable":
      return "Attach a structured channel, close the external session before resuming, or fork into a new session with mode \"fork\".";
    case "session_busy":
      return "Retry with mode \"steer\", \"queue\", or \"fork\", or wait until the active turn finishes.";
    case "session_waiting":
      return "Answer the pending gate via control(action=\"answer\") or POST /v2/gates/:id/answer.";
    case "activity_unknown":
      return "Inspect the surface or use mode \"draft\" / \"fork\" instead of \"submit\".";
    case "uncertain_delivery":
      return "Inspect the session transcript before retrying to avoid sending a duplicate prompt.";
    default:
      return undefined;
  }
}
