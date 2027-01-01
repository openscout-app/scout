import { z } from "zod";

import {
  AGENT_HARNESSES,
  EXECUTION_MODES,
  SCOUT_PERMISSION_PROFILES,
  SCOUT_REASONING_EFFORTS,
  SCOUT_TASK_CALLBACK_MAX_CODE_LENGTH,
  SHOW_ID_PATTERN,
  SHOW_ITEM_ID_PATTERN,
  validateSandboxProfileName,
  validateScoutRuntimeTuple,
  validateInvocationExecutionPreference,
  validateWorkloadSlug,
  type DecisionCardSubmission,
  type InvocationRequest,
  type ScoutDeliverRequest,
  type ScoutFallbackRunReport,
  type ScoutOperatorSignal,
  type ScoutOwnedRuntimeCatalog,
  type ScoutRouteTarget,
} from "@openscout/protocol";

import { stripClientApprovalMetadata } from "./cloud-steer-approvals.js";
import type { BrokerRouteTargetInput } from "./scout-dispatcher.js";

const INVOCATION_ACTIONS = [
  "consult",
  "execute",
  "summarize",
  "status",
  "wake",
] as const;

const INVOCATION_SESSION_POLICIES = [
  "new",
  "reuse",
  "existing",
  "fork",
  "any",
] as const;

const ROUTE_AMBIGUOUS_POLICIES = ["reject", "ask"] as const;

const nonEmptyString = z.string().refine((value) => value.trim().length > 0, {
  message: "Required",
});

const optionalNonEmptyString = nonEmptyString.optional();

const trimmedNonEmptyString = nonEmptyString.transform((value) => value.trim());

const metadataMapSchema = z.record(z.string(), z.unknown());

/** A client cannot approve its own request, so its approval claims stop here. */
function withoutClientApprovals<T extends object>(payload: T, fields: readonly string[]): T {
  const next = { ...payload } as Record<string, unknown>;
  for (const field of fields) {
    const metadata = next[field];
    if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
      next[field] = stripClientApprovalMetadata(metadata as Record<string, unknown>);
    }
  }
  return next as T;
}

const epochMs = z.number().int().nonnegative().max(8_640_000_000_000_000);

export const scoutFallbackRunReportSchema: z.ZodType<ScoutFallbackRunReport> = z.object({
  requestId: trimmedNonEmptyString,
  requesterId: trimmedNonEmptyString.optional(),
  body: z.string().optional(),
  projectPath: trimmedNonEmptyString,
  harness: trimmedNonEmptyString,
  requestedModel: trimmedNonEmptyString.optional(),
  model: trimmedNonEmptyString.optional(),
  nativeSessionId: trimmedNonEmptyString.optional(),
  startedAt: epochMs,
  completedAt: epochMs,
  ok: z.boolean(),
  exitCode: z.number().int().optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  fallbackReason: trimmedNonEmptyString,
}).strict();

const scoutRoutePolicySchema = z.object({
  preferLocalNodeId: optionalNonEmptyString,
  ambiguous: z.enum(ROUTE_AMBIGUOUS_POLICIES).optional(),
  allowHistoricalDirectId: z.boolean().optional(),
  allowStaleDirectId: z.boolean().optional(),
}).passthrough();

const routeTargetValueSchema = {
  value: optionalNonEmptyString,
};

const scoutRouteTargetSchema: z.ZodType<ScoutRouteTarget> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("agent_id"),
    agentId: nonEmptyString,
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("agent_label"),
    label: nonEmptyString,
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("existing_handle"),
    handle: nonEmptyString,
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("runtime_profile"),
    profile: nonEmptyString,
    projectPath: nonEmptyString,
    reasoningEffort: z.enum(SCOUT_REASONING_EFFORTS).optional(),
    host: nonEmptyString.optional(),
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("route_alias"),
    alias: nonEmptyString,
    scope: z.object({
      projectKey: optionalNonEmptyString,
      projectRoot: optionalNonEmptyString,
      nodeId: optionalNonEmptyString,
    }).passthrough().optional(),
    bindingId: optionalNonEmptyString,
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("target_handle"),
    handle: nonEmptyString,
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("session_id"),
    sessionId: nonEmptyString,
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("binding_ref"),
    ref: nonEmptyString,
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("project_path"),
    projectPath: nonEmptyString,
    host: nonEmptyString.optional(),
    environment: nonEmptyString.optional(),
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("channel"),
    channel: nonEmptyString,
    ...routeTargetValueSchema,
  }).passthrough(),
  z.object({
    kind: z.literal("broadcast"),
    ...routeTargetValueSchema,
  }).passthrough(),
]);

