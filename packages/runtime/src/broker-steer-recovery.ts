import { flightPermissionRequest, type FlightPermissionRequest, type FlightRecord } from "@openscout/protocol";

/** What the sender can do when a turn takes no input. Commands carry a `<message>` to fill in. */
export type SteerRecovery = {
  /** The harness prompt that holds the turn. Only the operator can answer it, and the turn moves when they do. */
  pendingPermission?: FlightPermissionRequest;
  /** Runs the message as its own task when this turn ends. */
  queue: string;
  /** Stops this turn, then sends the message to a fresh session that knows only how this task ended. */
  replace: [cancel: string, resume: string];
};

export function steerRecovery(flight: FlightRecord): SteerRecovery {
  const pendingPermission = flightPermissionRequest(flight);
  return {
    ...(pendingPermission ? { pendingPermission } : {}),
    queue: `scout ask --to ${flight.targetAgentId} "<message>"`,
    replace: [`scout flight cancel ${flight.id}`, `scout ask --continue ${flight.invocationId} "<message>"`],
  };
}

/** Names the prompt a turn is held on, for a sender whose message cannot reach that turn. */
export function heldTurnText(request: FlightPermissionRequest): string {
  const signIn = request.auth ? ` It starts a sign-in${request.actionUrl ? ` at ${request.actionUrl}` : ""}.` : "";
  return `The turn is held on permission request ${request.requestId}${request.summary ? ` (${request.summary})` : ""}, which only the operator can answer.${signIn}`;
}

/** A refusal of mid-turn input as one message: why, what holds the turn, and the two ways on. */
export function steerRefusalText(reason: string, recovery: SteerRecovery): string {
  return [
    reason,
    ...(recovery.pendingPermission ? [heldTurnText(recovery.pendingPermission)] : []),
    `To run it next as its own task: \`${recovery.queue}\`.`,
    `To change course now: \`${recovery.replace[0]}\`, then \`${recovery.replace[1]}\`. That starts a fresh session, so say what is still to do.`,
  ].join(" ");
}
