/**
 * What a Scout Computer lease row means, in one place.
 *
 * The host keeps the consent a lease once had after the lease ends: a stopped
 * lease still says `consent: "active"`. So an ending is read first, and consent
 * is read only on a lease that has not ended. The runtime, the CLI and the MCP
 * tools all read a lease through here, so none of them can answer differently.
 */

/** How a lease ended, as the host recorded it. Every field is the host's own. */
export type ComputerLeaseEnding = {
  status?: string;
  consent?: string;
  /** Why it ended, such as `operator_stop` or `consent_refused`. Older hosts do not send it. */
  endReason?: string;
  outcome?: string;
  summary?: string;
  releasedAt?: string;
};

export type ComputerLeaseEndCode = "lease_refused" | "lease_stopped" | "lease_ended";

export type ComputerLeaseReading =
  /** The operator's answer is yes and the lease has not ended. The only usable state. */
  | { state: "live" }
  /** The operator has not answered. The only state worth waiting on. */
  | { state: "pending" }
  | { state: "ended"; code: ComputerLeaseEndCode; detail: string; next: string; ending: ComputerLeaseEnding }
  /** The host said something this version does not know. Not usable, and not known to be over. */
  | { state: "unclear"; detail: string };

const ENDED_STATUSES = new Set(["done", "failed", "cancelled", "expired", "released", "refused", "stopped", "ended"]);
const ENDED_CONSENTS = new Set(["refused", "expired", "withdrawn"]);

const NEXT_OPERATOR_DECIDED = "The operator decided this. Do not ask for it again or work around it unless they ask for the task.";
const NEXT_UNANSWERED = "The request closed without an answer. Tell the operator, and leave the next step to them.";
const NEXT_RELEASED = "The run on this lease is finished. There is nothing left to wait for.";
const NEXT_BEGIN = "Begin a new lease if the work still needs one.";
const NEXT_JOIN = "Check the screen with the agent that opened it before joining again.";
const NEXT_UNKNOWN = "Find out why the lease ended before beginning another; the operator may have ended it.";

/** The host's end reasons. `code` defaults to lease_ended. */
const END_REASONS: Readonly<Record<string, { detail: string; next: string; code?: ComputerLeaseEndCode }>> = {
  consent_refused: { code: "lease_refused", detail: "The operator refused this lease.", next: NEXT_OPERATOR_DECIDED },
  operator_stop: { code: "lease_stopped", detail: "The operator stopped this lease.", next: NEXT_OPERATOR_DECIDED },
  allowance_removed: { detail: "The operator removed the allowance this lease started from.", next: NEXT_OPERATOR_DECIDED },
  consent_expired: { detail: "The operator did not answer the request for this lease in time.", next: NEXT_UNANSWERED },
  released: { detail: "This lease was released.", next: NEXT_RELEASED },
  idle: { detail: "This lease was idle too long.", next: NEXT_BEGIN },
  max_duration: { detail: "This lease reached its maximum duration.", next: NEXT_BEGIN },
  disconnected: { detail: "The connection that began this lease closed.", next: NEXT_BEGIN },
  agent_restart: { detail: "Scout Computer restarted, which ended this lease.", next: NEXT_BEGIN },
  presence_unavailable: { detail: "The supervision display could not be shown, so this lease ended.", next: NEXT_BEGIN },
  join_screen_not_open: { detail: "The screen this lease asked to join is not open.", next: NEXT_JOIN },
  join_role_not_allowed: { detail: "The screen this lease asked to join does not allow that role.", next: NEXT_JOIN },
  join_member_limit: { detail: "The screen this lease asked to join is full.", next: NEXT_JOIN },
};

const word = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The code, the plain words and the next step for a lease that ended. */
export function describeComputerLeaseEnding(ending: ComputerLeaseEnding): Extract<ComputerLeaseReading, { state: "ended" }> {
  const known = ending.endReason && Object.hasOwn(END_REASONS, ending.endReason) ? END_REASONS[ending.endReason] : undefined;
  if (known) return { state: "ended", code: known.code ?? "lease_ended", detail: known.detail, next: known.next, ending };
  if (!ending.endReason) {
    // A host that sends no reason: its status and consent words are all there is.
    if (ending.consent === "refused" || ending.status === "refused") return { ...describeComputerLeaseEnding({ endReason: "consent_refused" }), ending };
    if (ending.status === "stopped") return { ...describeComputerLeaseEnding({ endReason: "operator_stop" }), ending };
    if (ending.consent === "expired") return { ...describeComputerLeaseEnding({ endReason: "consent_expired" }), ending };
  }
  const why = ending.endReason?.replaceAll("_", " ");
  return {
    state: "ended",
    code: "lease_ended",
    detail: why
      ? `This lease ended: ${why}.`
      : `This lease ended${ending.status ? ` (${ending.status})` : ""}, and the host gave no reason.`,
    next: NEXT_UNKNOWN,
    ending,
  };
}

/** Reads one lease row. An ending wins over everything else the row says. */
export function readComputerLease(row: unknown): ComputerLeaseReading {
  const raw = row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : {};
  const status = word(raw.status);
  const consent = word(raw.consent);
  const endReason = word(raw.endReason);
  const outcome = word(raw.outcome);
  const summary = word(raw.summary);
  const releasedAt = word(raw.releasedAt);
  if (endReason || releasedAt || outcome || (status && ENDED_STATUSES.has(status)) || (consent && ENDED_CONSENTS.has(consent))) {
    return describeComputerLeaseEnding({
      ...(status ? { status } : {}),
      ...(consent ? { consent } : {}),
      ...(endReason ? { endReason } : {}),
      ...(outcome ? { outcome } : {}),
      ...(summary ? { summary } : {}),
      ...(releasedAt ? { releasedAt } : {}),
    });
  }
  if (consent === "pending" || status === "pending") return { state: "pending" };
  if (status === "driving" && (consent === undefined || consent === "active")) return { state: "live" };
  return { state: "unclear", detail: `The host reported a lease state this version does not know (${status ?? "no status"}, consent ${consent ?? "not given"}).` };
}
