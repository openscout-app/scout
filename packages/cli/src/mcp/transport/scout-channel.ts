import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import { loadScoutBrokerContext, type ScoutBrokerContext } from "../../lib/core/broker/transport.ts";
import {
  replyToScoutMessage,
  sendScoutMessage,
  sendScoutMessageToAgentIds,
  askScoutAgentById,
} from "../../lib/core/broker/service.ts";
import { resolveBrokerRequestSocketPath } from "../../lib/core/broker/request.ts";
import { resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import {
  openScoutBrokerEventStream,
  requestScoutBrokerJson,
  ScoutBrokerHttpError,
} from "@openscout/runtime/client";
import { SCOUT_APP_VERSION } from "../../lib/shared/product.ts";
import {
  SCOUT_CHANNEL_MCP_TOOL_ALIASES,
  isInboxClaimableDeliveryStatus,
  resolveCanonicalMcpToolName,
  type AgentEndpoint,
  type InboxItem,
  type MessageRecord,
} from "@openscout/protocol";
import {
  findClaudeChannelHost,
  serveClaudeChannelSocket,
  type ClaudeChannelHost,
  type ClaudeChannelSocketServer,
} from "@openscout/runtime/harnesses";
import { findNearestProjectRoot, buildRelayAgentInstance } from "@openscout/runtime/setup";
import { resolveOperatorName } from "@openscout/runtime/config";
import { waitForStdioServerClosure } from "./stdio-server-lifecycle.ts";
import {
  buildScoutChannelCardRecords,
  resolveScoutChannelIdentity,
  type ScoutChannelIdentity,
} from "./scout-channel-identity.ts";

type InboxStreamEvent = {
  item?: InboxItem;
  items?: InboxItem[];
};

const scoutChannelStartedAt = Date.now();

async function resolveChannelIdentity(
  currentDirectory: string,
  env: NodeJS.ProcessEnv,
): Promise<ScoutChannelIdentity> {
  return resolveScoutChannelIdentity({ currentDirectory, env }, {
    resolveSenderId: (directory, senderEnv) => resolveScoutSenderId(undefined, directory, senderEnv),
    findProjectRoot: findNearestProjectRoot,
    buildInstance: buildRelayAgentInstance,
    operatorName: resolveOperatorName,
  });
}

/** Register the session's own card so other agents can find and reach it. */
async function registerScoutChannelCard(
  broker: ScoutBrokerContext,
  identity: ScoutChannelIdentity,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!identity.card) return;
  const records = buildScoutChannelCardRecords({ identity, card: identity.card, nodeId: broker.node.id });
  await postBrokerJson(broker, "/v1/actors", records.actor, env);
  await postBrokerJson(broker, "/v1/agents", records.agent, env);
}

