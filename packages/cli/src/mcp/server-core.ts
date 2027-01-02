import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";

import { chatListeningRequest } from "../lib/core/chat-listening.ts";
import { createBrokerJsonRequest } from "../lib/core/broker/request.ts";
import { resolveExplicitSessionId } from "../lib/session-env.ts";
import { MCP_FEEDBACK_GUIDE } from "../lib/shared/issue-feedback.ts";
import { SCOUT_APP_VERSION } from "../lib/shared/product.ts";
import { installScoutMcpAppResultMeta, resolveScoutBuildChannel } from "./app-result-meta.ts";
import type { registerBoardApp } from "./apps/board-app.ts";
import { LedgerCards } from "./apps/ledger-cards.ts";
import { registerScoutMcpAppSurfaces } from "./apps/register-mcp-apps.ts";
import { registerAttachmentReaderTool } from "./tools/attachment-reader.ts";
import type { BoardToolDeps } from "./tools/board-tools.ts";
import { registerBrowserTools } from "./tools/browser-tools.ts";
import { registerChatListeningTools } from "./tools/chat-listening-tools.ts";
import { registerCodexCanvas } from "./tools/codex-canvas.ts";
import { createLocalComputerClient, registerComputerTools } from "./tools/computer-tools.ts";
import type { McpAliasCaller, McpCallScope, McpServerContext } from "./context.ts";
import { defaultScoutMcpDependencies } from "./default-dependencies.ts";
import { registerDiffTools } from "./tools/diff-tools.ts";
import { registerExecuteTool } from "./tools/execute-tool.ts";
import { registerFlightCancelTool } from "./flight-cancel.ts";
import { deferred, lazyCall, lazyClient } from "./lazy.ts";
import {
  buildScoutPath,
  notificationLifetimes,
  parseScoutReplyContextFromEnv,
  resolveMcpSenderId,
  resolveMcpWorkSenderId,
  resolveScoutWebOrigin,
  resolveToolCurrentDirectory,
  sessionScopeResolvers,
} from "./helpers.ts";
import { herdrWorkspacesDependencies, registerHerdrWorkspaceTools } from "./tools/herdr-workspaces.ts";
import { buildScoutMcpInstructions, SCOUT_BOARD_MCP_INSTRUCTIONS, SCOUT_CHECKS_MCP_INSTRUCTIONS, SCOUT_HANDOFF_MCP_INSTRUCTIONS } from "./instructions.ts";
import { registerIntegrationTools } from "./tools/integrations.ts";
import {
  COMPUTER_PROFILE_TOOLS,
  LOCAL_MCP_TOOL_GROUPS,
  deriveScoutQueryGrantsFromToolFilter,
  resolveLocalMcpProfile,
  type LocalMcpProfile,
  type ScoutQueryGrant,
} from "./local-tool-profile.ts";
import { SCOUT_ROOMS_TOOL_META } from "./mcp-apps.ts";
import { registerMemoryTools } from "./tools/memory-tools.ts";
import { DEFINED_OPERATIONS, registerOperationTools } from "./tools/operation-tools.ts";
import { registerOperatorHubTools } from "./tools/operator-hub.ts";
import { registerRouteContext } from "./tools/route-context.ts";
import { registerScoutViewPrompts } from "./tools/view-prompts.ts";
import { registerRoutingTools, routingToolDependencies } from "./tools/routing-tools.ts";
import type { ScoutMcpDependencies, ScoutMcpSessionScope } from "./schemas.ts";
import { registerSessionDiscoveryTools, sessionDiscoveryDependencies } from "./tools/session-discovery.ts";
import { registerSessionRenameTools } from "./tools/session-rename.ts";
import { registerSessionSendTool, sessionSendDependencies } from "./tools/session-send.ts";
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
import { createScoutWindowManager, registerWindowTools } from "./tools/window-tools.ts";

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
  buildScoutMcpInstructions,
  SCOUT_BOARD_MCP_INSTRUCTIONS,
  SCOUT_COMPUTER_MCP_INSTRUCTIONS,
  SCOUT_MCP_INSTRUCTIONS,
  SCOUT_QUERY_MCP_INSTRUCTIONS,
} from "./instructions.ts";
export type { McpAliasCaller, McpCallScope, McpServerContext } from "./context.ts";

const routeContext = deferred(() => import("../lib/core/mesh/route-context.ts"));
const cancelScoutFlight = lazyCall(() => import("../lib/core/broker/flights.ts"), "cancelScoutFlight");
const readScoutBoard = lazyCall(() => import("../lib/core/broker/board.ts"), "readScoutBoard");