const invocationForkContextOptionsSchema = z.object({
  maxMessages: z.number().int().positive().optional(),
  maxBytes: z.number().int().positive().optional(),
  includeBrokerRecords: z.boolean().optional(),
  includeObservedHarnessMaterial: z.boolean().optional(),
}).passthrough();

const invocationSessionLineageSchema = z.object({
  parentSessionId: optionalNonEmptyString,
  parentHarnessThreadId: optionalNonEmptyString,
  forkSourceKind: z.enum(["native_thread_clone", "scout_state_snapshot"]).optional(),
  forkSourceId: optionalNonEmptyString,
  forkedAt: z.number().int().nonnegative().optional(),
  metadata: metadataMapSchema.optional(),
}).passthrough();

export const sandboxRequirementSchema = z.object({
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
}).strict().refine(
  (value) => Object.keys(value).length > 0,
  { message: "Sandbox require object must specify at least one constraint" },
);

export const sandboxRequestSchema = z.object({
  profile: z.string().refine(
    (value) => value === "none" || validateSandboxProfileName(value),
    { message: "Invalid sandbox profile name" },
  ).optional(),
  require: sandboxRequirementSchema.optional(),
}).strict().refine(
  (value) => value.profile !== undefined || value.require !== undefined,
  { message: "Sandbox request must specify a profile or require constraints" },
);

const invocationExecutionPreferenceSchema = (runtimeCatalog?: ScoutOwnedRuntimeCatalog) => z.object({
  harness: z.enum(AGENT_HARNESSES).optional(),
  model: optionalNonEmptyString,
  reasoningEffort: z.enum(SCOUT_REASONING_EFFORTS).optional(),
  permissionProfile: z.enum(SCOUT_PERMISSION_PROFILES).optional(),
  placement: z.enum(["background", "foreground", "attached", "sandboxed"]).optional(),
  executionMode: z.enum(EXECUTION_MODES).optional(),
  workload: z.string().refine(validateWorkloadSlug, {
    message: "Invalid workload slug",
  }).optional(),
  sandbox: sandboxRequestSchema.optional(),
  session: z.enum(INVOCATION_SESSION_POLICIES).optional(),
  targetSessionId: optionalNonEmptyString,
  forkFromStateId: optionalNonEmptyString,
  forkFromSessionId: optionalNonEmptyString,
  forkContext: invocationForkContextOptionsSchema.optional(),
  lineage: invocationSessionLineageSchema.optional(),
  // Hard per-turn budget — a requester may wait far longer than any single
  // turn should run, so this is capped independently of timeoutMs.
  turnBudgetMs: z.number().int().positive().max(6 * 60 * 60_000).optional(),
}).passthrough().superRefine((execution, ctx) => {
  const requestingSandbox =
    execution.sandbox !== undefined
    && (execution.sandbox.profile !== "none" || execution.sandbox.require !== undefined);
  if (requestingSandbox && execution.placement === "foreground") {
    ctx.addIssue({
      code: "custom",
      path: ["placement"],
      message: "Sandboxed execution cannot use placement='foreground'.",
    });
  }
  if (execution.placement === "sandboxed" && execution.sandbox?.profile === "none") {
    ctx.addIssue({
      code: "custom",
      path: ["placement"],
      message: "placement='sandboxed' cannot be combined with sandbox profile 'none'.",
    });
  }
  if (execution.executionMode === "work" && execution.workload !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["workload"],
      message: "executionMode='work' cannot specify a workload slug.",
    });
  }
  for (const message of validateInvocationExecutionPreference(execution)) {
    ctx.addIssue({ code: "custom", message });
  }
  // Tuple legality runs against the supplied owned catalog — the broker's live
  // snapshot on request paths — not a compiled-in harness/model list. Callers
  // without a live snapshot get the bundled default (see the parameter doc on
  // validateScoutRuntimeTuple).
  for (const issue of validateScoutRuntimeTuple(execution, undefined, runtimeCatalog)) {
    ctx.addIssue({
      code: "custom",
      path: [issue.dimension],
      message: issue.message,
    });
  }
});

