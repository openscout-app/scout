import { workerRouteFormatter, workStartRefusal } from "../../lib/work-route.ts";
import { formatWorkCoverage } from "../../lib/work-coverage.ts";
import { formatPlanMachines } from "../../lib/machine-context.ts";
import { SCOUT_INCLUDE_HEADER, parseRunContractInput, type ObservedSessionRadarRow } from "@openscout/protocol";
import { requireRunContracts, requireWatchSetups, requireWorkCoverage } from "../../lib/core/broker/contract-capability.ts";
import {
  REPLY_MODE_VALUES,
  LOCAL_AGENT_HARNESS_VALUES,
  createAgentPickerFieldMeta,
  createToolUiMeta,
  targetLabelInputSchema,
  targetAgentIdInputSchema,
  targetSessionIdInputSchema,
  projectPathInputSchema,
  workItemInputSchema,
  completionRequestSchema,
  completionRelationSchema,
  askResultSchema,
  askReceiptSchema,
  invocationLookupResultSchema,
} from "../schemas.ts";
import {
  resolveMcpSenderId,
  createPlainTextContent,
  renderSwarmLinkText,
  renderFollowLinkText,
  renderMcpAskSummary,
  buildReactiveWaitGuidance,
  renderMcpAskPrimitiveSummary,
  resolveAskReplyMode,
  areMcpReplyNotificationsEnabled,
  resolveMcpReplyToSessionId,
  resolveMcpReplyToSessionHarness,
  resolveMcpReplyToRootSessionId,
  workUrlFor,
  resolveAskSwarmId,
  buildScoutFollowArtifacts,
  loadInvocationLifecycleForFlight,
  waitForFlightForMcp,
  buildInvocationLookupContent,
  renderInvocationLookupSummary,
  scheduleScoutReplyNotification,
  resolveToolCurrentDirectory,
} from "../helpers.ts";
import { buildExactTargetIdsDiagnostic } from "../target-text.ts";
import { defaultScoutAskHandler, loadAskContextSplice, waitInlineForAskReceipt } from "../default-dependencies.ts";
import { lazyCall } from "../lazy.ts";
import type { McpServerContext } from "../context.ts";
import type { BuiltContextSplice } from "../../lib/core/broker/context-splice.ts";
import { isRemoteA2AUrl } from "../../lib/core/a2a/url.ts";
import { randomUUID } from "node:crypto";
import {
  flightSettlesAsk,
  parseScoutComposerRouteTarget,
  resolveRuntimeProfileFromTo,
  validateTaskAsk,
  WORK_PLAN_MODES,
  type WorkPlanSpec,
  type WorkStartResponse,
  parseScoutRuntimeSpec,
  normalizeScoutLaunchableHarness,
  SCOUT_RUNTIME_HARNESS_ALIASES,
  SCOUT_REASONING_EFFORTS,
  SCOUT_RESERVED_RUNTIME_PROFILE_IDS,
} from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { prepareDecision, readDecisionFile } from "../../lib/core/decision-file.ts";
import { readTaskCallbackFile, resolveMcpPromptBody } from "../../lib/core/input-file.ts";
import { readTaskImage } from "../../lib/core/task-image.ts";
import {
  BrokerTransientError,
  classifyAskReceiptErrorOrigin,
  formatTargetHarnessError,
  isBrokerTransientFailure,
} from "../../lib/core/broker/broker-capability.ts";
import { executeDirectHarnessFallback, canRetryLocalAsk, resolveDirectHarnessFallbackPlan } from "../../lib/core/broker/direct-fallback.ts";
import { askRuntimeWithRetry } from "../../lib/core/broker/ask-runtime-retry.ts";
import {
  lookupScoutAskRequestReceipt,
  recoverScoutAskRequestReceipt,
  resolveEffectiveAskRequesterId,
  resolveWaitReceiptRequesterCandidates,
} from "../../lib/core/broker/request-receipt.ts";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import { isScoutFlightWaitTimeoutError, ScoutFlightWaitError } from "@openscout/runtime/client";
import { skillClient, skillAskReceipt } from "../../lib/core/broker/skill-client.ts";
import { SCOUT_FLIGHT_TAIL_TOOL_META } from "../mcp-apps.ts";
import type { LedgerMark, LedgerRow } from "../apps/ledger-row.ts";
import { cleanTitle, compactActor, compactTarget, firstSentence, inferTargetHarness, shortSessionRef } from "../apps/ledger.ts";
import { harnessKey, harnessName } from "../apps/ui-kit.ts";
import { cachedWithTtl, type TtlCacheEntry } from "../ttl-cache.ts";
import { basename, resolve } from "node:path";
import * as z from "zod/v4";
import { DEFAULT_INLINE_ASK_TIMEOUT_SECONDS, MAX_INLINE_ASK_TIMEOUT_SECONDS, nativeSessionUuid, type ScoutAskCommand, type ScoutAskReceipt } from "../../lib/core/broker/ask-types.ts";
import { resolveExplicitSessionId } from "../../lib/session-env.ts";

const runContractField = z.record(z.string(), z.unknown()).optional()
  .describe("scout.run-contract/v1: doneWhen, writer, mode, budgets. Omit acceptance to bind requester; omit writer.ownerId on asks to bind target. Plans require one root writer.");

const buildStartSuggestionForTarget = lazyCall(() => import("../agent-directory.ts"), "buildStartSuggestionForTarget");
const diagnosePreciseTargetLabel = lazyCall(() => import("../agent-directory.ts"), "diagnosePreciseTargetLabel");
const formatWatch = lazyCall(() => import("../../lib/watch-flags.ts"), "formatWatch");
const reportFallbackRun = lazyCall(() => import("../../lib/core/broker/transport.ts"), "reportFallbackRun");
const resolveCliCrewRoleForAsk = lazyCall(() => import("../../lib/core/crew.ts"), "resolveCliCrewRoleForAsk");

const PROFILE_HARNESS_HINTS: Record<string, string> = {
  opus: "claude",
  sonnet: "claude",
  haiku: "claude",
  fable: "codex",
  kimi: "kimi",
  grok: "grok",
};

type RadarTargetHint = {
  title: string | null;
  harness: string | null;
  model: string | null;
  repoName: string | null;
  nativeSessionId: string | null;
};

const RADAR_HINT_TTL_MS = 5_000;
const RADAR_HINT_TIMEOUT_MS = 250;

