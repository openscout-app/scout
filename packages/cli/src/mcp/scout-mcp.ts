import { randomUUID } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import { DEFINED_OPERATIONS } from "@openscout/runtime/operations";
import { createScoutComputerClient, createScoutWindowManager } from "@openscout/runtime";

import { chatListeningRequest } from "../lib/core/chat-listening.ts";
import { cancelScoutFlight, readScoutBoard, resolveScoutBrokerUrl } from "../lib/core/broker/service.ts";
import { routeContextDependencies } from "../lib/core/mesh/route-context.ts";
import { MCP_FEEDBACK_GUIDE } from "../lib/shared/issue-feedback.ts";
import { SCOUT_APP_VERSION } from "../lib/shared/product.ts";
import { installScoutMcpAppResultMeta, resolveScoutBuildChannel } from "./app-result-meta.ts";
import { registerBoardApp } from "./apps/board-app.ts";
import { registerScoutMcpAppSurfaces } from "./apps/register-mcp-apps.ts";
import { registerAttachmentReaderTool } from "./attachment-reader.ts";
import type { BoardToolDeps } from "./board-tools.ts";
import { registerBrowserTools } from "./browser-tools.ts";
import { registerChatListeningTools } from "./chat-listening-tools.ts";
import { registerCodexCanvas } from "./codex-canvas.ts";
import { registerComputerTools } from "./computer-tools.ts";
import type { McpAliasCaller, McpCallScope, McpServerContext } from "./context.ts";
import { defaultScoutMcpDependencies } from "./default-dependencies.ts";
import { registerDiffTools } from "./diff-tools.ts";
import { registerExecuteTool } from "./execute-tool.ts";
import { registerFlightCancelTool } from "./flight-cancel.ts";
import {
  buildScoutPath,
  notificationLifetimes,
  parseScoutReplyContextFromEnv,
  resolveMcpSenderId,
  resolveScoutWebOrigin,
  resolveToolCurrentDirectory,
  sessionScopeResolvers,
} from "./helpers.ts";
import { herdrWorkspacesDependencies, registerHerdrWorkspaceTools } from "./herdr-workspaces.ts";
import { buildScoutMcpInstructions, SCOUT_BOARD_MCP_INSTRUCTIONS } from "./instructions.ts";
import { registerIntegrationTools } from "./integrations.ts";
import {
  deriveScoutQueryGrantsFromToolFilter,
  resolveLocalMcpProfile,
  type LocalMcpProfile,
  type ScoutQueryGrant,
} from "./local-tool-profile.ts";
import { SCOUT_ROOMS_TOOL_META } from "./mcp-apps.ts";
import { registerMemoryTools } from "./memory-tools.ts";
import { registerOperationTools } from "./operation-tools.ts";
import { registerOperatorHubTools } from "./operator-hub.ts";
import { registerRouteContext } from "./route-context.ts";
import { registerRoutingTools, routingToolDependencies } from "./routing-tools.ts";
import type { ScoutMcpDependencies, ScoutMcpSessionScope } from "./schemas.ts";
import { registerSessionDiscoveryTools, sessionDiscoveryDependencies } from "./session-discovery.ts";
import { registerSessionRenameTools } from "./session-rename.ts";
import { registerSessionSendTool, sessionSendDependencies } from "./session-send.ts";
import { waitForStdioServerClosure } from "./stdio-server-lifecycle.ts";
import { installScoutMcpToolAliases } from "./tool-aliases.ts";
import { registerAgentDiscoveryTools } from "./tools/agent-discovery-tools.ts";
import { registerAliasTools } from "./tools/alias-tools.ts";
import { registerAskAndWaitTools } from "./tools/ask-wait-tools.ts";
import { registerIdentityAndMessageTools } from "./tools/identity-messages-tools.ts";
import { registerOperatorTools } from "./tools/operator-tools.ts";
import { registerProvidersTools } from "./tools/providers-tools.ts";
import { registerQueryTool } from "./tools/query-tools.ts";
import {
  registerExternalSessionTools,
  registerSessionAttachCurrentTool,
  registerSessionRadarTools,
} from "./tools/session-tools.ts";
import { registerWorkAndLabelTools } from "./tools/work-label-tools.ts";
import { registerWindowTools } from "./window-tools.ts";

