import type { ScoutMcpDependencies } from "./schemas.ts";
import { isMcpOperatorSender, mcpSessionAgentId } from "./helpers.ts";
import { deferred, lazyCall, lazyClient } from "./lazy.ts";
import { type TtlCacheEntry, cachedWithTtl } from "./ttl-cache.ts";
import type { ScoutMeshOverview } from "../lib/core/mesh/overview.ts";
import type { loadScoutMachineInventory } from "../lib/core/mesh/recent.ts";
import type { loadCliCrewWhoAmISummary } from "../lib/core/crew.ts";
import { resolveScoutBrokerUrl } from "../lib/core/broker/url.ts";
import { resolveScoutSenderId } from "../lib/core/broker/sender.ts";

// Loaded by the first tool call that needs them. See lazy.ts.
const agentDirectory = deferred(() => import("./agent-directory.ts"));
const agents = deferred(() => import("../lib/core/agents.ts"));
const ask = deferred(() => import("../lib/core/broker/ask.ts"));
const askInline = deferred(() => import("../lib/core/broker/ask-inline.ts"));
export const loadAskContextSplice = deferred(() => import("../lib/core/broker/context-splice.ts"));
const board = deferred(() => import("../lib/core/broker/board.ts"));
const crew = deferred(() => import("../lib/core/crew.ts"));
const flights = deferred(() => import("../lib/core/broker/flights.ts"));
const ledgerSource = deferred(() => import("./apps/ledger-source.ts"));
const labels = deferred(() => import("../lib/core/broker/labels.ts"));
const messages = deferred(() => import("../lib/core/broker/messages.ts"));
const meshInventory = deferred(() => import("../lib/core/mesh/recent.ts"));
const meshMachines = deferred(() => import("../lib/core/mesh/machine-selector.ts"));
const meshOverview = deferred(() => import("../lib/core/mesh/overview.ts"));
const runtimeRead = deferred(() => import("../lib/core/runtime-read.ts"));
const runtimeTools = deferred(() => import("./runtime-tools.ts"));
const service = deferred(() => import("../lib/core/broker/service.ts"));
const spine = deferred(() => import("../lib/core/broker/spine-client.ts"));
const tail = deferred(() => import("../lib/core/tail.ts"));
const transport = deferred(() => import("../lib/core/broker/transport.ts"));

/** One value, so a tool can tell the default handler from an injected one. */
export const defaultScoutAskHandler: ScoutMcpDependencies["scoutAskHandler"] =
  lazyCall(ask, "scoutAskHandler");
export const waitInlineForAskReceipt = lazyCall(askInline, "waitInlineForAskReceipt");

/** Keep the first Ask and its recovery path available from the moment the shared listener opens. */
export async function loadAskModules(): Promise<void> {
  await Promise.all([ask(), askInline(), loadAskContextSplice(), flights(), runtimeRead(), crew()]);
}

