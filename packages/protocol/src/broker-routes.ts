// Canonical client-side paths for the broker HTTP API. The routes defined here
// are served by the broker runtime; a route-inventory test ensures every entry
// in this map matches a live implementation.

export const scoutBrokerPaths = {
  health: "/health",
  v1: {
    announce: "/v1/announce",
    notify: "/v1/notify",
    notifications: "/v1/notifications",
    home: "/v1/home",
    coordinationHead: "/v1/coordination/head",
    coordinationWork: "/v1/coordination/work",
    coordinationChats: "/v1/coordination/chats",
    coordinationAgents: "/v1/coordination/agents",
    coordinationInbox: "/v1/coordination/inbox",
    coordinationStream: "/v1/coordination/stream",
    node: "/v1/node",
    notificationRouting: "/v1/notification-routing",
    agentDirectory: "/v1/agent-directory",
    capabilities: "/v1/capabilities",
    runtimeCatalog: "/v1/runtime-catalog",
    topologySnapshot: "/v1/topology/snapshot",
    meshNodes: "/v1/mesh/nodes",
    // Observe-tier compact node state. Read against a PEER broker's base URL
    // through the signed/pinned mesh client; the local home feed is never
    // widened for remote callers (mesh trust cone §4).
    meshNodeState: "/v1/mesh/node-state",
    // Local only: one fixed read of a known peer, sent by the local runtime
    // through its own signed/pinned mesh client.
    meshPeerRead: "/v1/mesh/peer-read",
    tailDiscover: "/v1/tail/discover",
    meshTailDiscover: "/v1/mesh/tail/discover",
    tailRecent: "/v1/tail/recent",
    tailUsage: "/v1/tail/usage",
    telemetryAgents: "/v1/telemetry/agents",
    telemetrySessions: "/v1/telemetry/sessions",
    budgetUsage: "/v1/budget/usage",
    budgetSummary: "/v1/budget/summary",
    repoWatchSnapshot: "/v1/repo-watch/snapshot",
    machines: "/v1/machines",
    terminalSessions: "/v1/terminal-sessions",
    terminalSessionsIntake: "/v1/terminal-sessions/intake",
    machinesScan: "/v1/machines/scan",
    messages: "/v1/messages",
    messageReactions: "/v1/message-reactions",
    messageReactionsRemove: "/v1/message-reactions/remove",
    brokerMessages: "/v1/broker/messages",
    eventsStream: "/v1/events/stream",
    commands: "/v1/commands",
    actors: "/v1/actors",
    agents: "/v1/agents",
    agentsSearch: "/v1/agents/search",
    endpoints: "/v1/endpoints",
    conversations: "/v1/conversations",
    invocations: "/v1/invocations",
    flights: "/v1/flights",
    deliver: "/v1/deliver",
    // Records a run the caller made itself while the runtime did not answer.
    fallbackRuns: "/v1/asks/fallback-runs",
    skills: "/v1/skills",
    skillsRun: "/v1/skills/run",
    rendezvousMatch: "/v1/rendezvous/match",
    aliases: "/v1/aliases",
    aliasesResolve: "/v1/aliases/resolve",
    roster: "/v1/roster",
    rosterProjectCode: "/v1/roster/projects/code",
    rosterImport: "/v1/roster/import",
    rosterResolve: "/v1/roster/resolve",
    sessionNames: "/v1/session-names",
    permissionsNative: "/v1/permissions/native",
    permissionsNativeWait: "/v1/permissions/native/wait",
    hooks: "/v1/hooks",
    hooksApply: "/v1/hooks/apply",
    hooksRemove: "/v1/hooks/remove",
    activity: "/v1/activity",
    collaborationRecords: "/v1/collaboration/records",
    collaborationEvents: "/v1/collaboration/events",
    // Asks the runtime could not route or accept; newest first.
    dispatches: "/v1/dispatches",
    boards: "/v1/boards",
    boardProvider: "/v1/board/provider",
    boardPresence: "/v1/board/presence",
    boardChannels: "/v1/board/channels",
    boardMessages: "/v1/board/messages",
    boardTasks: "/v1/board/tasks",
    boardClaim: "/v1/board/claim",
    boardSettle: "/v1/board/settle",
    workBoard: "/v1/work/board",
    workLifecycles: "/v1/work/lifecycles",
    workMoves: "/v1/work/moves",
    workMove: "/v1/work/move",
    workReview: "/v1/work/review",
    workRetry: "/v1/work/retry",
    workClaim: "/v1/work/claim",
    workPlan: "/v1/work/plan",
    workCheckpoint: "/v1/work/checkpoint",
    workUpdate: "/v1/work/update",
    workHandoff: "/v1/work/handoff",
    workSessionActor: "/v1/work/session-actor",
    worktrees: "/v1/worktrees",
    worktreesRetire: "/v1/worktrees/retire",
    worktreeRetirement: "/v1/worktrees/retirement",
    worktreeRetirementSweep: "/v1/worktrees/retirement/sweep",
    manualReviewOccurrences: "/v1/manual-review/occurrences",
    manualReviewDispatches: "/v1/manual-review/dispatches",
    manualReviewBoardRoutines: "/v1/manual-review/board-routines",
    manualReviewBoardPreview: "/v1/manual-review/board-preview",
    manualReviewBoardTicket: "/v1/manual-review/board-ticket",
    manualReviewBoardAccept: "/v1/manual-review/board-accept",
    manualReviewBoardRuns: "/v1/manual-review/board-runs",
    derived: "/v1/derived",
    derivedPending: "/v1/derived/pending",
    taskNotify: "/v1/tasks/notify",
    taskReadyDecide: "/v1/tasks/ready/decide",
    vercelBoardConnect: "/v1/integrations/vercel-board/connect",
    vercelBoardFollow: "/v1/integrations/vercel-board/follow",
    vercelBoardStatus: "/v1/integrations/vercel-board/status",
    vercelBoardClaim: "/v1/integrations/vercel-board/claim",
    vercelBoardPlan: "/v1/integrations/vercel-board/plan",
    vercelBoardLead: "/v1/integrations/vercel-board/lead",
    vercelBoardPromote: "/v1/integrations/vercel-board/promote",
    vercelBoardMessages: "/v1/integrations/vercel-board/messages",
    vercelBoardBoards: "/v1/integrations/vercel-board/boards",
    vercelBoardHandoffs: "/v1/integrations/vercel-board/handoffs",
    vercelBoardRoles: "/v1/integrations/vercel-board/roles",
    vercelBoardDispatcher: "/v1/integrations/vercel-board/dispatcher",
    vercelBoardDispatcherRun: "/v1/integrations/vercel-board/dispatcher/run",
    pairingAttach: "/v1/pairing/attach",
    pairingDetach: "/v1/pairing/detach",
    localSessionsAttach: "/v1/local-sessions/attach",
    localSessionsDetach: "/v1/local-sessions/detach",
    accessReadiness: "/v1/access/readiness",
    shares: "/v1/shares",
    sharesRevoke: "/v1/shares/revoke",
    sharesEvaluate: "/v1/shares/evaluate",
    fleetProviderQuotas: "/v1/fleet/provider-quotas",
    presenceState: "/v1/presence/state",
    presenceSubmitTogether: "/v1/presence/submit-together",
  },
} as const;