export {
  SCOUT_MCP_UI_META_KEY,
  type ScoutMcpAgentCandidate,
  type ScoutMcpAgentPickerFieldMeta,
  type ScoutMcpResolveResult,
  type ScoutMcpSessionScope,
  type ScoutMcpToolUiMeta,
} from "./schemas.ts";
export { resolveAskSwarmId } from "./helpers.ts";
export {
  clearMcpDirectoryReadCaches,
  resolveScoutAgentForMcp,
  searchScoutAgentsForMcp,
} from "./agent-directory.ts";
export {
  buildScoutMcpInstructions,
  SCOUT_BOARD_MCP_INSTRUCTIONS,
  SCOUT_COMPUTER_MCP_INSTRUCTIONS,
  SCOUT_MCP_INSTRUCTIONS,
  SCOUT_QUERY_MCP_INSTRUCTIONS,
} from "./instructions.ts";
export type { McpAliasCaller, McpCallScope, McpServerContext } from "./context.ts";

export function createScoutMcpServer(options: {
  remotePrincipal?: boolean;
  defaultCurrentDirectory: string;
  env?: NodeJS.ProcessEnv;
  dependencies?: Partial<ScoutMcpDependencies>;
  profile?: LocalMcpProfile;
  toolFilter?: (toolName: string) => boolean;
  queryGrantFilter?: (grant: ScoutQueryGrant) => boolean;
  /** For a server whose tools serve many connections: the connection of the current call. */
  sessionScope?: () => ScoutMcpSessionScope | undefined;
}): McpServer {
  const env = options.env ?? process.env;
  const deps: ScoutMcpDependencies = {
    ...defaultScoutMcpDependencies(env),
    ...options.dependencies,
  };

  // Tool exposure policy and query read grants derive from one profile
  // table. Never allow a profile's grants to silently widen a narrower custom
  // toolFilter: reject conflicting policy inputs up front.
  if (options.profile && options.toolFilter && options.toolFilter !== options.profile.includes) {
    throw new Error("Conflicting MCP policy: pass either `profile` or a custom `toolFilter`, not both.");
  }
  const resolvedProfile = options.profile
    ?? (!options.toolFilter ? resolveLocalMcpProfile(env.OPENSCOUT_MCP_PROFILE) : undefined);
  const toolFilter = options.toolFilter ?? resolvedProfile!.includes;
  const baseQueryGrantFilter = resolvedProfile?.queryGrants ?? deriveScoutQueryGrantsFromToolFilter(toolFilter);
  const queryGrantFilter = options.queryGrantFilter
    ? (grant: ScoutQueryGrant) => baseQueryGrantFilter(grant) && options.queryGrantFilter!(grant)
    : baseQueryGrantFilter;

  const codex = resolvedProfile?.name === "codex";
  const server = new McpServer({
    name: "openscout",
    version: SCOUT_APP_VERSION,
  }, {
    instructions: codex ? [
      "Scout works on one machine. Start with session_radar locally. Only query connected machines when requested. Pass a returned ref to session_peek for a read-only brief.",
      SCOUT_BOARD_MCP_INSTRUCTIONS,
      ...(toolFilter("ask") ? [
        "Use query with {} for a read-only local brief, or describe all before running bounded metadata queries.",
        "Only when asked to delegate, use ask with an explicit recipient or projectPath and harness codex. Follow the receipt with wait. Use reply only for an assigned task. Installing Scout authorizes no sends or launches.",
      ] : []),
      ...(toolFilter("feedback_send") ? [MCP_FEEDBACK_GUIDE] : []),
      "An empty board is valid. Offer to draft a plan in chat first. Create or change tasks only on explicit request. A plan does not launch workers.",
      "For Canvas review, call show with a title, content and review questions. This works even without a running Scout broker and publishes nothing.",
      "Board and sessions require a compatible local Scout broker. If unavailable, explain how to run openscout-runtime broker with Bun and @openscout/scout. Never install or start services without permission.",
    ].join("\n") : buildScoutMcpInstructions(toolFilter, {
      env,
      shared: Boolean(options.sessionScope),
    }),
  });

  if (options.sessionScope) sessionScopeResolvers.set(server, options.sessionScope);
  const notificationLifetime = new AbortController();
  notificationLifetimes.set(server, notificationLifetime.signal);
  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    notificationLifetime.abort();
    previousOnClose?.();
  };

  const rawRegisterTool = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    if (!toolFilter(name)) return undefined;
    return rawRegisterTool(name, ...rest);
  }) as typeof server.registerTool;

  if (!codex && !options.sessionScope) registerBoardApp(server, env, toolFilter);

  registerRoutingTools(server, routingToolDependencies(deps.resolveBrokerUrl()));
  registerRouteContext(
    server,
    routeContextDependencies({ brokerUrl: deps.resolveBrokerUrl() }),
    toolFilter("route_context") && toolFilter("ask"),
  );
  registerSessionDiscoveryTools(server, sessionDiscoveryDependencies(resolveScoutWebOrigin(env), { env }));
  registerHerdrWorkspaceTools(server, herdrWorkspacesDependencies({ env }));
  registerSessionSendTool(server, sessionSendDependencies(env, deps.resolveBrokerUrl()));
  registerExecuteTool(server, {
    resolveBrokerUrl: () => deps.resolveBrokerUrl(),
    resolveRequesterId: (currentDirectory) => resolveMcpSenderId(
      deps,
      undefined,
      resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory),
      env,
    ),
  });
  registerFlightCancelTool(server, (id, cancelOptions) => cancelScoutFlight(deps.resolveBrokerUrl(), id, cancelOptions));
  registerAttachmentReaderTool(server, {
    currentContext: () => parseScoutReplyContextFromEnv(env),
    lookupMessage: async (id) => {
      const baseUrl = deps.resolveBrokerUrl();
      const socketPath = resolveBrokerSocketPathForBaseUrl(baseUrl);
      const [msgPayload, nodePayload] = await Promise.all([
        requestScoutBrokerJson<{ message?: import("@openscout/protocol").MessageRecord }>(
          baseUrl,
          `/v1/messages/${encodeURIComponent(id)}`,
          { socketPath, signal: AbortSignal.timeout(5_000) },
        ).catch(() => null),
        requestScoutBrokerJson<{ nodeId?: string }>(
          baseUrl,
          "/v1/head",
          { socketPath, signal: AbortSignal.timeout(5_000) },
        ).catch(() => null),
      ]);
      return { message: msgPayload?.message ?? null, localNodeId: nodePayload?.nodeId ?? null };
    },
    brokerUrl: deps.resolveBrokerUrl(),
    env,
  });

  const aliasBrokerRequest = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(new URL(path, deps.resolveBrokerUrl()), {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    });
    const payload = await response.json().catch(() => ({})) as T & { error?: string; detail?: string };
    if (!response.ok) throw new Error(payload.detail ?? payload.error ?? `broker returned HTTP ${response.status}`);
    return payload;
  };

  registerOperatorHubTools(server, aliasBrokerRequest);
  registerIntegrationTools(server, aliasBrokerRequest, {
    env,
    get defaultCurrentDirectory() { return options.defaultCurrentDirectory; },
  });
  registerDiffTools(server, aliasBrokerRequest);
  registerBrowserTools(server);
  const computerClient = createScoutComputerClient();
  const windowManager = createScoutWindowManager();
  registerComputerTools(server, computerClient);
  registerMemoryTools(server, { env });
  registerWindowTools(server, windowManager);

  const configuredWebPort = (env.OPENSCOUT_WEB_PORT ?? env.SCOUT_WEB_PORT ?? "").trim();

  // The board read behind both `board_read` and the board page's snapshot.
  const boardReadDeps: Pick<BoardToolDeps, "readBoard" | "resolveWorkUrl"> = {
    readBoard: (boardId, query) => (deps.readBoard ?? readScoutBoard)(boardId, query, deps.resolveBrokerUrl()),
    resolveWorkUrl: codex ? undefined : (workId) => buildScoutPath(resolveScoutWebOrigin(env), `/work/${encodeURIComponent(workId)}`),
  };

  const aliasToolCaller = async (senderId: string | undefined, currentDirectory: string): Promise<McpAliasCaller> => {
    const callerSessionId = env.OPENSCOUT_SESSION_ID?.trim()
      || env.CODEX_THREAD_ID?.trim()
      || env.CLAUDE_CODE_SESSION_ID?.trim()
      || env.ANTIGRAVITY_CONVERSATION_ID?.trim();
    return {
      actorId: await resolveMcpSenderId(deps, senderId, currentDirectory, env),
      currentDirectory,
      metadata: {
        ...(callerSessionId ? { sessionId: callerSessionId } : {}),
      },
    };
  };

  const call = (): McpCallScope => ({
    env,
    get defaultCurrentDirectory() {
      return options.defaultCurrentDirectory;
    },
    currentDirectory(explicit?: string) {
      return resolveToolCurrentDirectory(explicit, options.defaultCurrentDirectory);
    },
    get scope() {
      return options.sessionScope?.();
    },
  });

  const ctx: McpServerContext = {
    server,
    deps,
    toolFilter,
    queryGrantFilter,
    codex,
    remotePrincipal: Boolean(options.remotePrincipal),
    exposeDeprecatedInvocationsAsk: env.OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK === "1",
    hasCustomBrokerSectionDeps: Boolean(
      options.dependencies?.searchAgents
      || options.dependencies?.readSessionRadar
      || options.dependencies?.listFlights,
    ),
    configuredWebPort,
    registerTool: server.registerTool,
    call,
    aliasBrokerRequest,
    aliasToolCaller,
    boardReadDeps,
  };

  registerScoutMcpAppSurfaces(ctx, { computerClient, windowManager });

  registerSessionRenameTools(server, aliasBrokerRequest, env);
  registerChatListeningTools(server, (operation, body) => chatListeningRequest({ env }, operation, body));
  registerOperationTools(server, DEFINED_OPERATIONS, aliasBrokerRequest, {
    // Room writes send this session's agent id, as every other MCP write does;
    // a named sender is kept, and an operator claim becomes the session's id.
    enrichInput: async (op, input) => {
      const field = op.mcpName === "room_say" ? "actorId" : op.mcpName === "room_convene" ? "createdByActorId" : undefined;
      if (!field) return input;
      const currentDirectory = resolveToolCurrentDirectory(undefined, options.defaultCurrentDirectory);
      const claimed = typeof input[field] === "string" ? input[field] as string : undefined;
      return { ...input, [field]: await resolveMcpSenderId(deps, claimed, currentDirectory, env) };
    },
    toolMetaFor: (op) =>
      op.mcpName === "room_read" || op.mcpName === "room_convene"
        ? SCOUT_ROOMS_TOOL_META
        : undefined,
  });

  if (codex) {
    registerCodexCanvas(
      server,
      () => ctx.call().defaultCurrentDirectory,
      () => ctx.call().env.HOME,
    );
  }
  registerOperatorTools(ctx);
  registerExternalSessionTools(ctx);
  registerAliasTools(ctx);
  registerIdentityAndMessageTools(ctx);
  registerSessionAttachCurrentTool(ctx);
  registerAgentDiscoveryTools(ctx);
  registerAskAndWaitTools(ctx);
  registerWorkAndLabelTools(ctx);
  registerSessionRadarTools(ctx);
  registerProvidersTools(ctx);
  registerQueryTool(ctx);

  // Before the alias wrapper, so it sees the canonical tool name.
  installScoutMcpAppResultMeta(server, {
    channel: () => resolveScoutBuildChannel(env),
    // Codex opens Scout pages only through scout_work_open, so its cards get no web links.
    webOrigin: () => (codex ? null : resolveScoutWebOrigin(env)),
  });
  installScoutMcpToolAliases(server, { includes: toolFilter });

  return server;
}