export function registerAskAndWaitTools(ctx: McpServerContext): void {
  const radarCache = new Map<string, TtlCacheEntry<ObservedSessionRadarRow[]>>();

  async function lookupRadarTargetHint(
    targetAgentId: string | null | undefined,
    targetSessionId: string | null | undefined,
  ): Promise<RadarTargetHint | null> {
    if (ctx.remotePrincipal) return null;
    if (ctx.deps.scoutAskHandler !== defaultScoutAskHandler && !ctx.hasCustomBrokerSectionDeps) return null;
    if (!ctx.deps.readSessionRadar) return null;
    const rawAgent = targetAgentId?.trim() || "";
    const bareAgent = rawAgent.split(".")[0] || "";
    const rawSession = targetSessionId?.trim().replace(/^session:/i, "") || "";
    if (!bareAgent && !rawSession) return null;

    const env = ctx.call().env;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolvePromise) => {
      timer = setTimeout(() => resolvePromise(null), RADAR_HINT_TIMEOUT_MS);
    });
    const load = cachedWithTtl(
      radarCache,
      "local-radar",
      RADAR_HINT_TTL_MS,
      async () => (await ctx.deps.readSessionRadar!({ limit: 80 }, env)).sessions ?? [],
      false,
      4,
    ).catch(() => null);
    const sessions = await Promise.race([load, deadline]).finally(() => clearTimeout(timer));
    if (!sessions?.length) return null;

    const hit = sessions.find((row) => {
      const nativeId = row.identity?.nativeSessionId?.trim() || "";
      if (rawSession && (nativeId === rawSession || `session-${nativeId}` === rawSession)) return true;
      if (bareAgent && nativeId && (bareAgent === nativeId || bareAgent.endsWith(`-${nativeId}`))) return true;
      return (row.links ?? []).some((link) => {
        const linked = link.id?.trim() || "";
        const bareLinked = linked.split(".")[0] || "";
        return Boolean(
          (bareAgent && (linked === rawAgent || bareLinked === bareAgent))
          || (rawSession && (linked === rawSession || bareLinked === rawSession)),
        );
      });
    });
    if (!hit) return null;
    return {
      title: cleanTitle(hit.title) ?? cleanTitle(hit.goal) ?? null,
      harness: hit.identity?.harness ?? null,
      model: hit.model ?? null,
      repoName: hit.repoName ?? (hit.cwd ? basename(hit.cwd) : null),
      nativeSessionId: hit.identity?.nativeSessionId ?? null,
    };
  }
  const askConfig = {
      title: "Ask",
      description: "Create a task and return on acceptance. Pick one route: `to`, `operator`, `channel` (FYI only), `projectPath` (+ `on` for another mesh machine), `ref` (follow-up/cancel/steer), or `continue` (successor). `fyi=true` sends a message without a task; `cancel=true` or `steer=true` requires `ref`; `notify=true` pings the operator when ready. Wait with `wait`.",
      inputSchema: z.object({
        operator: z.boolean().optional(), ref: z.string().min(1).optional(), continue: z.string().min(1).optional(),
        cancel: z.boolean().optional(), steer: z.boolean().optional(), fyi: z.boolean().optional(), notify: z.boolean().optional(),
        defaultAction: z.string().min(1).optional(), options: z.array(z.string().min(1)).optional(),
        permission: z.boolean().optional(), because: z.string().min(1).optional(), window: z.number().positive().optional(),
        skill: z.string().min(1).optional().describe("Registered Scout skill on worker host (new agent asks only)."),
        callback: z.string().min(1).optional().describe("Local JS module path run sandboxed on task completion (`export default ({ result, scout }) => ...`)."),
        image: z.string().optional().describe("Local image path."),
        decision: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional().describe("Operator tasks only: decision card object or local JSON path (2-3 options A/B/C, door one_way|two_way)."),
        subject: z.object({ kind: z.literal("show"), itemId: z.string().min(1), showId: z.string().min(1) }).strict().optional().describe("Operator tasks only: `{ kind: 'show', itemId, showId }` from `show`."),
        completion: completionRequestSchema.optional().describe("Require explicit final reply (exact local/session targets; needs requestId)."),
        relation: completionRelationSchema.optional().describe("Join child work or continue parent flight (needs requestId)."),
        requestId: z.string().min(1).max(256).optional().describe("Caller-supplied idempotency key; pass one so retries or wait can recover accepted asks after a transport disconnect."),
        to: z
          .string()
          .min(1)
          .optional()
          .describe("Agent id, label, profile (fable/opus/kimi/grok/deepseek), canonical session ref (<nodeId>/<harness>/<sessionId> from search/session_radar/session_peek), session address (sess.<token>@<host>), bare session UUID, target:<name>, or ⌖name. Pass session='fork' to branch a live terminal session without interrupting it."),
        targetSessionId: targetSessionIdInputSchema,
        projectPath: projectPathInputSchema,
        on: z
          .string()
          .min(1)
          .optional()
          .describe("Mesh machine name, e.g. build-host (requires `projectPath` when starting fresh work on that host, or scopes an exact session target to that host; list via `search({ scope: \"hosts\" })`)."),
        aliasProject: z.string().optional().describe("Project root for `to=alias:<name>`."),
        aliasHost: z.string().optional().describe("Authority node for `to=alias:<name>`."),
        body: z.string().min(1).optional().describe("Inline prompt text (omit when passing promptFile)."),
        promptFile: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe("Absolute path to a local UTF-8 brief/markdown file (<= 512 KiB, regular non-symlink file; allows scratch/tmp/repo paths; local clients only)."),
        attachDiff: z
          .union([z.boolean(), z.string().min(1).max(200)])
          .optional()
          .describe("Splice caller-side git diff (true for HEAD, or a git rev range) sealed with SHA-256 (local clients only)."),
        attachFiles: z
          .array(z.string().min(1).max(512))
          .max(16)
          .optional()
          .describe("Splice caller-side repo-contained text files sealed with SHA-256 (local clients only; secret files and escapes rejected)."),
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        traceparent: z.string().optional().describe("W3C traceparent for correlation."),
        replyToSessionId: z.string().optional().describe("Requester session id for replies (auto-detected when omitted)."),
        labels: z.array(z.string()).optional().describe("Tags for grouping/cancelling tasks."),
        runContract: runContractField,
        workItem: workItemInputSchema.extend({ runContract: z.never().optional() }).optional(),
        channel: z.string().optional(),
        replyMode: z
          .enum(REPLY_MODE_VALUES)
          .describe(`'notify' (default, returns ids immediately), 'inline' (waits up to ${MAX_INLINE_ASK_TIMEOUT_SECONDS}s), or 'none'.`)
          .optional(),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(MAX_INLINE_ASK_TIMEOUT_SECONDS)
          .optional()
          .describe(`Inline wait budget in seconds (default ${DEFAULT_INLINE_ASK_TIMEOUT_SECONDS}, max ${MAX_INLINE_ASK_TIMEOUT_SECONDS}).`),
        runtime: z.string().optional().describe("RuntimeSpec: harness[/model[/effort]]."),
        role: z.string().min(1).optional().describe("Crew role from crew.json; overridden by explicit runtime or to."),
        profile: z.string().trim().min(1).max(64).optional().describe(`Launch profile: ${SCOUT_RESERVED_RUNTIME_PROFILE_IDS.join(", ")}, or a user profile added with execute profiles.add.`),
        harness: z.enum([...LOCAL_AGENT_HARNESS_VALUES, ...Object.keys(SCOUT_RUNTIME_HARNESS_ALIASES)]).optional(),
        model: z.string().min(1).optional(),
        reasoningEffort: z.enum(SCOUT_REASONING_EFFORTS).optional(),
        placement: z
          .enum(["background", "foreground", "attached", "sandboxed"])
          .optional()
          .describe("Session placement: background (default), foreground, attached, or sandboxed."),
        executionMode: z
          .enum(["work", "workload"])
          .optional()
          .describe("'work' (default, personal) vs. 'workload' (automated, WAG-scoped)."),
        workload: z
          .string()
          .min(1)
          .refine(
            (value) => /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(value) && !value.includes(".."),
            "invalid workload slug",
          )
          .optional()
          .describe("Workload slug (implies executionMode='workload')."),
        sandbox: z
          .union([
            z.string().min(1).refine(
              (value) => value === "none" || /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
              "invalid sandbox profile name",
            ),
            z.object({
              profile: z.string().min(1).refine(
                (value) => value === "none" || /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
                "invalid sandbox profile name",
              ).optional(),
              require: z.object({
                boundary: z.array(z.enum(["none", "process", "container", "vm", "remote_vm"])).optional(),
                sharedKernelWithHost: z.literal(false).optional(),
                filesystem: z.enum(["host_shared", "readonly_bind", "copy_in"]).optional(),
                network: z.enum(["open", "egress_allowlist", "none"]).optional(),
                hostLoopbackReachable: z.literal(false).optional(),
                lanReachable: z.literal(false).optional(),
                tailnetReachable: z.literal(false).optional(),
                credentials: z.array(z.enum(["host_ambient", "proxied", "sandbox_signin", "injected_bearer", "none"])).optional(),
                gui: z.enum(["none", "virtual_display", "macos_desktop"]).optional(),
                ports: z.boolean().optional(),
              }).strict().optional(),
            }).strict(),
          ])
          .optional()
          .describe("Sandbox profile name or `{ profile, require }` policy."),
        workspace: z.enum(["same", "new_worktree"]).optional(),
        session: z.enum(["reuse", "new", "fork"]).optional().describe("Session reuse hint: 'reuse' (default), 'new' (fresh session), or 'fork' (branch a live observed session non-destructively without interrupting its terminal)."),
        wait: z.boolean().optional().describe("Alias for replyMode='inline'."),
      }).strict(),
      outputSchema: askReceiptSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: ctx.codex ? undefined : {
        ...createToolUiMeta({
          to: createAgentPickerFieldMeta({
            selection: "single",
            valueField: "label",
            resolveTool: "agent_resolve",
          }),
        }),
        ...SCOUT_FLIGHT_TAIL_TOOL_META,
      },
    };
  const handleAsk = async ({
      requestId,
      runContract: contractInput,
      operator, ref, continue: predecessor, cancel, steer, fyi, notify, defaultAction, options: answerOptions, permission, because, skill, window, callback, image, decision, subject,
      completion,
      relation,
      to,
      targetSessionId,
      projectPath,
      on: onHost,
      aliasProject,
      aliasHost,
      body: rawBody,
      promptFile,
      attachDiff,
      attachFiles,
      currentDirectory,
      senderId,
      replyToSessionId,
      traceparent,
      labels,
      workItem,
      channel,
      replyMode,
      timeoutSeconds,
      runtime,
      role,
      profile,
      harness: inputHarness,
      model,
      reasoningEffort,
      placement,
      executionMode: inputExecutionMode,
      workload: inputWorkload,
      sandbox: inputSandbox,
      workspace,
      session,
      wait,
    }: z.infer<typeof askConfig.inputSchema>,
    extra?: { _meta?: Record<string, unknown> }) => {
      if (inputExecutionMode === "work" && inputWorkload) {
        throw new Error("executionMode='work' cannot be combined with a workload slug.");
      }
      const resolvedExecutionMode = inputExecutionMode ?? (inputWorkload ? "workload" : undefined);
      if ((completion || relation) && !requestId?.trim()) {
        throw new Error("Explicit completion asks require a stable requestId; reuse it when retrying.");
      }
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        ctx.deps,
        senderId,
        resolvedCurrentDirectory,
        ctx.call().env,
      );
      const runContract = contractInput === undefined ? undefined : parseRunContractInput(contractInput, { ask: true, executionMode: resolvedExecutionMode, workload: inputWorkload });
      if (runContract && (operator || ref || predecessor || fyi || (workItem?.acceptanceState && workItem.acceptanceState !== "pending")
        || workItem?.metadata?.runState !== undefined)) {
        throw new Error("runContract requires a new agent ask with pending acceptance and no caller-supplied runState");
      }
      const allowMetaSession = !ctx.remotePrincipal;
      const resolvedReplyToSessionId = resolveMcpReplyToSessionId(
        replyToSessionId,
        ctx.call().env,
        extra?._meta,
        { allowMeta: allowMetaSession },
      );
      const resolvedReplyToSessionHarness = resolveMcpReplyToSessionHarness(
        resolvedReplyToSessionId,
        ctx.call().env,
        extra?._meta,
        { allowMeta: allowMetaSession },
      );
      const resolvedReplyToRootSessionId = resolveMcpReplyToRootSessionId(
        resolvedReplyToSessionId,
        resolvedReplyToSessionHarness,
        ctx.call().env,
        extra?._meta,
        { allowMeta: allowMetaSession },
      );
      const resolvedReplyMode = resolveAskReplyMode({
        awaitReply: wait,
        replyMode,
      });
      if (to && targetSessionId) throw new Error("use exactly one of to or targetSessionId");
      const rawSessionInput = targetSessionId?.trim().replace(/^session:/i, "") || nativeSessionUuid(to);
      const rawTargetTo = rawSessionInput ? `session:${rawSessionInput}` : to?.trim();
      const parsedRouteTarget = rawTargetTo ? parseScoutComposerRouteTarget(rawTargetTo) : null;
      const isSessionTarget = parsedRouteTarget?.kind === "session_id";
      const embeddedSessionHost = parsedRouteTarget?.kind === "session_id" ? parsedRouteTarget.host : undefined;
      const promotedProfile =
        !profile
        && !rawSessionInput
        && !isSessionTarget
        && !completion
        && !relation
          ? resolveRuntimeProfileFromTo(rawTargetTo)
          : null;
      const targetSession = rawSessionInput;
      const effectiveProfile = profile ?? promotedProfile ?? undefined;
      const targetTo = promotedProfile ? undefined : rawTargetTo;
      const harness = normalizeScoutLaunchableHarness(inputHarness) ?? undefined;
      const shouldResolveRole = Boolean(
        role?.trim()
        && !targetTo
        && !runtime
        && !harness
        && !effectiveProfile
        && !operator
        && !ref
        && !predecessor
        && !channel,
      );
      const crewResolution = shouldResolveRole
        ? await (ctx.deps.resolveCrewRole ?? ((r, o) => resolveCliCrewRoleForAsk(r, {
            currentDirectory: o.currentDirectory,
            env: o.env,
            loadMeshOverview: ctx.deps.loadMeshOverview,
          })))(role!.trim(), {
            currentDirectory: resolvedCurrentDirectory,
            env: ctx.call().env,
          })
        : null;
      const effectiveRuntime = runtime ?? (crewResolution?.ok ? crewResolution.selectedRuntime : undefined);
      const effectiveOnHost = onHost?.trim() || (crewResolution?.ok ? crewResolution.selectedHost : undefined);
      const parsedRuntime = runtime ? parseScoutRuntimeSpec(runtime) : null;
      const runtimeConflict = parsedRuntime?.ok
        ? ([
            ["harness", harness, parsedRuntime.value.harness],
            ["model", model, parsedRuntime.value.model],
            ["reasoningEffort", reasoningEffort, parsedRuntime.value.reasoningEffort],
          ] as const).find(([, explicit, literal]) => (
            explicit && literal && explicit.toLowerCase() !== literal.toLowerCase()
          ))
        : undefined;
      const resolvedHarness = harness
        ?? (parsedRuntime?.ok ? parsedRuntime.value.harness : undefined)
        ?? (crewResolution?.ok ? crewResolution.selectedSpec.harness : undefined);
      const resolvedModel = model
        ?? (parsedRuntime?.ok ? parsedRuntime.value.model : undefined)
        ?? (crewResolution?.ok ? crewResolution.selectedSpec.model : undefined);
      const resolvedReasoningEffort = reasoningEffort
        ?? (parsedRuntime?.ok ? parsedRuntime.value.reasoningEffort : undefined)
        ?? (crewResolution?.ok ? crewResolution.selectedSpec.reasoningEffort : undefined);
      // A path on another machine is that machine's to resolve.
      const isCloudTargetHost = effectiveOnHost?.toLowerCase() === "cloud";
      const targetProjectPath = projectPath?.trim() && (effectiveOnHost || embeddedSessionHost)
        ? projectPath.trim()
        : isCloudTargetHost
        ? "cloud"
        : projectPath?.trim()
        ? resolve(resolvedCurrentDirectory, projectPath.trim())
        : !operator && !ref && !predecessor && !channel && !targetTo && (effectiveProfile && effectiveOnHost || (!effectiveProfile && (effectiveRuntime || resolvedHarness || resolvedModel || resolvedReasoningEffort || shouldResolveRole)))
          ? resolvedCurrentDirectory
        : undefined;
      const hasContextSplice = (attachDiff !== undefined && attachDiff !== false)
        || (attachFiles?.length ?? 0) > 0;
      if (hasContextSplice) {
        let earlySpliceError: string | null = null;
        if ((rawTargetTo && isRemoteA2AUrl(rawTargetTo)) || (targetTo && isRemoteA2AUrl(targetTo))) {
          earlySpliceError = "Remote A2A URL asks cannot be combined with attachDiff or attachFiles.";
        } else if (!ctx.call().defaultCurrentDirectory?.trim() || ctx.call().defaultCurrentDirectory.trim() === "/") {
          earlySpliceError = "Context splicing requires a configured workspace root.";
        }
        if (earlySpliceError) {
          return presentAskReceipt(
            {
              ok: false,
              state: "failed" as const,
              ids: {},
              error: { code: "invalid_request" as const, message: earlySpliceError },
            },
            {
              resolvedReplyMode,
              timeoutSeconds,
              resolvedCurrentDirectory,
              resolvedSenderId,
              targetLabel: targetTo ?? targetProjectPath,
              targetSession,
              swarmId: resolveAskSwarmId({ workItem, labels, relation }),
            },
          );
        }
      }
      // The callback file is read on this side: the task may run on another host.
      const taskCallback = callback ? await readTaskCallbackFile(resolve(resolvedCurrentDirectory, callback)) : undefined;
      // Decision pictures are read on this side, like the callback, and sent as images.
      const taskDecision = decision === undefined ? undefined : typeof decision === "string"
        ? await readDecisionFile(resolve(resolvedCurrentDirectory, decision))
        : await prepareDecision(decision, resolvedCurrentDirectory);
      const task = { version: 1 as const, operator, ref, continue: predecessor, cancel, steer, fyi, notify, defaultAction, options: answerOptions, permission, because, skill, window,
        ...(taskCallback ? { callback: taskCallback } : {}), ...(taskDecision ? { decision: taskDecision.decision } : {}), ...(subject ? { subject } : {}) };
      const resolvedSandbox = typeof inputSandbox === "string"
        ? { profile: inputSandbox }
        : inputSandbox;
      validateTaskAsk(task, { to: targetTo, channel, capability: !isSessionTarget && !predecessor && Boolean(targetProjectPath || effectiveProfile),
        execution: isSessionTarget
          ? Boolean(effectiveRuntime || model || reasoningEffort || placement || resolvedSandbox || effectiveProfile || shouldResolveRole || workspace === "new_worktree" || session === "new" || session === "fork")
          : Boolean(effectiveRuntime || harness || model || reasoningEffort || placement || resolvedSandbox || effectiveOnHost || projectPath || effectiveProfile || shouldResolveRole || workspace === "new_worktree" || session === "new"), relation: Boolean(relation),
        decisionImages: taskDecision?.images.length ?? 0 });
      const taskImage = image ? await readTaskImage(resolve(resolvedCurrentDirectory, image)) : undefined;
      const splice = hasContextSplice ? await loadAskContextSplice() : null;
      let contextSplice: BuiltContextSplice | null = null;
      let contextSpliceError: string | null = null;
      if (splice) {
        // Pin caller-side context splicing strictly to the trusted session workspace
        // (`options.defaultCurrentDirectory`), never letting the tool argument
        // `currentDirectory` override the containment root.
        try {
          contextSplice = await splice.buildCallerContextSplice({
            currentDirectory: ctx.call().defaultCurrentDirectory,
            attachDiff,
            attachFiles,
          });
        } catch (error) {
          contextSpliceError = error instanceof Error ? error.message : String(error);
        }
      }
      const resolvedPromptBody = await resolveMcpPromptBody({ body: rawBody, promptFile }, "prompt");
      const body = splice ? splice.appendContextSpliceToBody(resolvedPromptBody, contextSplice) : resolvedPromptBody;
      const effectiveRequestId = requestId ?? `ask-${randomUUID()}`;
      let askDispatchError: unknown = null;
      let structuredContent: ScoutAskReceipt | null = contextSpliceError
        ? {
            ok: false,
            state: "failed" as const,
            ids: {},
            error: { code: "invalid_request" as const, message: contextSpliceError },
          }
        : crewResolution && !crewResolution.ok
        ? {
            ok: false,
            state: "failed" as const,
            ids: {},
            error: { code: "invalid_request" as const, message: crewResolution.error },
          }
        : parsedRuntime && !parsedRuntime.ok
        ? {
            ok: false,
            state: "failed" as const,
            ids: {},
            error: { code: "invalid_request" as const, message: `runtime_spec_invalid: ${parsedRuntime.error}` },
          }
        : runtimeConflict
          ? {
              ok: false,
              state: "failed" as const,
              ids: {},
              error: {
                code: "invalid_request" as const,
                message: `runtime_conflict: conflicting runtime ${runtimeConflict[0]}: explicit ${runtimeConflict[1]} and literal ${runtimeConflict[2]}`,
              },
            }
        : session === "fork" && !isSessionTarget
          ? {
              ok: false,
              state: "failed" as const,
              ids: {},
              error: {
                code: "invalid_request" as const,
                message: "session=fork requires an exact session target (targetSessionId, session:<id>, or <nodeId>/<harness>/<id>)",
              },
            }
        : effectiveProfile && targetTo
          ? {
              ok: false,
              state: "failed" as const,
              ids: {},
              error: {
                code: "invalid_request" as const,
                message: "runtime_conflict: profile is a launch target; do not combine it with to",
              },
            }
        : targetTo && targetProjectPath && !isSessionTarget
        ? {
            ok: false,
            state: "failed" as const,
            ids: {},
            error: {
              code: "invalid_request" as const,
              message: "provide either to or projectPath, not both",
            },
          }
        : null;

      const askContextFor = (error: unknown, outcomeUncertain = false) => ({
        error,
        to: targetTo,
        host: effectiveOnHost,
        task,
        channel,
        completion,
        relation,
        env: ctx.call().env,
        harness: resolvedHarness,
        model: resolvedModel,
        runtimeProfile: effectiveProfile,
        projectPath: targetProjectPath,
        currentDirectory: resolvedCurrentDirectory,
        placement,
        executionMode: resolvedExecutionMode,
        workload: inputWorkload,
        sandbox: resolvedSandbox,
        workspace,
        outcomeUncertain,
        explicitRequestId: Boolean(requestId?.trim()),
      });
      // A shared server may be bound to a different runtime from the
      // parent process. Keep submission, retry and lookup on one listener.
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      let transientFallbackTrigger: unknown = null;
      let outcomeUncertain = false;
      if (!structuredContent) {
        const askCommand: ScoutAskCommand = {
          requestId: effectiveRequestId,
          ...(runContract ? { runContract } : {}),
          task,
          ...(taskImage ? { image: taskImage } : {}),
          ...(taskDecision?.images.length ? { decisionImages: taskDecision.images } : {}),
          ...(completion ? { completion } : {}),
          ...(relation ? { relation } : {}),
          senderId: resolvedSenderId,
          ...(effectiveProfile
            ? {
                runtimeProfile: effectiveProfile,
                ...(targetProjectPath ? { projectPath: targetProjectPath } : {}),
              }
            : targetProjectPath && !isSessionTarget
            ? { projectPath: targetProjectPath }
            : {
                to: targetTo ?? "",
                ...(isSessionTarget && targetProjectPath ? { sessionProjectPath: targetProjectPath } : {}),
              }),
          body,
          ...(resolvedHarness ? { harness: resolvedHarness } : {}),
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(resolvedReasoningEffort ? { reasoningEffort: resolvedReasoningEffort } : {}),
          ...(placement ? { placement } : {}),
          ...(resolvedExecutionMode ? { executionMode: resolvedExecutionMode } : {}),
          ...(inputWorkload ? { workload: inputWorkload } : {}),
          ...(resolvedSandbox ? { sandbox: resolvedSandbox } : {}),
          ...(effectiveRuntime ? { runtimeLiteral: effectiveRuntime } : {}),
          ...(crewResolution?.ok ? { crewRole: crewResolution.role } : {}),
          ...((effectiveRuntime || harness || model || reasoningEffort) ? {
            executionSource: {
              ...(resolvedHarness
                ? { harness: harness ? "flag" as const : "literal" as const }
                : {}),
              ...(resolvedModel
                ? { model: model ? "flag" as const : "literal" as const }
                : {}),
              ...(resolvedReasoningEffort
                ? { reasoningEffort: reasoningEffort ? "flag" as const : "literal" as const }
                : {}),
            },
          } : {}),
          ...(workspace ? { workspace } : {}),
          ...(session ? { session } : {}),
          ...(workItem ? { workItem } : {}),
          ...(labels ? { labels } : {}),
          ...(channel ? { channel } : {}),
          ...(resolveExplicitSessionId(ctx.call().env) ? { requesterSessionId: resolveExplicitSessionId(ctx.call().env)! } : {}),
          ...(resolvedReplyToSessionId ? { replyToSessionId: resolvedReplyToSessionId } : {}),
          ...(resolvedReplyToSessionHarness ? { replyToSessionHarness: resolvedReplyToSessionHarness } : {}),
          ...(resolvedReplyToRootSessionId ? { replyToRootSessionId: resolvedReplyToRootSessionId } : {}),
          ...((traceparent ?? ctx.call().env.TRACEPARENT) ? { traceparent: traceparent ?? ctx.call().env.TRACEPARENT } : {}),
          replyMode: resolvedReplyMode,
          currentDirectory: resolvedCurrentDirectory,
          source: "scout-mcp",
          ...(effectiveOnHost ? { host: effectiveOnHost } : {}),
          aliasScope: aliasProject || aliasHost ? {
            ...(aliasProject ? { projectRoot: resolve(resolvedCurrentDirectory, aliasProject) } : {}),
            ...(aliasHost ? { nodeId: aliasHost } : {}),
          } : undefined,
        };
        const resolveReconcileRequesterId = () => resolveEffectiveAskRequesterId(brokerUrl, askCommand);
        const reconcileReceipt = ctx.deps.reconcileRequestReceipt
          ? () => ctx.deps.reconcileRequestReceipt!(effectiveRequestId, resolveReconcileRequesterId())
          : ctx.deps.scoutAskHandler === defaultScoutAskHandler
            ? () => recoverScoutAskRequestReceipt(brokerUrl, {
                requestId: effectiveRequestId,
                requesterId: resolveReconcileRequesterId(),
              })
            : undefined;
        const outcome = await askRuntimeWithRetry({
          ask: () => ctx.deps.scoutAskHandler(askCommand, brokerUrl),
          baseUrl: () => brokerUrl,
          canRetry: (error) => canRetryLocalAsk(askContextFor(error)),
          reconcileReceipt,
          retry: ctx.deps.runtimeRetry,
        });
        structuredContent = outcome.receipt;
        askDispatchError = outcome.failure;
        transientFallbackTrigger = outcome.trigger;
        outcomeUncertain = outcome.outcomeUncertain;
      }

      if (transientFallbackTrigger) {
        const fallbackPlan = runContract ? null : resolveDirectHarnessFallbackPlan(askContextFor(transientFallbackTrigger, outcomeUncertain));
        if (fallbackPlan) {
          const fallback = await executeDirectHarnessFallback({
            plan: fallbackPlan,
            prompt: body,
            requestId: effectiveRequestId,
            requesterId: resolvedSenderId,
            env: ctx.call().env,
            runner: ctx.deps.directFallbackRunner,
            // An ask that never went to the real runtime must not be recorded there.
            report: ctx.deps.reportFallbackRun ?? (ctx.deps.scoutAskHandler === defaultScoutAskHandler
              ? (run) => reportFallbackRun(brokerUrl, run) : undefined),
          });
          structuredContent = {
            ok: fallback.ok,
            state: fallback.ok ? "completed" : "failed",
            ids: fallback.recorded ? {
              targetAgentId: fallback.recorded.targetAgentId,
              invocationId: fallback.recorded.invocationId,
              flightId: fallback.recorded.flightId,
              conversationId: fallback.recorded.conversationId,
              messageId: fallback.recorded.messageId,
            } : {},
            delivery: "inline",
            mode: fallback.mode,
            fallbackReason: fallback.fallbackReason,
            reply: fallback.reply,
            stdout: fallback.stdout,
            stderr: fallback.stderr,
            ...(fallback.exitCode !== null ? { exitCode: fallback.exitCode } : {}),
            harness: fallback.harness,
            ...(fallback.model ? { model: fallback.model } : {}),
            projectPath: fallback.projectPath,
            ...(fallback.nativeSessionId ? { nativeSessionId: fallback.nativeSessionId } : {}),
            ...(fallback.receiptPath ? { receiptPath: fallback.receiptPath } : {}),
            ...(!fallback.ok
              ? {
                  errorOrigin: "target_harness" as const,
                  retryable: false,
                  error: {
                    code: "flight_failed" as const,
                    message: fallback.error ?? formatTargetHarnessError(fallback.stderr, fallback.harness),
                    errorOrigin: "target_harness" as const,
                    retryable: false,
                  },
                }
              : {}),
          };
        } else if (askDispatchError) {
          if (outcomeUncertain) {
            const detail = askDispatchError instanceof Error ? askDispatchError.message : String(askDispatchError);
            throw new BrokerTransientError(
              `Ask outcome is uncertain for requestId ${effectiveRequestId} after transport disconnect; reuse requestId "${effectiveRequestId}" on retry or call wait with "${effectiveRequestId}" once the runtime is back. (${detail})`,
              { baseUrl: brokerUrl, reason: "unreachable", cause: askDispatchError },
            );
          }
          if (isBrokerTransientFailure(askDispatchError) && !(askDispatchError instanceof BrokerTransientError)) {
            const detail = askDispatchError instanceof Error ? askDispatchError.message : String(askDispatchError);
            throw new BrokerTransientError(
              `Broker temporarily unavailable at ${brokerUrl} (retryable: runtime may be starting or restarting — retry in a few seconds): ${detail}`,
              { baseUrl: brokerUrl, reason: "unreachable", cause: askDispatchError },
            );
          }
          throw askDispatchError;
        }
      }
      if (!structuredContent) {
        throw new Error("Ask did not produce a receipt.");
      }
      if (contextSplice) {
        structuredContent = {
          ...structuredContent,
          contextSplice: contextSplice.summary,
        };
      }

      return presentAskReceipt(structuredContent, {
        brokerUrl,
        resolvedReplyMode,
        timeoutSeconds,
        resolvedCurrentDirectory,
        resolvedSenderId,
        resolvedReplyToSessionId,
        targetLabel: targetTo ?? targetProjectPath,
        targetSession,
        swarmId: resolveAskSwarmId({ workItem, labels, relation }),
        cardHint: {
          operator: Boolean(operator),
          channel: channel?.trim() || null,
          fyi: Boolean(fyi),
          steer: Boolean(steer),
          cancel: Boolean(cancel),
          notify: Boolean(notify),
          body: resolvedPromptBody,
          workTitle: workItem?.title ?? null,
          harness: resolvedHarness ?? (effectiveProfile ? PROFILE_HARNESS_HINTS[effectiveProfile.toLowerCase()] ?? null : null),
          model: resolvedModel ?? null,
          profile: effectiveProfile ?? null,
          project: targetProjectPath ? basename(targetProjectPath) : null,
          host: effectiveOnHost ?? null,
        },
      });
    };

  type AskCardHint = {
    operator?: boolean;
    channel?: string | null;
    fyi?: boolean;
    steer?: boolean;
    cancel?: boolean;
    notify?: boolean;
    body?: string | null;
    workTitle?: string | null;
    harness?: string | null;
    model?: string | null;
    profile?: string | null;
    project?: string | null;
    host?: string | null;
  };

  async function presentAskReceipt(structuredContent: ScoutAskReceipt, context: {
    resolvedReplyMode: "notify" | "inline" | "none"; timeoutSeconds?: number; resolvedCurrentDirectory: string;
    resolvedSenderId: string; resolvedReplyToSessionId?: string; targetLabel?: string; targetSession?: string;
    brokerUrl?: string; followUrl?: string; swarmId?: string | null; cardHint?: AskCardHint;
  }) {
    const { resolvedReplyMode, timeoutSeconds, resolvedCurrentDirectory, resolvedSenderId, targetSession } = context;
    const brokerUrl = context.brokerUrl ?? ctx.deps.resolveBrokerUrl();
    let observedFlight: ScoutFlightRecord | null = null;
    if (structuredContent.ok && resolvedReplyMode === "inline" && structuredContent.ids.flightId) {
      const inlineResult = await waitInlineForAskReceipt({
        receipt: structuredContent,
        brokerUrl,
        timeoutSeconds,
        waitForFlight: ctx.deps.waitForFlight,
        getFlight: ctx.deps.getFlight,
      });
      structuredContent = inlineResult.receipt;
      observedFlight = inlineResult.flight;
    } else if (
      structuredContent.ok && resolvedReplyMode === "notify"
      && areMcpReplyNotificationsEnabled(ctx.call().env)
      && structuredContent.ids.flightId
    ) {
      // Queued dispatches materialize their flight after the receipt
      // returns, so schedule by flight id and let the scheduler's wait
      // absorb materialization instead of gating on an immediate fetch.
      const flight = await ctx.deps.getFlight(
        brokerUrl,
        structuredContent.ids.flightId,
      ).catch(() => null);
      const followArtifacts = buildScoutFollowArtifacts(
        {
          flight,
          workId: structuredContent.ids.workId,
          workPageUnavailable: structuredContent.workPageUnavailable,
          flightId: structuredContent.ids.flightId,
          invocationId: structuredContent.ids.invocationId,
          conversationId: structuredContent.ids.conversationId ?? null,
          workItem: null,
          targetAgentId: structuredContent.ids.targetAgentId ?? flight?.targetAgentId ?? null,
          swarmId: context.swarmId ?? null,
        },
        ctx.call().env, context.followUrl,
      );
      scheduleScoutReplyNotification({
        server: ctx.server,
        deps: ctx.deps,
        brokerUrl,
        flight: flight ?? { id: structuredContent.ids.flightId },
        context: {
          currentDirectory: resolvedCurrentDirectory,
          senderId: resolvedSenderId,
          targetAgentId: structuredContent.ids.targetAgentId ?? flight?.targetAgentId ?? null,
          targetLabel: context.targetLabel ?? null,
          conversationId: structuredContent.ids.conversationId ?? null,
          messageId: structuredContent.ids.messageId ?? null,
          bindingRef: structuredContent.ids.bindingRef ? `ref:${structuredContent.ids.bindingRef}` : null,
          flightId: structuredContent.ids.flightId,
          workItem: null,
          workId: structuredContent.ids.workId ?? null,
          workUrl: followArtifacts.links.work,
          ids: followArtifacts.ids,
          links: followArtifacts.links,
          followUrl: followArtifacts.followUrl,
        },
      });
      structuredContent = {
        ...structuredContent,
        delivery: "mcp_notification" as const,
        notification: {
          method: "notifications/scout/reply" as const,
          status: "scheduled" as const,
        },
      };
    }
    if (structuredContent.ok && !structuredContent.delivery) {
      structuredContent = {
        ...structuredContent,
        delivery: resolvedReplyMode === "inline"
          ? "inline"
          : "none",
        ...(resolvedReplyMode === "notify"
          ? {
              notification: {
                method: "notifications/scout/reply" as const,
                status: "not_scheduled" as const,
              },
            }
          : {}),
      };
    }

    const radarHint = structuredContent.ok
      ? await lookupRadarTargetHint(
          structuredContent.ids.targetAgentId ?? context.targetLabel,
          targetSession ?? structuredContent.ids.sessionId,
        )
      : null;

    const followArtifacts = buildScoutFollowArtifacts({
      flight: observedFlight,
      flightId: structuredContent.ids.flightId,
      invocationId: structuredContent.ids.invocationId,
      workId: structuredContent.ids.workId,
      workPageUnavailable: structuredContent.workPageUnavailable,
      workItem: null,
      conversationId: structuredContent.ids.conversationId ?? null,
      targetAgentId: structuredContent.ids.targetAgentId ?? null,
      targetSessionId: targetSession ?? structuredContent.ids.sessionId ?? radarHint?.nativeSessionId ?? null,
      swarmId: context.swarmId ?? null,
    }, ctx.call().env, context.followUrl);
    if (!structuredContent.ok || structuredContent.error || structuredContent.wait?.status === "terminal_failure" || structuredContent.wait?.status === "transport_error") {
      const classified = classifyAskReceiptErrorOrigin(structuredContent.error?.code, structuredContent.wait?.status);
      const errorOrigin = structuredContent.errorOrigin ?? structuredContent.error?.errorOrigin ?? classified.errorOrigin;
      const retryable = structuredContent.retryable ?? structuredContent.error?.retryable ?? classified.retryable;
      structuredContent = {
        ...structuredContent,
        errorOrigin,
        retryable,
        ...(structuredContent.error
          ? {
              error: {
                ...structuredContent.error,
                errorOrigin: structuredContent.error.errorOrigin ?? errorOrigin,
                retryable: structuredContent.error.retryable ?? retryable,
              },
            }
          : {}),
      };
    }

    const reactiveWait = structuredContent.ok
      && structuredContent.ids.flightId
      && structuredContent.state !== "completed"
      && structuredContent.wait?.status !== "completed"
      && structuredContent.wait?.status !== "terminal_failure"
      ? buildReactiveWaitGuidance(structuredContent.ids.flightId)
      : undefined;

    const answer = structuredContent.ok && structuredContent.wait?.status === "completed"
      && structuredContent.reply?.trim() && !structuredContent.workPageUnavailable ? structuredContent.reply : undefined;
    const cardAt = Date.now();
    const cardRow = ctx.codex ? null : buildAskCardRow(structuredContent, context, followArtifacts, radarHint, cardAt);
    if (cardRow && cardRow.kind === "note" && structuredContent.ok && !ctx.remotePrincipal) {
      const chat = context.resolvedReplyToSessionId ?? resolveExplicitSessionId(ctx.call().env) ?? null;
      ctx.ledgerCards?.recordNote({
        key: cardRow.key,
        chat,
        requesterId: resolvedSenderId,
        at: cardAt,
        row: cardRow,
      });
    }

    return {
      content: createPlainTextContent(answer ?? (renderMcpAskPrimitiveSummary(structuredContent)
        + (context.followUrl ? ` Follow the task: ${context.followUrl}${renderSwarmLinkText(followArtifacts.links)}`
          : renderFollowLinkText(followArtifacts)))),
      structuredContent: {
        ...structuredContent,
        ...(reactiveWait ? reactiveWait : {}),
        links: followArtifacts.links,
        followUrl: followArtifacts.followUrl,
      },
      ...(cardRow ? { _meta: { "openscout/card-row": cardRow, "openscout/card-at": cardAt } } : {}),
    };
  }

  function buildAskCardRow(
    receipt: ScoutAskReceipt,
    context: { targetLabel?: string; targetSession?: string; cardHint?: AskCardHint },
    followArtifacts: ReturnType<typeof buildScoutFollowArtifacts>,
    radarHint: RadarTargetHint | null,
    now: number,
  ): LedgerRow {
    const hint = context.cardHint ?? {};
    const targetId = receipt.ids.targetAgentId ?? context.targetLabel ?? null;
    const isOperator = Boolean(hint.operator || targetId === "operator");
    const channelName = hint.channel
      ?? (targetId?.startsWith("channel:") ? targetId.slice("channel:".length) : null);
    const flightId = receipt.ids.flightId ?? null;
    const isFlightless = !flightId && receipt.ok;

    const resolvedHarnessRaw = isOperator
      ? "scout"
      : channelName
        ? "channel"
        : hint.harness
          ?? receipt.harness
          ?? (typeof (receipt.executionResolution as { harness?: { resolved?: unknown } } | undefined)?.harness?.resolved === "string"
            ? String((receipt.executionResolution as { harness: { resolved: string } }).harness.resolved)
            : null)
          ?? inferTargetHarness(targetId)
          ?? radarHint?.harness
          ?? null;
    const hKey = harnessKey(resolvedHarnessRaw);
    const hDisplay = hKey ? harnessName(hKey) : null;

    const shortAgent = channelName
      ? `#${channelName.replace(/^#+/, "")}`
      : isOperator
        ? "You"
        : compactTarget(targetId, radarHint?.title);
    const project = radarHint?.repoName ?? hint.project ?? null;
    const sessionShort = shortSessionRef(targetId, context.targetSession ?? receipt.ids.sessionId ?? radarHint?.nativeSessionId);
    const actor = compactActor(
      compactTarget(targetId),
      hint.model ?? receipt.model ?? radarHint?.model ?? hint.profile ?? null,
    );
    const hostFromTarget = !isOperator && !channelName && targetId?.includes(".")
      ? targetId.slice(targetId.lastIndexOf(".") + 1).replace(/-openscout$/, "")
      : null;
    const host = hint.host ?? hostFromTarget;

    const recipientTitle = radarHint?.title
      ?? shortAgent
      ?? (hDisplay && project ? `${hDisplay} · ${project}` : null)
      ?? (hDisplay && sessionShort ? `${hDisplay} · ${sessionShort}` : null)
      ?? (project && sessionShort ? `${project} · ${sessionShort}` : null)
      ?? (sessionShort ? `Session ${sessionShort}` : null)
      ?? (hDisplay ? `${hDisplay} session` : null)
      ?? "Scout";

    if (!receipt.ok) {
      const errLine = receipt.state === "ambiguous"
        ? (receipt.candidates?.length
          ? `Ambiguous target (${receipt.candidates.map((c) => c.selector).join(", ")})`
          : "Ambiguous target")
        : firstSentence(receipt.next?.reason ?? receipt.error?.message, 96) ?? "Not sent";
      return {
        key: `failed:${receipt.ids.messageId ?? now}`,
        flightId: null,
        kind: "task",
        title: cleanTitle(hint.workTitle) ?? recipientTitle,
        name: shortAgent && shortAgent !== recipientTitle ? shortAgent : null,
        actor: actor && actor !== recipientTitle ? actor : null,
        project,
        harness: resolvedHarnessRaw,
        host,
        mark: "failed",
        status: errLine,
        lead: null,
        onYou: false,
        since: now,
        canCancel: false,
        wait: null,
        said: (receipt.next?.reason ?? receipt.error?.message)?.slice(0, 600) ?? null,
        parts: [],
        questions: [],
        latest: [],
        workUrl: followArtifacts.links.work,
        followUrl: followArtifacts.followUrl,
      };
    }

    if (isFlightless) {
      const msgKey = `note:${receipt.ids.messageId ?? `${now}-${Math.random().toString(36).slice(2, 7)}`}`;
      const preview = firstSentence(hint.body, 76);
      const status = hint.cancel
        ? "Cancel sent"
        : hint.steer
          ? (preview ? `Steer · ${preview}` : "Steer sent")
          : isOperator && hint.notify
            ? (preview ?? "Notification sent")
            : preview
              ? (/^fyi\b[:\s·-]*/i.test(preview) ? preview.replace(/^fyi\b[:\s·-]*/i, "FYI · ") : `FYI · ${preview}`)
              : channelName
                ? "Posted"
                : "FYI sent";
      return {
        key: msgKey,
        flightId: null,
        kind: "note",
        title: recipientTitle,
        name: shortAgent && shortAgent !== recipientTitle ? shortAgent : null,
        actor: actor && actor !== recipientTitle ? actor : null,
        project,
        harness: resolvedHarnessRaw,
        host,
        mark: hint.cancel ? "cancelled" : "done",
        status,
        lead: null,
        onYou: false,
        since: now,
        canCancel: false,
        wait: null,
        said: hint.cancel ? null : (hint.body?.trim().slice(0, 600) || null),
        parts: [],
        questions: [],
        latest: [],
        workUrl: followArtifacts.links.work,
        followUrl: followArtifacts.links.observe ?? followArtifacts.links.chat ?? followArtifacts.followUrl,
      };
    }

    const mark: LedgerMark = receipt.state === "completed"
      ? "done"
      : receipt.wait?.status === "terminal_failure"
        ? "failed"
        : isOperator
          ? "waiting"
          : receipt.wait?.status === "acknowledged"
            ? "working"
            : "starting";
    const taskTitle = cleanTitle(hint.workTitle) ?? recipientTitle;
    const status = mark === "done"
      ? (firstSentence(receipt.reply, 76) ?? "Done")
      : mark === "failed"
        ? (firstSentence(receipt.wait?.error ?? receipt.error?.message, 76) ?? "Failed")
        : isOperator
          ? "Waiting on you"
          : mark === "working"
            ? "Working"
            : "Sent";

    return {
      key: flightId!,
      flightId,
      kind: "task",
      title: taskTitle,
      name: shortAgent && shortAgent !== taskTitle ? shortAgent : null,
      actor: actor && actor !== taskTitle ? actor : null,
      project,
      harness: resolvedHarnessRaw,
      host,
      mark,
      status,
      lead: null,
      onYou: isOperator && mark === "waiting",
      since: now,
      canCancel: mark === "starting" && !isOperator,
      wait: null,
      said: mark === "done" ? (receipt.reply?.trim().slice(0, 600) || null) : null,
      parts: [],
      questions: [],
      latest: [],
      workUrl: followArtifacts.links.work,
      followUrl: followArtifacts.followUrl,
    };
  }

  ctx.registerTool("ask", askConfig, handleAsk);

  ctx.registerTool("skill_list", {
    title: "List Scout skills", description: "List registered Scout skills, descriptions and real paths on the selected host. Set all for a read-only inventory that includes unregistered harness skills.",
    inputSchema: z.object({ all: z.boolean().optional(), on: askConfig.inputSchema.shape.on }).strict(), annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ({ all, on }) => {
    const { skills } = await skillClient(ctx.deps.resolveBrokerUrl()).list({ all, host: on });
    return { content: createPlainTextContent(JSON.stringify(skills)), structuredContent: { skills } };
  });
  ctx.registerTool("skill_run", {
    title: "Run a Scout skill", description: "Ask an agent to use a skill on the target machine with this brief. Returns the receipt and follow link.",
    inputSchema: z.object({ name: z.string().min(1), brief: z.string().trim().min(1),
      projectPath: projectPathInputSchema, harness: askConfig.inputSchema.shape.harness,
      on: askConfig.inputSchema.shape.on, requestId: askConfig.inputSchema.shape.requestId }).strict(),
    outputSchema: askReceiptSchema,
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
  }, async ({ name, brief, projectPath, harness, on, requestId }, extra) => {
    const resolvedCurrentDirectory = ctx.call().defaultCurrentDirectory;
    const resolvedSenderId = await resolveMcpSenderId(ctx.deps, undefined, resolvedCurrentDirectory, ctx.call().env);
    const allowMetaSession = !ctx.remotePrincipal;
    const replyToSessionId = resolveMcpReplyToSessionId(undefined, ctx.call().env, extra?._meta, { allowMeta: allowMetaSession });
    const replyToSessionHarness = resolveMcpReplyToSessionHarness(replyToSessionId, ctx.call().env, extra?._meta, { allowMeta: allowMetaSession });
    const replyToRootSessionId = resolveMcpReplyToRootSessionId(replyToSessionId, replyToSessionHarness, ctx.call().env, extra?._meta, { allowMeta: allowMetaSession });
    const result = await skillClient(ctx.deps.resolveBrokerUrl()).run({
      name, brief, target: { project: projectPath, harness, host: on }, currentDirectory: resolvedCurrentDirectory,
      requestId: requestId ?? `ask-${randomUUID()}`, senderId: resolvedSenderId, replyToSessionId,
      replyToSessionHarness,
      ...(replyToRootSessionId ? { replyToRootSessionId } : {}),
      source: "scout-mcp",
    });
    return presentAskReceipt(skillAskReceipt(result), { resolvedReplyMode: "notify", resolvedCurrentDirectory,
      resolvedSenderId, targetLabel: result.receipt.targetLabel, followUrl: result.followUrl });
  });

  if (ctx.exposeDeprecatedInvocationsAsk) {
  ctx.registerTool(
    "invocations_ask",
    {
      title: "Deprecated Scout Invocation Ask",
      description:
        "DEPRECATED compatibility surface. Do not use this as an agent front door; use ask to talk to the broker. Agent/card targets create fresh sessions; only targetSessionId continues exact prior context. Ask creates broker invocation and flight records as side effects, then use flight_get or wait to observe those records. This tool is hidden unless OPENSCOUT_EXPOSE_DEPRECATED_INVOCATIONS_ASK=1 is set for an older client.",
      inputSchema: z
        .object({
          body: z.string().min(1),
          currentDirectory: z.string().optional(),
          senderId: z.string().optional(),
          targetSessionId: targetSessionIdInputSchema,
          targetAgentId: targetAgentIdInputSchema,
          targetLabel: targetLabelInputSchema,
          replyToSessionId: z
            .string()
            .describe(
              "Optional requester session that should receive the eventual reply. When omitted, uses the current native Codex or Claude session id when available.",
            )
            .optional(),
          labels: z.array(z.string()).optional(),
          workItem: workItemInputSchema.optional(),
          channel: z.string().optional(),
          shouldSpeak: z.boolean().optional(),
          awaitReply: z
            .boolean()
            .describe("Compatibility alias for replyMode='inline'.")
            .optional(),
          replyMode: z
            .enum(REPLY_MODE_VALUES)
            .describe(
              "Reply delivery mode (default 'notify'): 'inline' returns a quick acknowledgement or immediate completion, 'notify' returns durable ids and emits notifications/scout/reply when OPENSCOUT_MCP_ENABLE_NOTIFICATIONS=1 (always on for the hosted bridge), and 'none' returns durable ids only. Inline acknowledgement waits use timeoutSeconds only as a caller wait budget.",
            )
            .optional(),
          timeoutSeconds: z
            .number()
            .int()
            .min(1)
            .max(MAX_INLINE_ASK_TIMEOUT_SECONDS)
            .optional()
            .describe(`Caller wait budget in seconds for inline waits only (default ${DEFAULT_INLINE_ASK_TIMEOUT_SECONDS}, max ${MAX_INLINE_ASK_TIMEOUT_SECONDS}); it never cancels or fails the broker ask.`),
        })
        .refine(
          (value) =>
            Boolean(value.targetSessionId?.trim() || value.targetAgentId?.trim() || value.targetLabel?.trim()),
          {
            message: "Provide targetSessionId, targetAgentId, or targetLabel.",
            path: ["targetSessionId"],
          },
        ),
      outputSchema: askResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: createToolUiMeta({
        targetSessionId: createAgentPickerFieldMeta({
          selection: "single",
          valueField: "sessionId",
        }),
        targetAgentId: createAgentPickerFieldMeta({
          selection: "single",
          valueField: "agentId",
        }),
        targetLabel: createAgentPickerFieldMeta({
          selection: "single",
          valueField: "label",
          resolveTool: "agent_resolve",
        }),
      }),
    },
    async ({
      body,
      currentDirectory,
      senderId,
      targetSessionId,
      targetAgentId,
      targetLabel,
      replyToSessionId,
      labels,
      workItem,
      channel,
      shouldSpeak,
      awaitReply,
      replyMode,
      timeoutSeconds,
    }, extra) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        ctx.deps,
        senderId,
        resolvedCurrentDirectory,
        ctx.call().env,
      );
      const resolvedReplyMode = resolveAskReplyMode({ awaitReply, replyMode });
      const shouldAwait = resolvedReplyMode === "inline";
      const replyNotificationsEnabled = areMcpReplyNotificationsEnabled(ctx.call().env);
      const allowMetaSession = !ctx.remotePrincipal;
      const resolvedReplyToSessionId = resolveMcpReplyToSessionId(
        replyToSessionId,
        ctx.call().env,
        extra?._meta,
        { allowMeta: allowMetaSession },
      );
      const resolvedReplyToSessionHarness = resolveMcpReplyToSessionHarness(
        resolvedReplyToSessionId,
        ctx.call().env,
        extra?._meta,
        { allowMeta: allowMetaSession },
      );
      const resolvedReplyToRootSessionId = resolveMcpReplyToRootSessionId(
        resolvedReplyToSessionId,
        resolvedReplyToSessionHarness,
        ctx.call().env,
        extra?._meta,
        { allowMeta: allowMetaSession },
      );

      if (targetSessionId?.trim()) {
        const trimmedTargetSessionId = targetSessionId.trim();
        const result = await ctx.deps.askSessionById({
          senderId: resolvedSenderId,
          targetSessionId: trimmedTargetSessionId,
          body,
          workItem,
          channel,
          shouldSpeak,
          labels,
          replyToSessionId: resolvedReplyToSessionId,
          ...(resolvedReplyToSessionHarness ? { replyToSessionHarness: resolvedReplyToSessionHarness } : {}),
          ...(resolvedReplyToRootSessionId ? { replyToRootSessionId: resolvedReplyToRootSessionId } : {}),
          ...(ctx.call().env.TRACEPARENT ? { traceparent: ctx.call().env.TRACEPARENT } : {}),
          replyMode: resolvedReplyMode,
          currentDirectory: resolvedCurrentDirectory,
          source: "scout-mcp",
        });
        const waitResult = shouldAwait
          ? await waitForFlightForMcp({
              deps: ctx.deps,
              brokerUrl: ctx.deps.resolveBrokerUrl(),
              flight: result.flight ?? null,
              timeoutSeconds,
            })
          : { flight: null, waitStatus: "not_requested" as const };
        const completedFlight = waitResult.flight;
        const trackedWorkItem = result.workItem ?? null;
        const notificationScheduled =
          resolvedReplyMode === "notify"
          && replyNotificationsEnabled
          && Boolean(result.flight);
        const followArtifacts = buildScoutFollowArtifacts(
          {
            flight: completedFlight ?? result.flight ?? null,
            conversationId: result.conversationId ?? null,
            workItem: trackedWorkItem,
            targetSessionId: trimmedTargetSessionId,
            targetAgentId: result.flight?.targetAgentId ?? null,
          },
          ctx.call().env,
        );
        if (notificationScheduled && result.flight) {
          scheduleScoutReplyNotification({
            server: ctx.server,
            deps: ctx.deps,
            brokerUrl: ctx.deps.resolveBrokerUrl(),
            flight: result.flight,
            context: {
              currentDirectory: resolvedCurrentDirectory,
              senderId: resolvedSenderId,
              targetAgentId: result.flight.targetAgentId ?? null,
              targetLabel: null,
              conversationId: result.conversationId ?? null,
              messageId: result.messageId ?? null,
              flightId: result.flight.id,
              workItem: trackedWorkItem,
              workId: trackedWorkItem?.id ?? null,
              workUrl: workUrlFor(trackedWorkItem, ctx.call().env),
              ids: followArtifacts.ids,
              links: followArtifacts.links,
              followUrl: followArtifacts.followUrl,
            },
          });
        }
        const unresolvedTargetId = result.unresolvedTargetId ?? null;
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          senderId: resolvedSenderId,
          targetAgentId: result.flight?.targetAgentId ?? null,
          targetSessionId: trimmedTargetSessionId,
          targetLabel: null,
          replyToSessionId: resolvedReplyToSessionId ?? null,
          usedBroker: result.usedBroker,
          awaited: shouldAwait,
          waitStatus: waitResult.waitStatus,
          replyMode: resolvedReplyMode,
          delivery: notificationScheduled
            ? "mcp_notification" as const
            : shouldAwait
              ? "inline" as const
              : "none" as const,
          notification: resolvedReplyMode === "notify"
            ? {
                method: "notifications/scout/reply" as const,
                status: notificationScheduled ? "scheduled" as const : "not_scheduled" as const,
              }
            : null,
          conversationId: result.conversationId ?? null,
          messageId: result.messageId ?? null,
          flight: completedFlight ?? result.flight ?? null,
          flightId: completedFlight?.id ?? result.flight?.id ?? null,
          output:
            waitResult.waitStatus === "completed" || waitResult.waitStatus === "terminal"
              ? completedFlight?.output ?? completedFlight?.summary ?? null
              : null,
          unresolvedTargetId,
          unresolvedTargetLabel: null,
          workItem: trackedWorkItem,
          workId: trackedWorkItem?.id ?? null,
          workUrl: workUrlFor(trackedWorkItem, ctx.call().env),
          ids: followArtifacts.ids,
          links: followArtifacts.links,
          followUrl: followArtifacts.followUrl,
          targetDiagnostic:
            result.targetDiagnostic ??
            buildExactTargetIdsDiagnostic(unresolvedTargetId ? [unresolvedTargetId] : []),
          startSuggestion: null,
        };
        return {
          content: createPlainTextContent(
            renderMcpAskSummary(structuredContent),
          ),
          structuredContent,
        };
      }

      if (targetAgentId?.trim()) {
        const result = await ctx.deps.askAgentById({
          senderId: resolvedSenderId,
          targetAgentId: targetAgentId.trim(),
          body,
          workItem,
          channel,
          shouldSpeak,
          labels,
          replyToSessionId: resolvedReplyToSessionId,
          ...(resolvedReplyToSessionHarness ? { replyToSessionHarness: resolvedReplyToSessionHarness } : {}),
          ...(resolvedReplyToRootSessionId ? { replyToRootSessionId: resolvedReplyToRootSessionId } : {}),
          ...(ctx.call().env.TRACEPARENT ? { traceparent: ctx.call().env.TRACEPARENT } : {}),
          replyMode: resolvedReplyMode,
          currentDirectory: resolvedCurrentDirectory,
          source: "scout-mcp",
        });
        const waitResult = shouldAwait
          ? await waitForFlightForMcp({
              deps: ctx.deps,
              brokerUrl: ctx.deps.resolveBrokerUrl(),
              flight: result.flight ?? null,
              timeoutSeconds,
            })
          : { flight: null, waitStatus: "not_requested" as const };
        const completedFlight = waitResult.flight;
        const trackedWorkItem = result.workItem ?? null;
        const notificationScheduled =
          resolvedReplyMode === "notify"
          && replyNotificationsEnabled
          && Boolean(result.flight);
        const followArtifacts = buildScoutFollowArtifacts(
          {
            flight: completedFlight ?? result.flight ?? null,
            conversationId: result.conversationId ?? null,
            workItem: trackedWorkItem,
            targetAgentId: targetAgentId.trim(),
          },
          ctx.call().env,
        );
        if (notificationScheduled && result.flight) {
          scheduleScoutReplyNotification({
            server: ctx.server,
            deps: ctx.deps,
            brokerUrl: ctx.deps.resolveBrokerUrl(),
            flight: result.flight,
            context: {
              currentDirectory: resolvedCurrentDirectory,
              senderId: resolvedSenderId,
              targetAgentId: targetAgentId.trim(),
              targetLabel: null,
              conversationId: result.conversationId ?? null,
              messageId: result.messageId ?? null,
              flightId: result.flight.id,
              workItem: trackedWorkItem,
              workId: trackedWorkItem?.id ?? null,
              workUrl: workUrlFor(trackedWorkItem, ctx.call().env),
              ids: followArtifacts.ids,
              links: followArtifacts.links,
              followUrl: followArtifacts.followUrl,
            },
          });
        }
        const unresolvedTargetId = result.unresolvedTargetId ?? null;
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          senderId: resolvedSenderId,
          targetAgentId: targetAgentId.trim(),
          targetSessionId: null,
          targetLabel: null,
          replyToSessionId: resolvedReplyToSessionId ?? null,
          usedBroker: result.usedBroker,
          awaited: shouldAwait,
          waitStatus: waitResult.waitStatus,
          replyMode: resolvedReplyMode,
          delivery: notificationScheduled
            ? "mcp_notification" as const
            : shouldAwait
              ? "inline" as const
              : "none" as const,
          notification: resolvedReplyMode === "notify"
            ? {
                method: "notifications/scout/reply" as const,
                status: notificationScheduled ? "scheduled" as const : "not_scheduled" as const,
              }
            : null,
          conversationId: result.conversationId ?? null,
          messageId: result.messageId ?? null,
          flight: completedFlight ?? result.flight ?? null,
          flightId: completedFlight?.id ?? result.flight?.id ?? null,
          output:
            waitResult.waitStatus === "completed" || waitResult.waitStatus === "terminal"
              ? completedFlight?.output ?? completedFlight?.summary ?? null
              : null,
          unresolvedTargetId,
          unresolvedTargetLabel: null,
          workItem: trackedWorkItem,
          workId: trackedWorkItem?.id ?? null,
          workUrl: workUrlFor(trackedWorkItem, ctx.call().env),
          ids: followArtifacts.ids,
          links: followArtifacts.links,
          followUrl: followArtifacts.followUrl,
          targetDiagnostic:
            result.targetDiagnostic ??
            buildExactTargetIdsDiagnostic(unresolvedTargetId ? [unresolvedTargetId] : []),
          startSuggestion: null,
        };
        return {
          content: createPlainTextContent(
            renderMcpAskSummary(structuredContent),
          ),
          structuredContent,
        };
      }

      const targetCheck = await diagnosePreciseTargetLabel({
        deps: ctx.deps,
        targetLabel,
        currentDirectory: resolvedCurrentDirectory,
      });
      if (targetCheck.blocked) {
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          senderId: resolvedSenderId,
          targetAgentId: null,
          targetSessionId: null,
          targetLabel: targetLabel!.trim(),
          replyToSessionId: resolvedReplyToSessionId ?? null,
          usedBroker: true,
          awaited: shouldAwait,
          waitStatus: "not_requested" as const,
          replyMode: resolvedReplyMode,
          delivery: "none" as const,
          notification: null,
          conversationId: null,
          messageId: null,
          flight: null,
          flightId: null,
          output: null,
          unresolvedTargetId: null,
          unresolvedTargetLabel: targetLabel!.trim(),
          workItem: null,
          workId: null,
          workUrl: null,
          targetDiagnostic: targetCheck.diagnostic,
          startSuggestion: targetCheck.startSuggestion,
        };
        return {
          content: createPlainTextContent(
            renderMcpAskSummary(structuredContent),
          ),
          structuredContent,
        };
      }

      const result = await ctx.deps.askQuestion({
        senderId: resolvedSenderId,
        targetLabel: targetLabel!.trim(),
        body,
        workItem,
        channel,
        shouldSpeak,
        labels,
        replyToSessionId: resolvedReplyToSessionId,
        ...(resolvedReplyToSessionHarness ? { replyToSessionHarness: resolvedReplyToSessionHarness } : {}),
        ...(resolvedReplyToRootSessionId ? { replyToRootSessionId: resolvedReplyToRootSessionId } : {}),
        ...(ctx.call().env.TRACEPARENT ? { traceparent: ctx.call().env.TRACEPARENT } : {}),
        replyMode: resolvedReplyMode,
        currentDirectory: resolvedCurrentDirectory,
        source: "scout-mcp",
      });
      const waitResult = shouldAwait
        ? await waitForFlightForMcp({
            deps: ctx.deps,
            brokerUrl: ctx.deps.resolveBrokerUrl(),
            flight: result.flight ?? null,
            timeoutSeconds,
          })
        : { flight: null, waitStatus: "not_requested" as const };
      const completedFlight = waitResult.flight;
      const trackedWorkItem = result.workItem ?? null;
      const notificationScheduled =
        resolvedReplyMode === "notify"
        && replyNotificationsEnabled
        && Boolean(result.flight);
      const followArtifacts = buildScoutFollowArtifacts(
        {
          flight: completedFlight ?? result.flight ?? null,
          conversationId: result.conversationId ?? null,
          workItem: trackedWorkItem,
          targetAgentId: result.flight?.targetAgentId ?? null,
        },
        ctx.call().env,
      );
      if (notificationScheduled && result.flight) {
        scheduleScoutReplyNotification({
          server: ctx.server,
          deps: ctx.deps,
          brokerUrl: ctx.deps.resolveBrokerUrl(),
          flight: result.flight,
          context: {
            currentDirectory: resolvedCurrentDirectory,
            senderId: resolvedSenderId,
            targetAgentId: result.flight.targetAgentId ?? null,
            targetLabel: targetLabel!.trim(),
            conversationId: result.conversationId ?? null,
            messageId: result.messageId ?? null,
            bindingRef: result.bindingRef ? `ref:${result.bindingRef}` : null,
            flightId: result.flight.id,
            workItem: trackedWorkItem,
            workId: trackedWorkItem?.id ?? null,
            workUrl: workUrlFor(trackedWorkItem, ctx.call().env),
            ids: followArtifacts.ids,
            links: followArtifacts.links,
            followUrl: followArtifacts.followUrl,
          },
        });
      }
      const startSuggestion = result.unresolvedTarget
        ? await buildStartSuggestionForTarget(
            result.unresolvedTarget,
            resolvedCurrentDirectory,
          )
        : null;
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        senderId: resolvedSenderId,
        targetAgentId: result.flight?.targetAgentId ?? null,
        targetSessionId: null,
        targetLabel: targetLabel!.trim(),
        replyToSessionId: resolvedReplyToSessionId ?? null,
        usedBroker: result.usedBroker,
        awaited: shouldAwait,
        waitStatus: waitResult.waitStatus,
        replyMode: resolvedReplyMode,
        delivery: notificationScheduled
          ? "mcp_notification" as const
          : shouldAwait
            ? "inline" as const
            : "none" as const,
        notification: resolvedReplyMode === "notify"
          ? {
              method: "notifications/scout/reply" as const,
              status: notificationScheduled ? "scheduled" as const : "not_scheduled" as const,
            }
          : null,
        conversationId: result.conversationId ?? null,
        messageId: result.messageId ?? null,
        bindingRef: result.bindingRef ? `ref:${result.bindingRef}` : null,
        flight: completedFlight ?? result.flight ?? null,
        flightId: completedFlight?.id ?? result.flight?.id ?? null,
        output:
          waitResult.waitStatus === "completed" || waitResult.waitStatus === "terminal"
            ? completedFlight?.output ?? completedFlight?.summary ?? null
            : null,
        unresolvedTargetId: null,
        unresolvedTargetLabel: result.unresolvedTarget ?? null,
        workItem: trackedWorkItem,
        workId: trackedWorkItem?.id ?? null,
        workUrl: workUrlFor(trackedWorkItem, ctx.call().env),
        ids: followArtifacts.ids,
        links: followArtifacts.links,
        followUrl: followArtifacts.followUrl,
        targetDiagnostic: result.targetDiagnostic ?? null,
        startSuggestion,
      };
      return {
        content: createPlainTextContent(
          renderMcpAskSummary(structuredContent),
        ),
        structuredContent,
      };
    },
  );
  }

  ctx.registerTool(
    "work_start",
    {
      title: "Start Multi-Agent Scout Work",
      description:
        "Start multi-agent Scout work (panel, relay, bakeoff, pool, or sweep). Returns workId and Follow URL; pass dryRun=true to preview resolved workers.",
      inputSchema: z.object({
        runContract: runContractField,
        brief: z.string().min(1).describe("Task brief."),
        title: z.string().min(1).optional().describe("Concise title."),
        mode: z.enum(WORK_PLAN_MODES).optional().describe("panel (default) | relay | bakeoff | pool | sweep."),
        workers: z.array(z.string().min(1)).optional().describe("Worker specs (roles, harnesses, profiles, model names, RuntimeSpecs, or @host)."),
        synthesize: z.union([z.string().min(1), z.literal(false)]).optional().describe("Synthesizer/judge target, or false to disable."),
        items: z.array(z.string().min(1)).optional().describe("Work items (pool mode)."),
        minCompleted: z.number().int().min(1).optional().describe("Minimum non-optional completions. Pool defaults to all, panel/bakeoff to one."),
        optionalIndices: z.array(z.number().int().min(0)).optional().describe("Zero-based item (pool) or worker (panel/bakeoff) indices excluded from coverage."),
        concurrency: z.number().int().min(1).optional().describe("Max concurrent items (pool mode)."),
        worktrees: z.boolean().optional().describe("Isolate contenders in git worktrees (default true for bakeoff)."),
        projectPath: z.string().min(1).optional().describe("Project root (default cwd)."),
        representativePage: z.string().min(1).optional().describe("Representative route (sweep mode)."),
        pages: z.array(z.string().min(1)).optional().describe("Routes (sweep mode)."),
        lifecycle: z.string().min(1).optional().describe("Lifecycle preset id."),
        channel: z.string().min(1).optional(),
        role: z.string().min(1).optional(),
        lead: z.string().min(1).optional(),
        watch: z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional()
          .describe("Watcher for this work: a setup name from crew.json (\"watcher\" is built in), or {setup?, every?, anchors?, paths?, session?, instructions?}. It stops with the work."),
        requestId: z.string().min(1).max(256).optional().describe("Idempotency key."),
        dryRun: z.boolean().optional().describe("Preview plan without dispatching."),
        currentDirectory: z.string().optional(),
      }).strict(),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_FLIGHT_TAIL_TOOL_META,
    },
    async (input) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        input.currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const spec: WorkPlanSpec = {
        brief: input.brief.trim(),
        projectPath: input.projectPath?.trim() || resolvedCurrentDirectory,
        ...(input.title ? { title: input.title } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.workers?.length ? { workers: input.workers } : {}),
        ...(input.synthesize !== undefined ? { synthesize: input.synthesize } : {}),
        ...(input.items?.length ? { items: input.items } : {}),
        ...(input.minCompleted !== undefined ? { minCompleted: input.minCompleted } : {}),
        ...(input.optionalIndices ? { optionalIndices: input.optionalIndices } : {}),
        ...(input.concurrency !== undefined ? { concurrency: input.concurrency } : {}),
        ...(input.worktrees !== undefined ? { worktrees: input.worktrees } : {}),
        ...(input.representativePage ? { representativePage: input.representativePage } : {}),
        ...(input.pages?.length ? { pages: input.pages } : {}),
        ...(input.lifecycle ? { lifecycle: input.lifecycle } : {}),
        ...(input.channel ? { channel: input.channel } : {}),
        ...(input.role ? { role: input.role } : {}),
        ...(input.lead ? { lead: input.lead } : {}),
        // The runtime checks the setup, so every client gets the same answer.
        ...(input.watch !== undefined ? { watch: input.watch as WorkPlanSpec["watch"] } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.dryRun ? { dryRun: true } : {}),
        requesterId: await resolveMcpSenderId(ctx.deps, undefined, resolvedCurrentDirectory, ctx.call().env),
      };
      if (input.runContract !== undefined) {
        spec.runContract = parseRunContractInput(input.runContract, { ask: false });
        if (!ctx.deps.startWorkPlan) await requireRunContracts(brokerUrl);
      }
      if (!ctx.deps.startWorkPlan && (spec.minCompleted !== undefined || spec.optionalIndices !== undefined)) {
        await requireWorkCoverage(brokerUrl);
      }
      if (!ctx.deps.startWorkPlan && spec.watch !== undefined) await requireWatchSetups(brokerUrl);
      const result = ctx.deps.startWorkPlan
        ? await ctx.deps.startWorkPlan(brokerUrl, spec)
        : await requestScoutBrokerJson<WorkStartResponse>(brokerUrl, "/v1/work/start", {
            method: "POST",
            headers: { [SCOUT_INCLUDE_HEADER]: "machine" },
            body: spec,
            signal: AbortSignal.timeout(30_000),
          }).catch((error: unknown) => {
            const refusal = workStartRefusal(error);
            throw refusal ? new Error(refusal) : error;
          });
      const firstFlightId = result.workers.find((w) => w.flightId)?.flightId ?? null;
      const structuredContent = {
        ...result,
        flightId: firstFlightId,
        workUrl: result.followUrl,
      };
      const routeLines = workerRouteFormatter();
      const workerLines = result.workers.flatMap((w, i) => [
        `  ${i + 1}. ${w.label}${w.flightId ? ` (${w.flightId})` : ""} — ${w.state}`,
        ...routeLines(w),
      ]);
      if (result.synthesizer) {
        workerLines.push(`  -> ${result.synthesizer.label} — ${result.synthesizer.state}`, ...routeLines(result.synthesizer));
      }
      const text = [
        `${result.dryRun ? "Dry-run plan" : "Started"} ${result.workId} (${result.mode} · ${result.topology.kind} · ${result.state})`,
        `Follow: ${result.followUrl}`,
        ...(result.coverage ? [formatWorkCoverage(result)] : []),
        ...(result.watch ? [await formatWatch(result.watch)] : []),
        ...workerLines,
        ...formatPlanMachines(result.machines).map((line) => `Machine: ${line}`),
        ...(result.warnings ?? []).map((warning) => `Warning: ${warning}`),
      ].join("\n");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "flight_get",
    {
      title: "Get Scout Task",
      description:
        "Fetch the current broker flight state for a previously-created Scout task. Use this with a flightId returned by ask to observe long-running work without blocking the original ask call.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        flightId: z.string().min(1),
      }),
      outputSchema: invocationLookupResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_FLIGHT_TAIL_TOOL_META,
    },
    async ({ currentDirectory, flightId }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const trimmedFlightId = flightId.trim();
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const flight = await ctx.deps.getFlight(brokerUrl, trimmedFlightId);
      const lifecycle = await loadInvocationLifecycleForFlight({
        deps: ctx.deps,
        brokerUrl,
        flight,
      });
      const structuredContent = buildInvocationLookupContent({
        currentDirectory: resolvedCurrentDirectory,
        flightId: trimmedFlightId,
        flight,
        lifecycle,
        waitStatus: "not_requested",
        env: ctx.call().env,
      });
      return {
        content: createPlainTextContent(
          renderInvocationLookupSummary(structuredContent),
        ),
        structuredContent,
      };
    },
  );

  const invocationsWaitInputSchema = z.object({
    currentDirectory: z.string().optional(),
    flightId: z.string().min(1),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(300)
      .default(30)
      .describe("Caller wait budget in seconds; elapsed time returns the latest state and does not cancel or fail the ask."),
  });
  async function handleInvocationsWait(
    { currentDirectory, flightId, timeoutSeconds }: z.infer<typeof invocationsWaitInputSchema>,
    extra?: {
      signal?: AbortSignal;
      _meta?: { progressToken?: string | number };
      sendNotification?: (notification: {
        method: "notifications/progress";
        params: {
          progressToken: string | number;
          progress: number;
          total?: number;
          message?: string;
        };
      }) => Promise<void>;
    },
  ) {
    const resolvedCurrentDirectory = resolveToolCurrentDirectory(
      currentDirectory,
      ctx.call().defaultCurrentDirectory,
    );
    const requestedId = flightId.trim();
    const brokerUrl = ctx.deps.resolveBrokerUrl();
    // Accept an invocation id too, or a caller/generated requestId after an
    // uncertain disconnect (resolved via requester-scoped GET /v1/request-receipts/:id).
    let requestedInvocationId = requestedId.startsWith("inv-") ? requestedId : undefined;
    let trimmedFlightId = requestedInvocationId
      ? (await ctx.deps.getFlight(brokerUrl, requestedInvocationId))?.id ?? requestedId
      : requestedId;
    if (!requestedId.startsWith("flt-") && !requestedId.startsWith("inv-")) {
      const requesterId = await resolveMcpSenderId(ctx.deps, undefined, resolvedCurrentDirectory, ctx.call().env);
      const requesterCandidates = resolveWaitReceiptRequesterCandidates(
        brokerUrl,
        requesterId,
        resolvedCurrentDirectory,
        ctx.call().env,
      );
      let lookup: Awaited<ReturnType<typeof lookupScoutAskRequestReceipt>> = { state: "absent" };
      for (const candidate of requesterCandidates) {
        lookup = await (ctx.deps.lookupRequestReceipt ?? lookupScoutAskRequestReceipt)(brokerUrl, {
          requestId: requestedId,
          requesterId: candidate,
          operation: "deliver",
        });
        if (lookup.state !== "absent") break;
      }
      if (lookup.state === "done") {
        if (lookup.invocationId) requestedInvocationId = lookup.invocationId;
        trimmedFlightId = lookup.flightId
          ?? (lookup.invocationId ? (await ctx.deps.getFlight(brokerUrl, lookup.invocationId))?.id : undefined)
          ?? trimmedFlightId;
      } else if (lookup.state === "unknown") {
        throw new Error(
          `Request receipt for ${requestedId} is still unknown on the runtime; wait for reconciliation instead of launching a replacement ask.`,
        );
      }
    }
    let flight: ScoutFlightRecord | null = null;
    let waitStatus: "completed" | "terminal" | "pending" = "pending";

    // Emit periodic MCP progress notifications (~15s) when the client supplied
    // `_meta.progressToken` so clients honoring progress keep single waits alive.
    const progressToken = extra?._meta?.progressToken;
    const sendNotification = extra?.sendNotification;
    const waitStartedAt = Date.now();
    const progressHeartbeatMs = ctx.deps.progressHeartbeatMs ?? 15_000;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    if (progressToken !== undefined && typeof sendNotification === "function" && progressHeartbeatMs > 0) {
      progressTimer = setInterval(() => {
        const elapsedSeconds = Math.max(1, Math.round((Date.now() - waitStartedAt) / 1000));
        void sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: Math.min(elapsedSeconds, timeoutSeconds),
            total: timeoutSeconds,
            message: `Waiting for flight ${trimmedFlightId} (${elapsedSeconds}s / ${timeoutSeconds}s)`,
          },
        }).catch(() => {});
      }, progressHeartbeatMs);
      progressTimer.unref?.();
    }

    try {
      flight = await ctx.deps.waitForFlight(
        brokerUrl,
        trimmedFlightId,
        {
          timeoutSeconds,
          returnOnWaiting: true,
          ...(requestedInvocationId ? { invocationId: requestedInvocationId } : {}),
          ...(extra?.signal ? { signal: extra.signal } : {}),
        },
      );
      waitStatus = flight?.state === "completed" ? "completed" : "pending";
    } catch (error) {
      if (error instanceof ScoutFlightWaitError && error.flight) {
        flight = error.flight;
      } else {
        const lookupId = error instanceof ScoutFlightWaitError
          ? (error.invocationId ?? error.flightId ?? trimmedFlightId)
          : trimmedFlightId;
        flight = await ctx.deps.getFlight(brokerUrl, lookupId);
      }
      if (flight && flightSettlesAsk(flight)) {
        waitStatus = "terminal";
      } else if (!isScoutFlightWaitTimeoutError(error)) {
        throw error;
      }
    } finally {
      if (progressTimer) {
        clearInterval(progressTimer);
      }
    }
    const lifecycle = await loadInvocationLifecycleForFlight({
      deps: ctx.deps,
      brokerUrl,
      flight,
    });

    const structuredContent = buildInvocationLookupContent({
      currentDirectory: resolvedCurrentDirectory,
      flightId: flight?.id ?? trimmedFlightId,
      flight,
      lifecycle,
      waitStatus,
      env: ctx.call().env,
    });
    return {
      content: createPlainTextContent(
        renderInvocationLookupSummary(structuredContent),
      ),
      structuredContent,
    };
  }

  ctx.registerTool(
    "wait",
    {
      title: "Wait For Scout Task",
      description:
        "Wait briefly for a previously-created Scout task to finish, then return the latest flight state. This is a bounded follow-up wait, not the long-running ask submission path.",
      inputSchema: invocationsWaitInputSchema,
      outputSchema: invocationLookupResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: ctx.codex ? undefined : SCOUT_FLIGHT_TAIL_TOOL_META,
    },
    handleInvocationsWait,
  );
}
