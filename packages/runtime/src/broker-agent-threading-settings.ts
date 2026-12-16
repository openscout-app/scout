import {
  AGENT_THREADING_METADATA_KEY,
  parseAgentThreading,
  resolveAgentThreading,
  type AgentThreading,
  type ConversationDefinition,
} from "@openscout/protocol";

/** Where a threading value is set: the agent's default, or the operator's DM with it. */
export type AgentThreadingScope = "agent" | "dm";

export type AgentThreadingView = {
  agentId: string;
  agent: AgentThreading | null;
  dm: { conversationId: string; threading: AgentThreading | null };
  effective: { threading: AgentThreading; source: "conversation" | "agent" | "default" };
};

export type AgentThreadingChange = AgentThreadingView & {
  scope: AgentThreadingScope;
  previous: AgentThreading | null;
  next: AgentThreading | null;
  changed: boolean;
  dryRun: boolean;
};

export type AgentThreadingSettingsDeps = {
  /** An agent id, handle or `@selector`, to the agent id; undefined when unknown or ambiguous. */
  resolveAgentId: (label: string) => string | undefined;
  ensureOperatorDirectConversation: (agentId: string) => Promise<ConversationDefinition>;
  readAgentThreading: (agentId: string) => Promise<AgentThreading | undefined>;
  setAgentThreading: (agentId: string, value: AgentThreading | null, options: { dryRun?: boolean }) => Promise<{ previous: AgentThreading | null; next: AgentThreading | null; changed: boolean } | null>;
  setConversationThreading: (conversationId: string, value: AgentThreading | null, options: { dryRun?: boolean }) => Promise<{ previous: string | null; next: string | null; changed: boolean } | null>;
};

function view(agentId: string, agentValue: AgentThreading | undefined | null, dm: ConversationDefinition, dmValue?: AgentThreading | null): AgentThreadingView {
  const dmThreading = dmValue !== undefined ? dmValue : parseAgentThreading(dm.metadata?.[AGENT_THREADING_METADATA_KEY]) ?? null;
  const resolved = resolveAgentThreading({
    conversation: { metadata: dmThreading ? { [AGENT_THREADING_METADATA_KEY]: dmThreading } : {} },
    agent: { metadata: agentValue ? { [AGENT_THREADING_METADATA_KEY]: agentValue } : {} },
  });
  return {
    agentId,
    agent: agentValue ?? null,
    dm: { conversationId: dm.id, threading: dmThreading },
    effective: { threading: resolved.value, source: resolved.source },
  };
}

export class UnknownAgentThreadingTargetError extends Error {}

/** Read the threading values for an agent: its default, the operator DM's, and which one wins. */
function resolveAgent(label: string, deps: AgentThreadingSettingsDeps): string {
  const agentId = deps.resolveAgentId(label.trim());
  if (!agentId) throw new UnknownAgentThreadingTargetError(`unknown agent ${label}; \`scout who\` lists agents`);
  return agentId;
}

export async function readAgentThreadingSettings(label: string, deps: AgentThreadingSettingsDeps): Promise<AgentThreadingView> {
  const agentId = resolveAgent(label, deps);
  const dm = await deps.ensureOperatorDirectConversation(agentId);
  return view(agentId, await deps.readAgentThreading(agentId), dm);
}

/**
 * Set or clear (`null`) threading for an agent or its operator DM. A dry run
 * reports the change and the value that would win, and writes nothing.
 */
export async function setAgentThreadingSettings(
  label: string,
  input: { threading: unknown; scope?: unknown; dryRun?: boolean },
  deps: AgentThreadingSettingsDeps,
): Promise<AgentThreadingChange> {
  const scope = input.scope ?? "agent";
  if (scope !== "agent" && scope !== "dm") throw new Error("scope must be \"agent\" or \"dm\"");
  const value = input.threading === null ? null : parseAgentThreading(input.threading);
  if (value === undefined) throw new Error("threading must be \"fork\", \"off\" or null");
  const agentId = resolveAgent(label, deps);
  const dryRun = input.dryRun === true;
  const dm = await deps.ensureOperatorDirectConversation(agentId);
  let agentValue = await deps.readAgentThreading(agentId) ?? null;
  let dmValue: AgentThreading | null | undefined;
  let change: { previous: AgentThreading | null; next: AgentThreading | null; changed: boolean };
  if (scope === "agent") {
    const result = await deps.setAgentThreading(agentId, value, { dryRun });
    if (!result) throw new UnknownAgentThreadingTargetError(`${agentId} is not a configured local agent; set threading on its DM with scope "dm"`);
    change = result;
    agentValue = result.next;
  } else {
    const result = await deps.setConversationThreading(dm.id, value, { dryRun });
    if (!result) throw new UnknownAgentThreadingTargetError(`no DM with ${agentId}`);
    change = { previous: parseAgentThreading(result.previous) ?? null, next: parseAgentThreading(result.next) ?? null, changed: result.changed };
    dmValue = change.next;
  }
  return { ...view(agentId, agentValue, dm, dmValue), scope, ...change, dryRun };
}
