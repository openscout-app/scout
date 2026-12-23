import type { ScoutMcpDependencies } from "./schemas.ts";
import { isMcpOperatorSender, mcpSessionAgentId } from "./helpers.ts";
import {
  type TtlCacheEntry,
  cachedWithTtl,
  searchScoutAgentsForMcp,
  resolveScoutAgentForMcp,
} from "./agent-directory.ts";
import { execSystemFile, submitDiagnosticReport } from "@openscout/runtime/setup";
import { replyToScoutTask } from "../lib/core/broker/messages.ts";
import {
  askScoutAgentById,
  askScoutQuestion,
  askScoutSessionById,
  attachScoutManagedLocalSession,
  sendScoutMessage,
  sendScoutMessageToAgentIds,
  replyToScoutMessage,
} from "../lib/core/broker/service.ts";
import {
  loadScoutFlight,
  loadScoutInvocationLifecycle,
  waitForScoutFlight,
} from "../lib/core/broker/flights.ts";
import { loadScoutInvocationSnapshot } from "../lib/core/broker/transport.ts";
import { loadScoutMessages, readScoutBrokerFeed } from "../lib/core/broker/messages.ts";
import {
  readScoutLabelFeed,
  readScoutLabelBrief,
  readScoutLabelCancelTargets,
} from "../lib/core/broker/labels.ts";
import { resolveScoutBrokerUrl } from "../lib/core/broker/url.ts";
import { resolveScoutSenderId } from "../lib/core/broker/sender.ts";
import {
  updateScoutWorkItem,
  moveScoutWorkItem,
  reviewScoutWorkMove,
  readScoutWorkLifecycles,
} from "../lib/core/broker/board.ts";
import { createCliSpineClient } from "../lib/core/broker/spine-client.ts";
import { loadScoutMeshOverview, type ScoutMeshOverview } from "../lib/core/mesh/overview.ts";
import { loadScoutMachineInventory } from "../lib/core/mesh/recent.ts";
import { resolveScoutMachines } from "../lib/core/mesh/machine-selector.ts";
import { loadCliCrewWhoAmISummary } from "../lib/core/crew.ts";
import { detectCurrentLiveTerminalSession } from "@openscout/runtime/harnesses";
import { createScoutAgentCard, upScoutAgent } from "../lib/core/agents.ts";
import { readScoutTailEvents } from "../lib/core/tail.ts";
import { scoutAskHandler as defaultScoutAskHandler } from "../lib/core/broker/ask.ts";
import { readObservedSessionBrief, readObservedSessionFleetRadar, readObservedSessionRadar } from "../lib/core/runtime-read.ts";