export function createServerCore(options: {
  remotePrincipal?: boolean;
  defaultCurrentDirectory: string;
  env?: NodeJS.ProcessEnv;
  dependencies?: Partial<ScoutMcpDependencies>;
  profile?: LocalMcpProfile;
  toolFilter?: (toolName: string) => boolean;
  queryGrantFilter?: (grant: ScoutQueryGrant) => boolean;
  /** For a server whose tools serve many connections: the connection of the current call. */
  sessionScope?: () => ScoutMcpSessionScope | undefined;
}, board?: typeof registerBoardApp): McpServer {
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
      "Scout works on one machine. Use `view` (`overview`, `board`, `radar`, `inbox`, or composed `blocks[]`) for live inline cards, or `session_radar` + `session_peek` for read-only session briefs. Only query connected machines when requested.",
      SCOUT_BOARD_MCP_INSTRUCTIONS,
      ...(!options.remotePrincipal && toolFilter("task_handoff") ? [SCOUT_HANDOFF_MCP_INSTRUCTIONS] : []),
      ...(!options.remotePrincipal && toolFilter("checkpoint_review") ? [SCOUT_CHECKS_MCP_INSTRUCTIONS] : []),
      ...(toolFilter("ask") ? [
        "Use query with {} for a read-only local brief, or describe all before running bounded metadata queries.",
        "Only when asked to delegate, use ask with an explicit recipient or projectPath and harness codex. Follow the receipt with wait. Use reply only for an assigned task. Installing Scout authorizes no sends or launches.",
        "Only when asked for coordinated multi-agent work, use `scout work --swarm` (panel, relay, bakeoff, pool, or sweep; preview with `--dry-run`) and read `scout-swarm/SKILL.md`.",
      ] : []),
      ...(toolFilter("feedback_send") ? [MCP_FEEDBACK_GUIDE] : []),
      "An empty board is valid. Offer to draft a plan in chat first. Create or change tasks only on explicit request. A plan does not launch workers.",
      "For Canvas review, call show with a title, content and review questions. This works even without a running Scout broker and publishes nothing.",
      "Board and sessions require a compatible local Scout broker. If unavailable, explain how to run openscout-runtime broker with Bun and @openscout/scout. Never install or start services without permission.",
    ].join("\n") : buildScoutMcpInstructions(toolFilter, {
      env,
      shared: Boolean(options.sessionScope),
      guest: Boolean(options.remotePrincipal),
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

  if (board && !codex && !options.sessionScope && LOCAL_MCP_TOOL_GROUPS.board.some(name => toolFilter(name))) {
    board(server, env, toolFilter);
  }

  registerRoutingTools(server, routingToolDependencies(deps.resolveBrokerUrl()));
  registerRouteContext(
    server,
    lazyClient(async () => (await routeContext()).routeContextDependencies({ brokerUrl: deps.resolveBrokerUrl() })),
    false,
  );
  registerScoutViewPrompts(server, toolFilter);
  registerSessionDiscoveryTools(server, sessionDiscoveryDependencies(resolveScoutWebOrigin(env), { env }));
  registerHerdrWorkspaceTools(server, herdrWorkspacesDependencies({ env }));
  registerSessionSendTool(server, sessionSendDependencies(env, deps.resolveBrokerUrl()));
  // A bridge would otherwise turn a guest call into a local runtime mutation.
  if (!options.remotePrincipal) registerExecuteTool(server, {
    resolveBrokerUrl: () => deps.resolveBrokerUrl(),
    resolveRequesterId: (currentDirectory, op) => {
      const resolveSender = op.startsWith("handoff.") ? resolveMcpWorkSenderId : resolveMcpSenderId;
      return resolveSender(deps, undefined, resolveToolCurrentDirectory(currentDirectory, options.defaultCurrentDirectory), env);
    },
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

  const brokerRequest = createBrokerJsonRequest({
    resolveBrokerUrl: () => deps.resolveBrokerUrl(),
    env,
    errorClass: "error",
  });

  registerOperatorHubTools(server, brokerRequest);
  registerIntegrationTools(server, brokerRequest, {
    env,
    get defaultCurrentDirectory() { return options.defaultCurrentDirectory; },
  });
  registerDiffTools(server, brokerRequest);
  const computer = COMPUTER_PROFILE_TOOLS.some(name => toolFilter(name));
  if (computer) registerBrowserTools(server);
  const computerClient = createLocalComputerClient();
  const windowManager = createScoutWindowManager();
  if (computer) registerComputerTools(server, computerClient);
  registerMemoryTools(server, { env, remotePrincipal: Boolean(options.remotePrincipal) });
  if (computer) registerWindowTools(server, windowManager);

  const configuredWebPort = (env.OPENSCOUT_WEB_PORT ?? env.SCOUT_WEB_PORT ?? "").trim();

  // The board read behind both `board_read` and the board page's snapshot.
  const boardReadDeps: Pick<BoardToolDeps, "readBoard" | "resolveWorkUrl"> = {
    readBoard: (boardId, query) => (deps.readBoard ?? readScoutBoard)(boardId, query, deps.resolveBrokerUrl()),
    resolveWorkUrl: codex ? undefined : (workId) => buildScoutPath(resolveScoutWebOrigin(env), `/work/${encodeURIComponent(workId)}`),
  };

  const aliasToolCaller = async (senderId: string | undefined, currentDirectory: string): Promise<McpAliasCaller> => {
    const callerSessionId = resolveExplicitSessionId(env);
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

  const ledgerCards = new LedgerCards();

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
    brokerRequest,
    aliasToolCaller,
    boardReadDeps,
    ledgerCards,
  };

  registerScoutMcpAppSurfaces(ctx, { computerClient, windowManager });

  registerSessionRenameTools(server, brokerRequest, env);
  registerChatListeningTools(server, (operation, body) => chatListeningRequest({ env }, operation, body));
  registerOperationTools(server, DEFINED_OPERATIONS, brokerRequest, {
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