export function defaultScoutMcpDependencies(
  env: NodeJS.ProcessEnv,
): ScoutMcpDependencies {
  return {
    openWorkPage: async (url) => {
      const opener = process.platform === "darwin" ? "/usr/bin/open"
        : process.platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY) ? "xdg-open" : null;
      if (!opener) return false;
      // The card handler already rebuilt this URL on the configured local origin.
      // execSystemFile maps single-argument openers to scoutd's file-only reveal.open.
      const { execProbeFile } = await runtimeTools();
      const timeoutMs = 5_000;
      const args = process.platform === "darwin" ? ["-u", url] : [url];
      const result = await execProbeFile({
        probeId: "scout_work_open", startedAt: Date.now(), timeoutMs, signal: AbortSignal.timeout(timeoutMs),
      }, opener, args);
      return result.exitCode === 0;
    },
    replyTask: async (input) => (await messages()).replyToScoutTask(input),
    submitFeedback: async (feedback) => (await runtimeTools()).submitDiagnosticReport(feedback),
    resolveSenderId: async (senderId, currentDirectory, scopedEnv) => {
      // MCP never claims the operator: an operator result, whether resolved or
      // supplied by the model as senderId, becomes this session's agent id.
      const resolved = await resolveScoutSenderId(senderId, currentDirectory, scopedEnv);
      if (!isMcpOperatorSender(resolved)) return resolved;
      if (senderId?.trim()) {
        const sessionSender = await resolveScoutSenderId(undefined, currentDirectory, scopedEnv);
        if (!isMcpOperatorSender(sessionSender)) return sessionSender;
      }
      return mcpSessionAgentId(currentDirectory, scopedEnv);
    },
    resolveBrokerUrl: () => resolveScoutBrokerUrl(env),
    loadMessages: async (input) => (await messages()).loadScoutMessages(input),
    readBrokerFeed: async (input) => (await messages()).readScoutBrokerFeed(input),
    readTailEvents: async (input) => (await tail()).readScoutTailEvents(input),
    searchAgents: async (input) => (await agentDirectory()).searchScoutAgentsForMcp({ ...input, env: input.env ?? env }),
    resolveAgent: async (input) => (await agentDirectory()).resolveScoutAgentForMcp({ ...input, env }),
    createAgentCard: async ({
      projectPath,
      agentName,
      displayName,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
      currentDirectory,
      createdById,
      oneTimeUse,
      ttlMs,
    }) =>
      (await agents()).createScoutAgentCard({
        projectPath,
        agentName,
        displayName,
        harness,
        model,
        provider,
        reasoningEffort,
        permissionProfile,
        currentDirectory,
        createdById,
        oneTimeUse,
        ttlMs,
      }),
    startAgent: async ({
      projectPath,
      agentName,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
      currentDirectory,
    }) =>
      (await agents()).upScoutAgent({
        projectPath,
        agentName,
        harness,
        model,
        provider,
        reasoningEffort,
        permissionProfile,
        currentDirectory,
      }),
    attachCurrentLocalSession: async ({
      externalSessionId,
      transport,
      currentDirectory,
      projectRoot,
      agentId,
      alias,
      displayName,
      liveTerminal,
    }) =>
      (await service()).attachScoutManagedLocalSession({
        externalSessionId,
        transport,
        currentDirectory,
        projectRoot,
        agentId,
        alias,
        displayName,
        liveTerminal,
      }),
    detectCurrentLiveTerminalSession: async () => (await runtimeTools()).detectCurrentLiveTerminalSession(),
    sendMessage: async ({
      requestId,
      senderId,
      body,
      targetLabel,
      channel,
      shouldSpeak,
      currentDirectory,
      source,
      wake,
      operatorSignal,
      aliasScope,
    }) =>
      (await service()).sendScoutMessage({
        requestId,
        senderId,
        body,
        targetLabel,
        channel,
        shouldSpeak,
        currentDirectory,
        source,
        wake,
        operatorSignal,
        aliasScope,
      }),
    sendMessageToAgentIds: async ({
      senderId,
      body,
      targetAgentIds,
      channel,
      shouldSpeak,
      currentDirectory,
      source,
    }) =>
      (await service()).sendScoutMessageToAgentIds({
        senderId,
        body,
        targetAgentIds,
        channel,
        shouldSpeak,
        currentDirectory,
        source,
      }),
    replyMessage: async ({
      requestId,
      completion,
      senderId,
      body,
      conversationId,
      replyToMessageId,
      shouldSpeak,
      attachments,
      currentDirectory,
      source,
    }) =>
      (await service()).replyToScoutMessage({
        requestId,
        completion,
        senderId,
        body,
        conversationId,
        replyToMessageId,
        shouldSpeak,
        attachments,
        currentDirectory,
        source,
      }),
    scoutAskHandler: defaultScoutAskHandler,
    askQuestion: async ({
      senderId,
      targetLabel,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      replyToRootSessionId,
      traceparent,
      replyMode,
      currentDirectory,
      source,
      aliasScope,
    }) =>
      (await service()).askScoutQuestion({
        senderId,
        targetLabel,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        replyToRootSessionId,
        traceparent,
        replyMode,
        currentDirectory,
        source,
        aliasScope,
      }),
    askAgentById: async ({
      senderId,
      targetAgentId,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      replyToRootSessionId,
      traceparent,
      replyMode,
      currentDirectory,
      source,
    }) =>
      (await service()).askScoutAgentById({
        senderId,
        targetAgentId,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        replyToRootSessionId,
        traceparent,
        replyMode,
        currentDirectory,
        source,
      }),
    askSessionById: async ({
      senderId,
      targetSessionId,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      replyToRootSessionId,
      traceparent,
      replyMode,
      currentDirectory,
      source,
    }) =>
      (await service()).askScoutSessionById({
        senderId,
        targetSessionId,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        replyToRootSessionId,
        traceparent,
        replyMode,
        currentDirectory,
        source,
      }),
    updateWorkItem: async (input) => (await board()).updateScoutWorkItem(input),
    moveWorkItem: async (input) => (await board()).moveScoutWorkItem(input),
    reviewWorkMove: async (input) => (await board()).reviewScoutWorkMove(input),
    readWorkLifecycles: async (workId) => (await board()).readScoutWorkLifecycles(workId),
    waitForFlight: async (baseUrl, flightId, options) =>
      (await flights()).waitForScoutFlight(baseUrl, flightId, options),
    getFlight: async (baseUrl, flightId) => (await flights()).loadScoutFlight(baseUrl, flightId),
    getInvocationLifecycle: async (baseUrl, invocationId) =>
      (await flights()).loadScoutInvocationLifecycle(baseUrl, invocationId),
    getInvocationContext: async (baseUrl, invocationId) => {
      const snapshot = await (await transport()).loadScoutInvocationSnapshot(baseUrl, invocationId);
      if (!snapshot?.invocation) return null;
      return {
        prompt: typeof snapshot.invocation.task === "string" ? snapshot.invocation.task : null,
        targetNodeId: snapshot.invocation.targetNodeId ?? null,
      };
    },
    getLocalNode: async (baseUrl) => {
      try {
        const client = (await spine()).createCliSpineClient(baseUrl);
        const { head } = await client.head();
        if (!head.nodeId) return null;
        try {
          const { record } = await client.get<{ id?: string; name?: string; hostName?: string }>("node", head.nodeId);
          return {
            id: record.id ?? head.nodeId,
            name: record.name ?? null,
            hostName: record.hostName ?? null,
          };
        } catch {
          return { id: head.nodeId, name: null, hostName: null };
        }
      } catch {
        return null;
      }
    },
    ledgerReads: (baseUrl) => lazyClient(async () => (await ledgerSource()).ledgerReads(baseUrl)),
    readLabelBrief: async (label, baseUrl) => (await labels()).readScoutLabelBrief(label, baseUrl),
    readLabelCancelTargets: async (label, requesterId, baseUrl) => (await labels()).readScoutLabelCancelTargets(label, requesterId, baseUrl),
    readLabelFeed: async (label, baseUrl, options) =>
      (await labels()).readScoutLabelFeed(label, options, baseUrl),
    loadMeshOverview: (() => {
      const overviewCache = new Map<string, TtlCacheEntry<ScoutMeshOverview>>();
      const inventoryCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof loadScoutMachineInventory>>>>();
      return async (machine?: string, loadOptions?: { requireUnique?: boolean; skipStale?: boolean }) => {
        const suffix = `${loadOptions?.requireUnique ? ":u" : ""}${loadOptions?.skipStale ? ":s" : ""}`;
        const key = `${machine?.trim().toLowerCase() || "__all__"}${suffix}`;
        let inv: Awaited<ReturnType<typeof loadScoutMachineInventory>> | undefined;
        if (machine) {
          inv = await cachedWithTtl(inventoryCache, "inv", 10_000, async () => (await meshInventory()).loadScoutMachineInventory());
          const nodes = Object.values({ ...inv.knownNodes, [inv.localNode.id]: inv.localNode });
          const { resolveScoutMachines } = await meshMachines();
          let matches: ReturnType<typeof resolveScoutMachines>;
          try {
            matches = resolveScoutMachines(nodes, machine);
          } catch {
            return { machines: [], howTo: "" };
          }
          if (matches.length === 0 || (loadOptions?.requireUnique && matches.length !== 1)) {
            return { machines: [], howTo: "" };
          }
        }
        return cachedWithTtl(
          overviewCache,
          key,
          5_000,
          async () => (await meshOverview()).loadScoutMeshOverview(
            machine ? { machine, ...loadOptions } : {},
            inv ? { inventory: inv } : {},
          ),
        );
      };
    })(),
    loadCrewSummary: (() => {
      const crewCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof loadCliCrewWhoAmISummary>>>>();
      return (input) => cachedWithTtl(
        crewCache,
        `${input.currentDirectory}::${input.env.OPENSCOUT_CREW_ROLE?.trim() ?? ""}`,
        15_000,
        async () => (await crew()).loadCliCrewWhoAmISummary({
          currentDirectory: input.currentDirectory,
          env: input.env,
          hostTimeoutMs: 800,
        }),
      );
    })(),
    readSessionRadar: async (input, envOverride) => (await runtimeRead()).readObservedSessionRadar({ env: envOverride ?? env }, input),
    readSessionFleetRadar: async (input) => (await runtimeRead()).readObservedSessionFleetRadar({ env }, input),
    readSessionBrief: async (input) => (await runtimeRead()).readObservedSessionBrief({ env }, input),
  };
}