export function defaultScoutMcpDependencies(
  env: NodeJS.ProcessEnv,
): ScoutMcpDependencies {
  return {
    openWorkPage: async (url) => {
      const opener = process.platform === "darwin" ? "/usr/bin/open"
        : process.platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY) ? "xdg-open" : null;
      if (!opener) return false;
      const result = await execSystemFile(opener, [url], { timeoutMs: 5_000 });
      return result.exitCode === 0;
    },
    replyTask: replyToScoutTask,
    submitFeedback: (feedback) => submitDiagnosticReport(feedback),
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
    loadMessages: (input) => loadScoutMessages(input),
    readBrokerFeed: (input) => readScoutBrokerFeed(input),
    readTailEvents: (input) => readScoutTailEvents(input),
    searchAgents: (input) => searchScoutAgentsForMcp({ ...input, env: input.env ?? env }),
    resolveAgent: (input) => resolveScoutAgentForMcp({ ...input, env }),
    createAgentCard: ({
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
      createScoutAgentCard({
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
    startAgent: ({
      projectPath,
      agentName,
      harness,
      model,
      provider,
      reasoningEffort,
      permissionProfile,
      currentDirectory,
    }) =>
      upScoutAgent({
        projectPath,
        agentName,
        harness,
        model,
        provider,
        reasoningEffort,
        permissionProfile,
        currentDirectory,
      }),
    attachCurrentLocalSession: ({
      externalSessionId,
      transport,
      currentDirectory,
      projectRoot,
      agentId,
      alias,
      displayName,
      liveTerminal,
    }) =>
      attachScoutManagedLocalSession({
        externalSessionId,
        transport,
        currentDirectory,
        projectRoot,
        agentId,
        alias,
        displayName,
        liveTerminal,
      }),
    detectCurrentLiveTerminalSession: () => detectCurrentLiveTerminalSession(),
    sendMessage: ({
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
      sendScoutMessage({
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
    sendMessageToAgentIds: ({
      senderId,
      body,
      targetAgentIds,
      channel,
      shouldSpeak,
      currentDirectory,
      source,
    }) =>
      sendScoutMessageToAgentIds({
        senderId,
        body,
        targetAgentIds,
        channel,
        shouldSpeak,
        currentDirectory,
        source,
      }),
    replyMessage: ({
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
      replyToScoutMessage({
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
    askQuestion: ({
      senderId,
      targetLabel,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      traceparent,
      replyMode,
      currentDirectory,
      source,
      aliasScope,
    }) =>
      askScoutQuestion({
        senderId,
        targetLabel,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        traceparent,
        replyMode,
        currentDirectory,
        source,
        aliasScope,
      }),
    askAgentById: ({
      senderId,
      targetAgentId,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      traceparent,
      replyMode,
      currentDirectory,
      source,
    }) =>
      askScoutAgentById({
        senderId,
        targetAgentId,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        traceparent,
        replyMode,
        currentDirectory,
        source,
      }),
    askSessionById: ({
      senderId,
      targetSessionId,
      body,
      workItem,
      channel,
      shouldSpeak,
      labels,
      replyToSessionId,
      replyToSessionHarness,
      traceparent,
      replyMode,
      currentDirectory,
      source,
    }) =>
      askScoutSessionById({
        senderId,
        targetSessionId,
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId,
        replyToSessionHarness,
        traceparent,
        replyMode,
        currentDirectory,
        source,
      }),
    updateWorkItem: (input) => updateScoutWorkItem(input),
    moveWorkItem: (input) => moveScoutWorkItem(input),
    reviewWorkMove: (input) => reviewScoutWorkMove(input),
    readWorkLifecycles: (workId) => readScoutWorkLifecycles(workId),
    waitForFlight: (baseUrl, flightId, options) =>
      waitForScoutFlight(baseUrl, flightId, options),
    getFlight: (baseUrl, flightId) => loadScoutFlight(baseUrl, flightId),
    getInvocationLifecycle: (baseUrl, invocationId) =>
      loadScoutInvocationLifecycle(baseUrl, invocationId),
    getInvocationContext: async (baseUrl, invocationId) => {
      const snapshot = await loadScoutInvocationSnapshot(baseUrl, invocationId);
      if (!snapshot?.invocation) return null;
      return {
        prompt: typeof snapshot.invocation.task === "string" ? snapshot.invocation.task : null,
        targetNodeId: snapshot.invocation.targetNodeId ?? null,
      };
    },
    getLocalNode: async (baseUrl) => {
      try {
        const client = createCliSpineClient(baseUrl);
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
    readLabelBrief: (label, baseUrl) => readScoutLabelBrief(label, baseUrl),
    readLabelCancelTargets: (label, requesterId, baseUrl) => readScoutLabelCancelTargets(label, requesterId, baseUrl),
    readLabelFeed: (label, baseUrl, options) =>
      readScoutLabelFeed(label, options, baseUrl),
    loadMeshOverview: (() => {
      const overviewCache = new Map<string, TtlCacheEntry<ScoutMeshOverview>>();
      const inventoryCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof loadScoutMachineInventory>>>>();
      return async (machine?: string, loadOptions?: { requireUnique?: boolean; skipStale?: boolean }) => {
        const suffix = `${loadOptions?.requireUnique ? ":u" : ""}${loadOptions?.skipStale ? ":s" : ""}`;
        const key = `${machine?.trim().toLowerCase() || "__all__"}${suffix}`;
        let inv: Awaited<ReturnType<typeof loadScoutMachineInventory>> | undefined;
        if (machine) {
          inv = await cachedWithTtl(inventoryCache, "inv", 10_000, () => loadScoutMachineInventory());
          const nodes = Object.values({ ...inv.knownNodes, [inv.localNode.id]: inv.localNode });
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
          () => loadScoutMeshOverview(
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
        () => loadCliCrewWhoAmISummary({
          currentDirectory: input.currentDirectory,
          env: input.env,
          hostTimeoutMs: 800,
        }),
      );
    })(),
    readSessionRadar: (input, envOverride) => readObservedSessionRadar({ env: envOverride ?? env }, input),
    readSessionFleetRadar: (input) => readObservedSessionFleetRadar({ env }, input),
    readSessionBrief: (input) => readObservedSessionBrief({ env }, input),
  };
}