export const brokerOperatorSignalSchema: z.ZodType<ScoutOperatorSignal> =
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("notify"),
      notificationPolicy: z.object({ requested: z.boolean(), priority: z.enum(["normal", "interrupting"]) }).strict().optional(),
      blocking: z.literal(false),
      replyExpectation: z.literal("none"),
    }).strict(),
    z.object({
      kind: z.literal("consult"),
      notificationPolicy: z.object({ requested: z.boolean(), priority: z.enum(["normal", "interrupting"]) }).strict().optional(),
      blocking: z.literal(false),
      replyExpectation: z.literal("optional"),
      defaultAction: trimmedNonEmptyString,
    }).strict(),
    // `question` is trimmedNonEmptyString at the boundary, so a need with no
    // question is rejected by the broker as well as by the CLI. The empty
    // attention card that started this could not survive either gate.
    z.object({
      kind: z.literal("need"),
      notificationPolicy: z.object({ requested: z.boolean(), priority: z.enum(["normal", "interrupting"]) }).strict().optional(),
      blocking: z.literal(true),
      replyExpectation: z.literal("required"),
      question: trimmedNonEmptyString,
      requestKind: z.literal("permission").optional(),
      options: z.array(trimmedNonEmptyString).nonempty().optional(),
      blockedReason: trimmedNonEmptyString.optional(),
    }).strict(),
  ]);

export const brokerDeliverRequestSchema: z.ZodType<ScoutDeliverRequest> = z.object({
  body: trimmedNonEmptyString,
  // A previous broker rejects this new discriminant instead of ignoring the
  // option and silently starting ordinary consult execution.
  intent: z.enum(["tell", "consult", "session_input", "explicit_consult", "task_ask"]),
  task: z.object({ version: z.literal(1), ref: nonEmptyString.optional(), continue: nonEmptyString.optional(), successor: z.object({ host: nonEmptyString.optional(), projectPath: nonEmptyString.optional() }).strict().optional(), cancel: z.boolean().optional(), steer: z.boolean().optional(), fyi: z.boolean().optional(), operator: z.boolean().optional(), notify: z.boolean().optional(), defaultAction: nonEmptyString.optional(), window: z.number().positive().optional(), options: z.array(nonEmptyString).optional(), permission: z.boolean().optional(), because: nonEmptyString.optional(), callback: z.object({ code: z.string().trim().min(1).max(SCOUT_TASK_CALLBACK_MAX_CODE_LENGTH) }).strict().optional(),
    skill: nonEmptyString.optional(),
    // The card's field rules live in validateTaskAsk, shared with the CLI and MCP.
    decision: z.custom<DecisionCardSubmission>(value => Boolean(value) && typeof value === "object" && !Array.isArray(value), "decision must be an object").optional(),
    // An older broker refuses this field (the object is strict) rather than dropping it.
    subject: z.object({ kind: z.literal("show"), itemId: z.string().regex(SHOW_ITEM_ID_PATTERN), showId: z.string().regex(SHOW_ID_PATTERN) }).strict().optional() }).strict().optional(),
  decisionImages: z.array(z.object({ data: z.string().min(1), mediaType: z.string().min(1), fileName: z.string().optional() }).passthrough()).max(3).optional(),
  completion: z.object({ mode: z.literal("explicit") }).strict().optional(),
  relation: z.object({ parentFlightId: nonEmptyString, kind: z.enum(["joined", "continuation"]) }).strict().optional(),
  operatorSignal: brokerOperatorSignalSchema.optional(),
  sessionDelivery: z.literal("in_place_or_resume").optional(),
}).passthrough().refine(
  (payload) => {
    const invMeta = (payload as Record<string, unknown>).invocationMetadata;
    const msgMeta = (payload as Record<string, unknown>).messageMetadata;
    const hasReserved = (meta: unknown) =>
      Boolean(meta && typeof meta === "object" && "brokerAuthorizedProjectRoot" in (meta as Record<string, unknown>));
    return !hasReserved(invMeta) && !hasReserved(msgMeta);
  },
  "reserved broker sandbox workspace metadata cannot be supplied by caller",
).refine(
  payload => (payload.intent === "session_input") === (payload.sessionDelivery === "in_place_or_resume"),
  "session input requires its versioned wire intent and delivery option",
).refine(
  payload => !(payload.workItem && typeof payload.workItem === "object" && "runContract" in payload.workItem),
  "Use top-level runContract, not workItem.runContract",
).refine(
  payload => payload.intent === "task_ask" || ((payload.intent === "explicit_consult") === Boolean(payload.completion || payload.relation)),
  "completion contracts require explicit_consult wire intent",
).refine(payload => (payload.intent === "task_ask") === Boolean(payload.task), "task asks require task_ask wire intent").transform(payload => ({ ...withoutClientApprovals(payload, ["invocationMetadata", "messageMetadata"]), intent: payload.intent === "session_input" || payload.intent === "explicit_consult" || payload.intent === "task_ask" ? "consult" as const : payload.intent }));