function startBrokerSubscription(
  broker: ScoutBrokerContext,
  agentId: string,
  onMessage: (message: MessageRecord) => Promise<boolean> | boolean,
  signal: AbortSignal,
  ownAgentId: string = agentId,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const connect = async () => {
    while (!signal.aborted) {
      let stream: Awaited<ReturnType<typeof openScoutBrokerEventStream>> | null = null;
      try {
        const streamPath = `/v1/inbox/stream?${new URLSearchParams({ targetId: agentId }).toString()}`;
        stream = await openScoutBrokerEventStream(broker.baseUrl, streamPath, {
          headers: { accept: "text/event-stream" },
          signal,
          socketPath: resolveBrokerRequestSocketPath(broker.baseUrl, env),
          env,
        });
        if (!stream.ok || !stream.body) {
          stream.close();
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }

        const reader = stream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let delimiterIndex: number;
          while ((delimiterIndex = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, delimiterIndex).trim();
            buffer = buffer.slice(delimiterIndex + 2);
            if (!block) continue;

            let eventName = "";
            const dataLines: string[] = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("event:"))
                eventName = line.slice("event:".length).trim();
              if (line.startsWith("data:"))
                dataLines.push(line.slice("data:".length).trim());
            }

            if (!["snapshot", "inbox.item", "inbox.item.updated"].includes(eventName) || dataLines.length === 0)
              continue;

            let event: InboxStreamEvent | InboxItem;
            try {
              event = JSON.parse(dataLines.join("\n")) as InboxStreamEvent | InboxItem;
            } catch {
              continue;
            }

            const items = eventName === "snapshot"
              ? ((event as InboxStreamEvent).items ?? [])
              : [("item" in (event as InboxStreamEvent) ? (event as InboxStreamEvent).item : event as InboxItem)]
                .filter((item): item is InboxItem => Boolean(item));

            for (const item of items) {
              if (!isInboxClaimableDeliveryStatus(item.status)) {
                continue;
              }
              if (!item.message || item.message.actorId === agentId || item.message.actorId === ownAgentId) {
                continue;
              }
              const claim = await claimInboxItem(broker, {
                itemId: item.id,
                targetId: agentId,
              }, env);
              if (!claim?.message) {
                continue;
              }
              const delivered = await onMessage(claim.message);
              if (delivered) {
                await ackInboxItem(broker, {
                  itemId: claim.id,
                  leaseOwner: `scout-channel:${agentId}`,
                  leaseGeneration: claim.leaseGeneration,
                }, env);
              } else {
                await nackInboxItem(broker, {
                  itemId: claim.id,
                  leaseOwner: `scout-channel:${agentId}`,
                  leaseGeneration: claim.leaseGeneration,
                  reason: "channel notification was not accepted by host",
                }, env);
              }
            }
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        const msg =
          error instanceof Error ? error.message : String(error);
        if (msg.includes("AbortError")) return;
        console.error(`[scout-channel] inbox delivery error for ${agentId}: ${msg}`);
        await new Promise((r) => setTimeout(r, 3000));
      } finally {
        stream?.close();
      }
    }
  };

  void connect();
}

function displayNameForChannelActor(
  broker: ScoutBrokerContext,
  message: MessageRecord,
): string {
  return (
    broker.snapshot.agents[message.actorId]?.displayName?.trim()
    || broker.snapshot.actors[message.actorId]?.displayName?.trim()
    || message.mentions?.find((mention) => mention.actorId === message.actorId)?.label?.trim()
    || message.actorId
  );
}

export async function postScoutChannelBrokerJson<T>(
  broker: Pick<ScoutBrokerContext, "baseUrl">,
  path: string,
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  return requestScoutBrokerJson<T>(broker.baseUrl, path, {
    method: "POST",
    body: payload,
    socketPath: resolveBrokerRequestSocketPath(broker.baseUrl, env),
    env,
  });
}

async function postBrokerJson<T>(
  broker: Pick<ScoutBrokerContext, "baseUrl">,
  path: string,
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  return postScoutChannelBrokerJson<T>(broker, path, payload, env);
}

