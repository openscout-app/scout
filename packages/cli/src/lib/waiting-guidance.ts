import { flightPermissionRefusals, flightPermissionRequest, flightSettlesAsk, flightWaitingOn, type FlightPermissionRequest } from "@openscout/protocol";

import type { ScoutFlightRecord } from "./core/broker/transport.ts";

/** Only a settled, successful wait can drop its follow-up instructions. */
export function completedWaitAnswer(result: {
  flight: ScoutFlightRecord | null;
  output: string | null;
  error: string | null;
  pendingPermission?: FlightPermissionRequest;
  timedOut: boolean;
}): string | undefined {
  if (result.flight?.state !== "completed" || !flightSettlesAsk(result.flight)
    || !result.output?.trim() || result.error || result.pendingPermission || result.timedOut) return undefined;
  const refusals = refusalDetailLines(result.flight);
  return refusals.length ? [result.output, refusals.join("\n")].join("\n\n") : result.output;
}

/** The scopes `scout permissions decide` sends. A rule for every project is written in Scout, not here. */
export const CLI_PERMISSION_DECISIONS = ["once", "project", "deny"] as const;
export type CliPermissionDecision = typeof CLI_PERMISSION_DECISIONS[number];

function shellArg(value: string): string {
  return /^[\w.:@%+=,/-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** The exact command that answers this prompt, or null when no CLI scope fits what the harness offers. */
export function permissionDecideCommand(
  request: { requestId: string; version?: string; decisions?: readonly string[] },
): string | null {
  const offered = CLI_PERMISSION_DECISIONS.filter((decision) => !request.decisions || request.decisions.includes(decision));
  if (!offered.length) return null;
  return [
    "scout permissions decide", shellArg(request.requestId),
    ...(request.version ? ["--version", shellArg(request.version)] : []),
    "--decision", offered.length === 1 ? offered[0] : `<${offered.join("|")}>`,
  ].join(" ");
}

/** What the operator does about a harness prompt. Agents pass this on; they cannot do it. */
export function permissionNextStep(
  request: { requestId: string; version?: string; decisions?: readonly string[]; summary?: string; auth?: boolean; actionUrl?: string | null },
): string {
  const about = request.summary ? ` (${request.summary})` : "";
  const command = permissionDecideCommand(request);
  const how = `in Scout${command ? `, or on the session's machine with \`${command}\`` : ""}`;
  if (!request.auth) return `Only the operator can answer permission request ${request.requestId}${about}: ${how}.`;
  const signIn = request.actionUrl ? `sign in at ${request.actionUrl}` : "finish the sign-in it starts";
  return `Sign-in needed. Only the operator can allow request ${request.requestId}${about}: ${how}. Then they ${signIn}.`;
}

/** The calls the agent was refused while it worked, for whoever sent the work. Empty when there were none. */
export function refusalDetailLines(flight: ScoutFlightRecord): string[] {
  return flightPermissionRefusals(flight).map((entry) =>
    `Refused call: ${entry.tool}${entry.count > 1 ? ` (${entry.count} times)` : ""}. ${entry.reason}`);
}

/** The lines that say what holds a waiting flight. Empty for any other flight. */
export function waitingDetailLines(flight: ScoutFlightRecord): string[] {
  if (flight.state !== "waiting") return [];
  const waitingOn = flight.waitingOn ?? flightWaitingOn(flight);
  const permission = flightPermissionRequest(flight);
  const actionUrl = waitingOn?.actionUrl ?? permission?.actionUrl;
  return [
    ...(waitingOn ? [`Waiting on: ${waitingOn.kind}${waitingOn.requestRef ? ` (${waitingOn.requestRef})` : ""} — ${waitingOn.summary}`] : []),
    ...(permission ? [[
      `Permission request: ${permission.requestId}`,
      ...(permission.version ? [`version ${permission.version}`] : []),
      ...(permission.decisions ? [`offers ${permission.decisions.join(", ")}`] : []),
    ].join(" · ")] : []),
    ...(actionUrl ? [`Action URL: ${actionUrl}`] : []),
  ];
}

/** The one step that unblocks a waiting flight, as sentences a caller can follow with its own wait command. */
export function waitingNextStep(flight: ScoutFlightRecord): string {
  const permission: FlightPermissionRequest | undefined = flightPermissionRequest(flight);
  if (permission) return permissionNextStep(permission);
  const waitingOn = flight.waitingOn ?? flightWaitingOn(flight);
  if (!waitingOn) return "The flight is waiting. Unblock it.";
  // The agent ended its turn to wait for this answer, so a follow-up starts the next one.
  const answer = (text: string) => waitingOn.replyMessageId
    ? ` with \`scout ask --ref ${shellArg(flight.invocationId)} "${text}"\`` : "";
  if (waitingOn.kind === "auth") {
    return `Sign-in needed (${waitingOn.summary}). Ask the operator to sign in${waitingOn.actionUrl ? ` at ${waitingOn.actionUrl}` : ""}${
      waitingOn.replyMessageId ? `, then tell the agent${answer("Signed in")}` : ""}.`;
  }
  if (waitingOn.kind === "permission") {
    return `Only the operator can answer permission${waitingOn.requestRef ? ` request ${waitingOn.requestRef}` : ""} (${waitingOn.summary}): in Scout.`;
  }
  return waitingOn.kind === "review"
    ? `The agent waits for a review (${waitingOn.summary}). Give it${answer("<verdict>")}.`
    : `The agent waits for an answer (${waitingOn.summary}). Send it${answer("<answer>")}.`;
}
