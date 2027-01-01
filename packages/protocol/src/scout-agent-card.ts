import { buildRelayReturnAddress, type RelayAgentCard, type RelayAgentCardLifecycle, type RelayReturnAddress } from "./relay-agent-card.js";
import type { AgentExposurePolicy } from "./a2a-exposure.js";

export interface ScoutAgentProvider {
  organization?: string;
  url?: string;
}

export interface ScoutAgentSkill {
  id?: string;
  name: string;
  description?: string;
  tags?: string[];
  examples?: string[];
}

export interface ScoutSupportedInterface {
  protocol: string;
  transport?: string;
  url?: string;
  description?: string;
}

export interface ScoutSecurityScheme {
  type: string;
  description?: string;
  name?: string;
  in?: string;
  scheme?: string;
  bearerFormat?: string;
  openIdConnectUrl?: string;
}

export interface ScoutReturnAddress extends RelayReturnAddress {
  /** Copyable `sess.<token>@<host>` for the exact session replies should continue. */
  sessionAddress?: string;
}

export interface ScoutAgentCardLifecycle extends RelayAgentCardLifecycle {}

/**
 * Scout's local discovery and routing card for one addressable agent target.
 *
 * This is intentionally not the A2A wire-level `AgentCard`, but it overlaps
 * with A2A on discovery-oriented fields such as provider, skills, interfaces,
 * and security hints so Scout can project cleanly to adjacent protocols later.
 */
export interface ScoutAgentCard extends RelayAgentCard {
  description?: string;
  provider?: ScoutAgentProvider;
  version?: string;
  documentationUrl?: string;
  skills?: ScoutAgentSkill[];
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  supportedInterfaces?: ScoutSupportedInterface[];
  securitySchemes?: Record<string, ScoutSecurityScheme>;
  securityRequirements?: string[][];
  /** Immutable workload identifier (`wl_...`) when published across scopes. */
  workloadId?: string;
  /** Optional exposure scope and posture policy. Absent implies host-local `machine` scope. */
  exposure?: AgentExposurePolicy;
  lifecycle?: ScoutAgentCardLifecycle;
  returnAddress: ScoutReturnAddress;
}

export function buildScoutReturnAddress(input: ScoutReturnAddress): ScoutReturnAddress {
  const next: ScoutReturnAddress = buildRelayReturnAddress(input);
  const address = input.sessionAddress?.trim();
  if (address) next.sessionAddress = address;
  return next;
}