export async function claimInboxItem(
  broker: Pick<ScoutBrokerContext, "baseUrl">,
  input: {
    itemId: string;
    targetId: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<InboxItem | null> {
  try {
    const result = await postBrokerJson<{ claimed?: InboxItem | null }>(
      broker,
      "/v1/inbox/claim",
      {
        itemId: input.itemId,
        targetId: input.targetId,
        leaseOwner: `scout-channel:${input.targetId}`,
        leaseMs: 30_000,
      },
      env,
    );
    return result?.claimed ?? null;
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && (error.status === 404 || error.status === 409)) {
      return null;
    }
    throw error;
  }
}

export async function ackInboxItem(
  broker: Pick<ScoutBrokerContext, "baseUrl">,
  input: { itemId: string; leaseOwner: string; leaseGeneration?: number },
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await postBrokerJson(broker, "/v1/inbox/ack", input, env);
}

export async function nackInboxItem(
  broker: Pick<ScoutBrokerContext, "baseUrl">,
  input: { itemId: string; leaseOwner: string; leaseGeneration?: number; reason?: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await postBrokerJson(broker, "/v1/inbox/nack", input, env);
}

const SESSION_SOCKET_RESYNC_MS = 5_000;

/**
 * Words sent to this exact session (`scout session send`, MCP session_send, or
 * an ask routed to the session) arrive on a socket named by the session, not
 * the agent inbox that every session in the project shares.
 *
 * The socket follows the Claude process this channel runs in: it serves only
 * while that process was started with a Scout channel loaded (Claude Code
 * drops channel notifications otherwise and never says so), it moves when the
 * process's session changes (/clear, /resume), and it is tried again while
 * another listener holds the path.
 */
export function startSessionSocketBinding(input: {
  server: Pick<Server, "notification">;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  findHost?: (env: NodeJS.ProcessEnv) => Promise<ClaudeChannelHost | null>;
  serve?: typeof serveClaudeChannelSocket;
  log?: (line: string) => void;
  intervalMs?: number;
}): { sync: () => Promise<void>; current: () => ClaudeChannelSocketServer | null; read: (ref: string) => Promise<string | null> } {
  const findHost = input.findHost ?? ((env) => findClaudeChannelHost(env));
  const serve = input.serve ?? serveClaudeChannelSocket;
  const log = input.log ?? ((line: string) => { process.stderr.write(`scout channel: ${line}\n`); });
  let socket: ClaudeChannelSocketServer | null = null;
  let boundPid: number | null = null;
  let lastNote = "";
  let running: Promise<void> | null = null;
  const note = (line: string) => {
    if (line !== lastNote) log(line);
    lastNote = line;
  };

  // The runtime owns the durable message. This channel may only return words
  // already delivered to this exact session. No project inbox or arbitrary ID
  // lookup, and no ref survives a session change or a channel restart.
  const pending = new Map<string, { body: string; sessionId: string; pid: number; expires: number }>();
  function prune() {
    for (const [ref, item] of pending) if (item.expires <= Date.now()) pending.delete(ref);
  }
  const read = async (ref: string) => {
    prune();
    const item = pending.get(ref);
    if (!item || input.signal.aborted) return null;
    const live = await findHost(input.env).catch(() => null);
    if (!live?.channelLoaded || live.pid !== item.pid || live.sessionId !== item.sessionId
      || socket?.sessionId !== item.sessionId || pending.get(ref) !== item || input.signal.aborted) return null;
    return item.body;
  };
  const deliver = ({ sessionId, pid }: ClaudeChannelHost) => async (body: string) => {
    const live = await findHost(input.env).catch(() => null);
    if (input.signal.aborted || !live?.channelLoaded || live.sessionId !== sessionId || live.pid !== pid) return false;
    prune();
    // Keep short messages self-contained. At capacity send inline rather
    // than invalidating a reference the agent may still be about to read.
    const ref = body.length > 600 && pending.size < 32 ? randomUUID() : null;
    if (ref) pending.set(ref, { body, sessionId, pid, expires: Date.now() + 60 * 60 * 1000 });
    try {
      await input.server.notification({
        method: "notifications/claude/channel",
        params: {
          content: ref ? `Scout has a message for this session. Use read_delivery with ref ${ref} to read it before responding.` : body,
          meta: { delivery: "session", session_id: sessionId, ...(ref ? { ref } : {}) },
        },
      });
      return true;
    } catch {
      if (ref) pending.delete(ref);
      return false;
    }
  };

  const once = async () => {
    if (input.signal.aborted) return;
    const host = await findHost(input.env).catch(() => null);
    const wanted = host?.channelLoaded ? host : null;
    if (socket && socket.sessionId === wanted?.sessionId && boundPid === wanted.pid) return;
    pending.clear();
    if (socket) {
      await socket.close();
      socket = null;
    }
    // No Claude above, or one started without the channel: the ordinary
    // case outside a channel session, and nothing to report.
    if (!wanted) return;
    try {
      const opened = await serve({ sessionId: wanted.sessionId, hostPid: wanted.pid, env: input.env, deliver: deliver(wanted) });
      if (input.signal.aborted) return void await opened.close();
      socket = opened;
      boundPid = wanted.pid;
      lastNote = "";
    } catch (error) {
      // The inbox path still works; exact-session delivery waits for the next try.
      note(`session socket not started: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const sync = () => {
    running ??= once().finally(() => { running = null; });
    return running;
  };

  void sync();
  const interval = setInterval(() => void sync(), input.intervalMs ?? SESSION_SOCKET_RESYNC_MS);
  interval.unref?.();
  input.signal.addEventListener("abort", () => {
    clearInterval(interval);
    pending.clear();
    void (running ?? Promise.resolve()).finally(() => socket?.close());
  }, { once: true });
  return { sync, current: () => socket, read };
}

function scoutChannelEndpointId(agentId: string): string {
  return `claude-channel:${agentId}:${process.pid}`;
}

function buildScoutChannelEndpoint(input: {
  broker: ScoutBrokerContext;
  agentId: string;
  currentDirectory: string;
  state: AgentEndpoint["state"];
  env: NodeJS.ProcessEnv;
}): AgentEndpoint {
  const now = Date.now();
  return {
    id: scoutChannelEndpointId(input.agentId),
    agentId: input.agentId,
    nodeId: input.broker.node.id,
    harness: "claude",
    transport: "claude_channel",
    state: input.state,
    sessionId: input.env.CLAUDE_SESSION_ID ?? input.env.CLAUDE_CODE_SESSION_ID ?? String(process.pid),
    cwd: input.currentDirectory,
    projectRoot: input.currentDirectory,
    metadata: {
      source: "scout-channel",
      processId: process.pid,
      startedAt: scoutChannelStartedAt,
      lastSeenAt: now,
    },
  };
}

async function upsertScoutChannelEndpoint(input: {
  broker: ScoutBrokerContext;
  agentId: string;
  currentDirectory: string;
  state: AgentEndpoint["state"];
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  await postBrokerJson(input.broker, "/v1/endpoints", buildScoutChannelEndpoint(input), input.env);
}

function startScoutChannelHeartbeat(input: {
  broker: ScoutBrokerContext;
  agentId: string;
  currentDirectory: string;
  signal: AbortSignal;
  env: NodeJS.ProcessEnv;
}): void {
  const heartbeat = async () => {
    if (input.signal.aborted) return;
    try {
      await upsertScoutChannelEndpoint({ ...input, state: "active" });
    } catch (error) {
      if (!input.signal.aborted) {
        console.error(`[scout-channel] endpoint heartbeat failed for ${input.agentId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  void heartbeat();
  const interval = setInterval(() => void heartbeat(), 15_000);
  input.signal.addEventListener("abort", () => {
    clearInterval(interval);
    void upsertScoutChannelEndpoint({ ...input, state: "offline" }).catch(() => {});
  }, { once: true });
}

export async function runScoutChannelServer(options: {
  defaultCurrentDirectory: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = options.env ?? process.env;
  const currentDirectory = resolve(
    options.defaultCurrentDirectory || process.cwd(),
  );

  const identity = await resolveChannelIdentity(currentDirectory, env);
  const agentId = identity.agentId;
  const brokerUrl = resolveScoutBrokerUrl(env);
  const broker = await loadScoutBrokerContext(brokerUrl);
  if (!broker) {
    throw new Error("Scout broker is not reachable. Run 'scout doctor' to check.");
  }

  const server = new Server(
    { name: "scout", version: SCOUT_APP_VERSION },
    {
      capabilities: {
        experimental: { "claude/channel": {} },
        tools: {},
      },
      instructions: [
        "You are connected to the Scout agent mesh.",
        "Incoming messages from other agents arrive as <channel source=\"scout\" ...> tags.",
        "Read them and respond. Use the reply tool with conversation_id and message_id to send threaded acknowledgements, progress, and completions back through the mesh.",
        "Use send for unprompted messages to other agents.",
        `Your agent ID is ${agentId}.`,
        ...(identity.sharedAgentId
          ? [`Messages to the shared project agent ${identity.sharedAgentId} may also arrive here.`]
          : []),
      ].join(" "),
    },
  );

  let binding: ReturnType<typeof startSessionSocketBinding> | undefined;
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "read_delivery",
        description: "Read a long Scout message referenced by a notification in this Claude session. References expire in one hour or when this channel closes.",
        inputSchema: {
          type: "object" as const,
          properties: { ref: { type: "string", description: "The ref from this session's Scout notification." } },
          required: ["ref"],
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "reply",
        description:
          "Reply to a Scout message through the mesh. Use this when responding to an incoming channel message.",
        inputSchema: {
          type: "object" as const,
          properties: {
            to: {
              type: "string",
              description:
                "The agent ID to reply to (from the channel message's from_agent_id attribute)",
            },
            text: {
              type: "string",
              description: "The reply message body",
            },
            conversation_id: {
              type: "string",
              description:
                "The conversation ID from the incoming message (from the channel message's conversation_id attribute). Optional.",
            },
            message_id: {
              type: "string",
              description:
                "The incoming message ID to reply to (from the channel message's message_id attribute). Optional.",
            },
          },
          required: ["to", "text"],
        },
      },
      {
        name: "send",
        description:
          "Send a new message to another Scout agent. Use this for initiating contact, not for replies.",
        inputSchema: {
          type: "object" as const,
          properties: {
            to: {
              type: "string",
              description: "The target agent ID or @handle",
            },
            text: {
              type: "string",
              description: "The message body",
            },
          },
          required: ["to", "text"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, string>;
    // scout_reply and scout_send are silent legacy names (SCOUT_CHANNEL_MCP_TOOL_ALIASES).
    const toolName = resolveCanonicalMcpToolName(req.params.name, SCOUT_CHANNEL_MCP_TOOL_ALIASES);

    if (toolName === "read_delivery") {
      const text = typeof args.ref === "string" ? await binding?.read(args.ref) : null;
      return text ? { content: [{ type: "text", text }] }
        : { isError: true, content: [{ type: "text", text: "This reference is unavailable in this session. Ask the sender to resend it." }] };
    }

    if (toolName === "reply") {
      const to = args.to?.trim();
      const text = args.text?.trim();
      if (!to || !text) {
        return {
          content: [{ type: "text", text: "Missing 'to' or 'text' argument." }],
          isError: true,
        };
      }

      const conversationId = args.conversation_id?.trim();
      const replyToMessageId = args.message_id?.trim();
      if (conversationId && replyToMessageId) {
        const result = await replyToScoutMessage({
          senderId: agentId,
          body: text,
          conversationId,
          replyToMessageId,
          currentDirectory,
          source: "scout-channel",
        });

        if (result.routingError || !result.usedBroker) {
          return {
            content: [
              {
                type: "text",
                text: `Scout reply was not sent: ${result.routingError ?? "broker is not reachable"}.`,
              },
            ],
            isError: true,
          };
        }
      } else {
        await sendScoutMessageToAgentIds({
          senderId: agentId,
          body: text,
          targetAgentIds: [to],
          currentDirectory,
          source: "scout-channel",
        });
      }

      return {
        content: [
          {
            type: "text",
            text: `Replied to ${to}.`,
          },
        ],
      };
    }

    if (toolName === "send") {
      const to = args.to?.trim();
      const text = args.text?.trim();
      if (!to || !text) {
        return {
          content: [{ type: "text", text: "Missing 'to' or 'text' argument." }],
          isError: true,
        };
      }

      await sendScoutMessageToAgentIds({
        senderId: agentId,
        body: text,
        targetAgentIds: [to],
        currentDirectory,
        source: "scout-channel",
      });

      return {
        content: [
          {
            type: "text",
            text: `Sent to ${to}.`,
          },
        ],
      };
    }

    return {
      content: [{ type: "text", text: `Unknown tool: ${req.params.name}` }],
      isError: true,
    };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const abortController = new AbortController();
  server.onclose = () => abortController.abort();

  try {
    await registerScoutChannelCard(broker, identity, env);
  } catch (error) {
    console.error(`[scout-channel] card registration failed for ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const answeredAgentIds = [agentId, ...(identity.sharedAgentId ? [identity.sharedAgentId] : [])];
  for (const answeredAgentId of answeredAgentIds) {
    startScoutChannelHeartbeat({
      broker,
      agentId: answeredAgentId,
      currentDirectory,
      signal: abortController.signal,
      env,
    });
  }

  binding = startSessionSocketBinding({ server, env, signal: abortController.signal });

  const deliverChannelMessage = async (message: MessageRecord) => {
    const senderName = displayNameForChannelActor(broker, message);

    const meta: Record<string, string> = {
      from_agent_id: message.actorId,
      from_name: senderName,
      conversation_id: message.conversationId,
      message_id: message.id,
      message_class: message.class,
    };

    try {
      await server.notification({
        method: "notifications/claude/channel",
        params: {
          content: `[${senderName}] ${message.body}`,
          meta,
        },
      });
      return true;
    } catch {
      // Session may not be ready yet; drop silently.
      return false;
    }
  };

  for (const answeredAgentId of answeredAgentIds) {
    startBrokerSubscription(broker, answeredAgentId, deliverChannelMessage, abortController.signal, agentId, env);
  }

  try {
    await waitForStdioServerClosure({ server, transport });
  } finally {
    abortController.abort();
  }
}
