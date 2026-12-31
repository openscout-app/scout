import type { AgentEndpoint, AgentHarness } from "./actors.js";
import type { MetadataMap, ScoutId } from "./common.js";

export interface RelayReturnAddress {
  actorId: ScoutId;
  handle: string;
  displayName?: string;
  selector?: string;
  defaultSelector?: string;
  conversationId?: ScoutId;
  replyToMessageId?: ScoutId;
  nodeId?: ScoutId;
  projectRoot?: string;
  sessionId?: string;
  metadata?: MetadataMap;
}

export interface RelayAgentCardLifecycle {
  kind: "persistent" | "one_time";
  createdAt?: number;
  createdById?: ScoutId;
  expiresAt?: number;
  maxUses?: number;
  inboxConversationId?: ScoutId;
}

export interface RelayAgentCard {
  id: ScoutId;
  agentId: ScoutId;
  definitionId: ScoutId;
  displayName: string;
  handle: string;
  selector?: string;
  defaultSelector?: string;
  projectName?: string;
  projectRoot: string;
  currentDirectory: string;
  harness: AgentHarness;
  transport: AgentEndpoint["transport"];
  sessionId?: string;
  branch?: string;
  createdAt: number;
  createdById?: ScoutId;
  brokerRegistered: boolean;
  inboxConversationId?: ScoutId;
  lifecycle?: RelayAgentCardLifecycle;
  returnAddress: RelayReturnAddress;
  metadata?: MetadataMap;
}

export function buildRelayReturnAddress(input: RelayReturnAddress): RelayReturnAddress {
  const next: RelayReturnAddress = {
    actorId: input.actorId,
    handle: input.handle.trim(),
  };
  for (const key of [
    "displayName", "selector", "defaultSelector", "conversationId",
    "replyToMessageId", "nodeId", "projectRoot", "sessionId",
  ] as const) {
    const value = input[key]?.trim();
    if (value) next[key] = value;
  }
  if (input.metadata && Object.keys(input.metadata).length > 0) {
    next.metadata = input.metadata;
  }
  return next;
}
