import type { InvocationRequest, ScoutReplyContext } from "@openscout/protocol";

/**
 * The runtime installs one issuer at startup; prompt and reply-context builders
 * attach its credential to a dispatched turn. With none installed (tests,
 * embedded use) turns carry no credential.
 */
export type TurnCredentialIssuer = (invocation: InvocationRequest) => NonNullable<ScoutReplyContext["turn"]> | undefined;
let installedIssuer: TurnCredentialIssuer | undefined;

export function installTurnCredentialIssuer(issuer: TurnCredentialIssuer | undefined): void {
  installedIssuer = issuer;
}

export function turnCredentialForInvocation(invocation: InvocationRequest): ScoutReplyContext["turn"] {
  try { return installedIssuer?.(invocation); } catch { return undefined; }
}