export function brokerInvocationRequestSchemaFor(
  runtimeCatalog?: ScoutOwnedRuntimeCatalog,
): z.ZodType<Omit<InvocationRequest, "origin"> & { origin?: InvocationRequest["origin"] } & BrokerRouteTargetInput> {
  return z.object({
  id: nonEmptyString,
  origin: z.object({ sessionAddress: z.string().optional(), source: z.enum(["unknown", "claimed", "verified"]),
    runningFlightId: z.string().optional() }).optional(),
  traceparent: z.string().optional(),
  requestId: nonEmptyString.max(256).optional(),
  requesterId: nonEmptyString,
  requesterNodeId: nonEmptyString,
  targetAgentId: nonEmptyString,
  targetNodeId: optionalNonEmptyString,
  action: z.enum(INVOCATION_ACTIONS),
  task: z.string().min(1),
  collaborationRecordId: optionalNonEmptyString,
  conversationId: optionalNonEmptyString,
  messageId: optionalNonEmptyString,
  context: metadataMapSchema.optional(),
  execution: invocationExecutionPreferenceSchema(runtimeCatalog).optional(),
  ensureAwake: z.boolean(),
  stream: z.boolean(),
  timeoutMs: z.number().int().positive().optional(),
  labels: z.array(nonEmptyString).optional(),
  createdAt: z.number().int().nonnegative(),
  metadata: metadataMapSchema.optional(),
  target: scoutRouteTargetSchema.nullish(),
  targetSessionId: nonEmptyString.nullish(),
  targetLabel: nonEmptyString.nullish(),
  routePolicy: scoutRoutePolicySchema.nullish(),
}).passthrough().refine(payload => payload.metadata?.completion === undefined
  && payload.metadata?.completionRelation === undefined
  && payload.metadata?.completionLocalNodeId === undefined
  && payload.metadata?.brokerAuthorizedProjectRoot === undefined,
  "completion contracts must enter through ask /v1/deliver")
    .transform(payload => withoutClientApprovals(payload, ["metadata"]));
}

/** Boundary schema validated against the bundled catalog; request paths that
 * can supply the broker's live snapshot should use
 * `brokerInvocationRequestSchemaFor` instead. */
export const brokerInvocationRequestSchema = brokerInvocationRequestSchemaFor();
