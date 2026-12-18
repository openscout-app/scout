import type { MetadataMap, ScoutId } from "./common.js";

/**
 * How top-level messages to a persistent agent are handled.
 *
 * - `off`: one continuous session; every message goes to it.
 * - `fork`: each top-level message opens a thread whose session is forked
 *   from the agent's current (parent) session.
 */
export type AgentThreading = "off" | "fork";

export const AGENT_THREADING_VALUES: readonly AgentThreading[] = ["off", "fork"];

/** Metadata key on a conversation or agent record that holds the setting. */
export const AGENT_THREADING_METADATA_KEY = "threading";

/** Metadata key on a thread conversation that pins its fork. */
export const AGENT_THREAD_METADATA_KEY = "agentThread";

export function parseAgentThreading(value: unknown): AgentThreading | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (AGENT_THREADING_VALUES as readonly string[]).includes(normalized)
    ? normalized as AgentThreading
    : undefined;
}

export type AgentThreadingSource = "conversation" | "agent" | "default";

export interface ResolvedAgentThreading {
  value: AgentThreading;
  source: AgentThreadingSource;
}

/**
 * The conversation's setting wins, then the agent's, then `off`.
 * An unreadable value at one level is ignored, not treated as `off`.
 */
export function resolveAgentThreading(input: {
  conversation?: { metadata?: MetadataMap } | null;
  agent?: { metadata?: MetadataMap } | null;
}): ResolvedAgentThreading {
  const fromConversation = parseAgentThreading(input.conversation?.metadata?.[AGENT_THREADING_METADATA_KEY]);
  if (fromConversation) return { value: fromConversation, source: "conversation" };
  const fromAgent = parseAgentThreading(input.agent?.metadata?.[AGENT_THREADING_METADATA_KEY]);
  if (fromAgent) return { value: fromAgent, source: "agent" };
  return { value: "off", source: "default" };
}

/**
 * What a thread conversation pins about its fork. The parent session is
 * fixed when the thread opens, so later replies continue the same fork even
 * after the agent's parent session moves on.
 */
export interface AgentThreadPin {
  agentId: ScoutId;
  /** Native harness session id of the parent the thread forked from. */
  parentSessionId: string;
  harness: "claude";
  /** Key that selects this thread's fork; equal to the thread conversation id. */
  forkKey: string;
  /** The DM the thread belongs to. */
  parentConversationId: ScoutId;
  openedAt: number;
}

export function readAgentThreadPin(metadata: MetadataMap | undefined): AgentThreadPin | undefined {
  const raw = metadata?.[AGENT_THREAD_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const text = (key: string) => typeof record[key] === "string" && (record[key] as string).trim()
    ? (record[key] as string).trim()
    : undefined;
  const agentId = text("agentId");
  const parentSessionId = text("parentSessionId");
  const forkKey = text("forkKey");
  const parentConversationId = text("parentConversationId");
  if (!agentId || !parentSessionId || !forkKey || !parentConversationId || record.harness !== "claude") return undefined;
  const openedAt = typeof record.openedAt === "number" && Number.isFinite(record.openedAt) ? record.openedAt : 0;
  return { agentId, parentSessionId, harness: "claude", forkKey, parentConversationId, openedAt };
}
