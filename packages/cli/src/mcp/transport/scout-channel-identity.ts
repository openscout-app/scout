import { homedir } from "node:os";
import { basename, resolve } from "node:path";

import {
  normalizeAgentSelectorSegment,
  type AgentCapability,
  type AgentDefinition,
} from "@openscout/protocol";

/**
 * The folder a Claude channel speaks for. Claude Code names the session's
 * folder in CLAUDE_PROJECT_DIR and starts the channel there (PWD). A host that
 * launches every channel from one place (the desktop app sets
 * OPENSCOUT_SETUP_CWD to the home folder) would otherwise give every session
 * that one folder, so the session's own folder comes first.
 */
export function resolveScoutChannelDirectory(
  env: NodeJS.ProcessEnv,
  fallbackDirectory: string,
): string {
  const candidates = [env.CLAUDE_PROJECT_DIR, env.PWD, env.OPENSCOUT_SETUP_CWD];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return resolve(trimmed);
  }
  return resolve(fallbackDirectory || process.cwd());
}

export function resolveScoutChannelSessionId(env: NodeJS.ProcessEnv): string | null {
  return env.CLAUDE_CODE_SESSION_ID?.trim()
    || env.CLAUDE_SESSION_ID?.trim()
    || env.CLAUDE_CODE_REMOTE_SESSION_ID?.trim()
    || null;
}

export type ScoutChannelIdentity = {
  /** The address this session sends as and receives at. Never the operator's. */
  agentId: string;
  /**
   * The project card this session also answers for, shared with other
   * sessions in the same project. Null when the project card would be the
   * operator's address (the home folder) or no session card was made.
   */
  sharedAgentId: string | null;
  /** The card to register for agentId, or null when agentId is configured elsewhere. */
  card: ScoutChannelCard | null;
  currentDirectory: string;
  projectRoot: string;
  sessionId: string | null;
};

export type ScoutChannelCard = {
  id: string;
  definitionId: string;
  selector: string;
  defaultSelector: string;
  nodeQualifier?: string;
  workspaceQualifier?: string;
  branch?: string | null;
};

export type ScoutChannelIdentityDeps = {
  resolveSenderId: (currentDirectory: string, env: NodeJS.ProcessEnv) => Promise<string>;
  findProjectRoot: (currentDirectory: string) => Promise<string | null>;
  buildInstance: (definitionId: string, projectRoot: string) => {
    id: string;
    selector: string;
    defaultSelector: string;
    nodeQualifier?: string;
    workspaceQualifier?: string;
    branch?: string | null;
  };
  operatorName: () => string;
  homeDirectory?: string;
};

const SESSION_SUFFIX_LENGTH = 8;

function sessionSuffix(sessionId: string): string {
  return sessionId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, SESSION_SUFFIX_LENGTH);
}

function isOperatorAddress(agentId: string, operatorName: string): boolean {
  const operator = normalizeAgentSelectorSegment(operatorName);
  if (!operator) return false;
  const definition = normalizeAgentSelectorSegment(agentId.split(".")[0] ?? "");
  return agentId === operatorName || definition === operator;
}

/**
 * Give a Claude channel session an address of its own.
 *
 * OPENSCOUT_AGENT still names the address outright. Otherwise a session with
 * a Claude session id gets a card made from its project folder and the start
 * of its session id, so several sessions in one folder stay apart. The
 * project's shared card is kept as a second address unless it would be the
 * operator's, which a channel must never answer for.
 */