/** Derive the local event reader exactly as a tool call with no sender override. */
export async function localEventReader(env: NodeJS.ProcessEnv, directory: string, sessionId: string) {
  const deps = defaultScoutMcpDependencies(env);
  const agentId = await resolveMcpSenderId(deps, undefined, directory, env);
  return { kind: "local_process" as const, transport: "loopback" as const, agentId, sessionId };
}

export async function runScoutMcpServer(options: {
  profile?: LocalMcpProfile;
  defaultCurrentDirectory: string;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = options.env ?? process.env;
  if (env.CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS === "1" && env.OPENSCOUT_MCP_EVENTS !== "0") {
    const { eventBrokerClient, serveEventStdio } = await import("./mcp-events.ts");
    const { resolveOpenScoutStateDirectory } = await import("@openscout/runtime/config");
    const sessionId = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || randomUUID();
    const reader = await localEventReader(env, options.defaultCurrentDirectory, sessionId);
    const broker = eventBrokerClient(env.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl(), resolveOpenScoutStateDirectory(env));
    // The compatibility client cannot forward asynchronous Scout replies.
    // Keep the original notification setting for the direct stdio fallback.
    if (await serveEventStdio(reader, () => createScoutMcpServer({
      ...options, env: { ...env, OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "0" },
    }), broker)) return;
  }
  const server = createScoutMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await waitForStdioServerClosure({ server, transport });
}