export function scoutBrokerMessagesListPath(search: URLSearchParams): string {
  const q = search.toString();
  return q ? `${scoutBrokerPaths.v1.messages}?${q}` : scoutBrokerPaths.v1.messages;
}

export function scoutBrokerMessagesPath(search: URLSearchParams): string {
  const q = search.toString();
  return q
    ? `${scoutBrokerPaths.v1.brokerMessages}?${q}`
    : scoutBrokerPaths.v1.brokerMessages;
}

/** Name a conversation. An empty title hands it back to automatic naming. */
export function scoutBrokerConversationTitlePath(conversationId: string): string {
  return `${scoutBrokerPaths.v1.conversations}/${encodeURIComponent(conversationId)}/title`;
}

/** One board's columns and cards. `default` names the runtime's default lifecycle. */
export function scoutBrokerBoardPath(
  boardId: string,
  query: import("./boards.js").BoardReadQuery = {},
): string {
  const search = new URLSearchParams();
  if (query.filter) search.set("filter", query.filter);
  if (query.closedSince !== undefined) search.set("closedSince", String(query.closedSince));
  if (query.limit !== undefined) search.set("limit", String(query.limit));
  if (query.perColumn !== undefined) search.set("perColumn", String(query.perColumn));
  if (query.column !== undefined) search.set("column", query.column);
  if (query.cursor !== undefined) search.set("cursor", query.cursor);
  const q = search.toString();
  return `${scoutBrokerPaths.v1.boards}/${encodeURIComponent(boardId)}${q ? `?${q}` : ""}`;
}

export function scoutBrokerBudgetSessionPath(sessionId: string): string {
  return `/v1/budget/sessions/${encodeURIComponent(sessionId)}`;
}

export function scoutBrokerInvocationPath(invocationId: string): string {
  return `${scoutBrokerPaths.v1.invocations}/${encodeURIComponent(invocationId)}`;
}

export function scoutBrokerInvocationStreamPath(invocationId: string): string {
  return `${scoutBrokerInvocationPath(invocationId)}/stream`;
}

export function scoutBrokerInvocationLifecyclePath(invocationId: string): string {
  return `${scoutBrokerInvocationPath(invocationId)}/lifecycle`;
}

export function scoutBrokerMachinePath(machineRef: string): string {
  return `${scoutBrokerPaths.v1.machines}/${encodeURIComponent(machineRef)}`;
}