export async function resolveScoutChannelIdentity(
  input: { currentDirectory: string; env: NodeJS.ProcessEnv },
  deps: ScoutChannelIdentityDeps,
): Promise<ScoutChannelIdentity> {
  const { currentDirectory, env } = input;
  const home = resolve(deps.homeDirectory ?? homedir());
  const sessionId = resolveScoutChannelSessionId(env);

  const foundRoot = await deps.findProjectRoot(currentDirectory);
  // The Scout home folder holds settings that look like a project config, so
  // the home folder can pass for the project of every folder under it. A
  // session in a folder below home names itself after that folder instead.
  const projectRoot = !foundRoot || (resolve(foundRoot) === home && currentDirectory !== home)
    ? currentDirectory
    : resolve(foundRoot);

  const configured = env.OPENSCOUT_AGENT?.trim();
  if (configured) {
    return { agentId: configured, sharedAgentId: null, card: null, currentDirectory, projectRoot, sessionId };
  }

  const resolvedShared = await deps.resolveSenderId(currentDirectory, env);
  const operatorName = deps.operatorName();
  const sharedAgentId = isOperatorAddress(resolvedShared, operatorName) ? null : resolvedShared;

  const folderSlug = normalizeAgentSelectorSegment(basename(projectRoot)) || "claude";
  const suffix = sessionId ? sessionSuffix(sessionId) : "";
  if (!suffix && sharedAgentId) {
    return { agentId: sharedAgentId, sharedAgentId: null, card: null, currentDirectory, projectRoot, sessionId };
  }

  // A folder named like the operator still needs a suffix to stay apart.
  const definitionId = suffix
    ? `${folderSlug}-${suffix}`
    : `${folderSlug}-channel-${process.pid}`;
  const instance = deps.buildInstance(definitionId, projectRoot);
  return {
    agentId: instance.id,
    sharedAgentId: sharedAgentId && sharedAgentId !== instance.id ? sharedAgentId : null,
    card: {
      definitionId,
      id: instance.id,
      selector: instance.selector,
      defaultSelector: instance.defaultSelector,
      nodeQualifier: instance.nodeQualifier,
      workspaceQualifier: instance.workspaceQualifier,
      branch: instance.branch,
    },
    currentDirectory,
    projectRoot,
    sessionId,
  };
}

const CHANNEL_CARD_CAPABILITIES: AgentCapability[] = ["chat", "deliver"];
const CHANNEL_CARD_LABELS = ["claude-channel", "session", "agent"];

/** The actor and agent records that make a session card routable. */
export function buildScoutChannelCardRecords(input: {
  identity: ScoutChannelIdentity;
  card: ScoutChannelCard;
  nodeId: string;
}): { actor: Record<string, unknown>; agent: AgentDefinition } {
  const { identity, card, nodeId } = input;
  const project = basename(identity.projectRoot);
  const suffix = identity.sessionId ? sessionSuffix(identity.sessionId) : "";
  const displayName = suffix ? `${project} (Claude ${suffix})` : `${project} (Claude)`;
  const metadata = {
    source: "scout-channel",
    project,
    projectRoot: identity.projectRoot,
    cwd: identity.currentDirectory,
    sessionId: identity.sessionId ?? undefined,
    sharedAgentId: identity.sharedAgentId ?? undefined,
    definitionId: card.definitionId,
    selector: card.selector,
    defaultSelector: card.defaultSelector,
    nodeQualifier: card.nodeQualifier,
    workspaceQualifier: card.workspaceQualifier,
    branch: card.branch ?? undefined,
  };
  return {
    actor: {
      id: card.id,
      kind: "agent",
      displayName,
      handle: card.definitionId,
      labels: CHANNEL_CARD_LABELS,
      metadata,
    },
    agent: {
      id: card.id,
      kind: "agent",
      definitionId: card.definitionId,
      nodeQualifier: card.nodeQualifier,
      workspaceQualifier: card.workspaceQualifier,
      selector: card.selector,
      defaultSelector: card.defaultSelector,
      displayName,
      handle: card.definitionId,
      labels: CHANNEL_CARD_LABELS,
      metadata: {
        ...metadata,
        summary: `Claude session in ${project}, reached through its Scout channel.`,
        role: "Agent",
      },
      agentClass: "general",
      capabilities: CHANNEL_CARD_CAPABILITIES,
      // The card is this live session. Nothing can start it again.
      wakePolicy: "manual",
      homeNodeId: nodeId,
      authorityNodeId: nodeId,
      advertiseScope: "local",
    },
  };
}
