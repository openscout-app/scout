import { homedir } from "node:os";
import { z, ZodError } from "zod";
import { TOOL_USE_GROUP_BY_VALUES, type ToolUseQueryInput, type ToolUseQueryResult, type ToolUseSummaryResult } from "@openscout/runtime/client";
import type { ToolUseQueryExecutionOptions } from "@openscout/runtime/storage";
import {
  A2A_GRANT_ACTIONS,
  NormalizedBlockerKindSchema,
  NormalizedSessionStateSchema,
  NormalizedToolCallKindSchema,
  NormalizedToolCallStatusSchema,
  ORCHESTRATION_ROLE_IDS,
} from "@openscout/protocol";
import { deferred, lazyCall } from "./lazy.ts";

const callbackSandbox = deferred(() => import("@openscout/runtime/task-callback-sandbox"));
type SandboxedFunction = Awaited<ReturnType<typeof callbackSandbox>>["runSandboxedFunction"];
type SandboxFunction = Parameters<SandboxedFunction>[0]["scout"][string];
type SandboxFailureReason = NonNullable<Extract<Awaited<ReturnType<SandboxedFunction>>, { ok: false }>["failureReason"]>;
const queryRuntime = deferred(() => import("./query-runtime.ts"));
const queryToolUseIndex = lazyCall(queryRuntime, "queryToolUseIndex");
const summarizeToolUseIndex = lazyCall(queryRuntime, "summarizeToolUseIndex");

export const SCOUT_QUERY_DESCRIBE_SECTIONS = ["all", "core", "session", "providers", "address", "tools"] as const;
export type ScoutQueryDescribeSection = (typeof SCOUT_QUERY_DESCRIBE_SECTIONS)[number];
export type ScoutQueryOperationSection = Exclude<ScoutQueryDescribeSection, "all">;

export interface ScoutQueryOperation<TInput = unknown, TOutput = unknown> {
  readonly id: string;
  readonly section: ScoutQueryOperationSection;
  readonly namespace?: string;
  readonly methodName: string;
  readonly methodDts: string;
  readonly inputSchema: z.ZodType<TInput>;
  execute(input: TInput): Promise<TOutput>;
}

export interface ScoutQueryRunResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  operation?: string;
  field?: string;
  retryable: boolean;
  truncated: boolean;
  logs: string[];
}

const QUERY_ERROR_PREFIX = "__SCOUT_QUERY_ERR__:";
const DEFAULT_QUERY_TIMEOUT_MS = 15_000;
const MIN_QUERY_TIMEOUT_MS = 1_000;
const MAX_QUERY_TIMEOUT_MS = 60_000;
const DEFAULT_QUERY_SLICE_MS = 150;
const DEFAULT_QUERY_HOST_CALLS = 25;

const literalUnion = (values: readonly string[]): string => values.map((value) => JSON.stringify(value)).join(" | ");

/**
 * TypeScript shapes of the protocol's normalized session contract, for
 * `describe`. Enum members come from the Zod schemas; a parity test checks
 * every JSON Schema property appears here.
 */
export const SCOUT_QUERY_SESSION_TYPE_DEFS = [
  `type SessionRawRef =\n  | { kind: "jsonl_span"; harness: string; nativeSessionId: string; byteStart: number; byteEnd: number }\n  | { kind: "record_id"; harness: string; nativeSessionId: string; recordId: string };`,
  `type NormalizedSessionState = ${literalUnion(NormalizedSessionStateSchema.options)};`,
  `interface NormalizedBlocker { kind: ${literalUnion(NormalizedBlockerKindSchema.options)}; text: string; options?: string[]; rawRef: SessionRawRef | null; }`,
  `interface NormalizedOperatorMessage { id: string; at: number | null; text: string; rawRef: SessionRawRef | null; }`,
  `interface NormalizedAgentReply { id: string; at: number | null; text: string; final: boolean; rawRef: SessionRawRef | null; }`,
  `interface NormalizedToolCall { id: string; at: number | null; tool: string; kind: ${literalUnion(NormalizedToolCallKindSchema.options)}; target: string | null; status: ${literalUnion(NormalizedToolCallStatusSchema.options)}; rawRef: SessionRawRef | null; resultRawRef: SessionRawRef | null; }`,
  `interface NormalizedTurn { index: number; startedAt: number | null; endedAt: number | null; status: "open" | "ended"; prompt: NormalizedOperatorMessage | null; replies: NormalizedAgentReply[]; toolCalls: NormalizedToolCall[]; omitted: { replies: number; toolCalls: number }; rawRef: SessionRawRef | null; }`,
  `interface NormalizedSession { schema: "scout.normalized-session/v1"; identity: { nodeId: string; harness: string; nativeSessionId: string }; title: string | null; cwd: string | null; state: NormalizedSessionState; lastActivityAt: number | null; activeTool: string | null; goal: string | null; blockers: NormalizedBlocker[]; turns: NormalizedTurn[]; coverage: { format: "jsonl" | "records"; transcriptBytes: number; windowTruncated: boolean; turnsOmitted: number; redacted: true; scannedAt: number }; rawRef: SessionRawRef | null; }`,
  `interface SessionRawSlice { schema: "scout.session-raw-slice/v1"; identity: { nodeId: string; harness: string; nativeSessionId: string }; rawRef: SessionRawRef; records: string[]; bytes: number; truncated: boolean; redacted: true; }`,
].join("\n");

const SECTION_TYPE_DEFS: Record<ScoutQueryOperationSection, string> = {
  core: "",
  session: SCOUT_QUERY_SESSION_TYPE_DEFS,
  providers: [
    `type OrchestrationRoleId = ${ORCHESTRATION_ROLE_IDS.map((role) => JSON.stringify(role)).join(" | ")};`,
    `type RoutingBias = "capability" | "balanced" | "quota";`,
  ].join("\n"),
  address: [
    `type AddressScope = "machine" | "owner" | "team" | "global";`,
    `type AddressPosture = "read-only" | "sandboxed" | "approve-on-effect" | "auto";`,
    `type AddressGrantAction = ${A2A_GRANT_ACTIONS.map((action) => JSON.stringify(action)).join(" | ")};`,
    `interface AddressDiffChange { field: string; before: unknown; after: unknown; }`,
  ].join("\n"),
  tools: [
    `type ToolUseGroupBy = ${TOOL_USE_GROUP_BY_VALUES.map((dim) => JSON.stringify(dim)).join(" | ")};`,
    `interface ToolCallRawRef { kind: "jsonl_span"; harness: string; nativeSessionId: string; path: string; line: number; byteOffset: number; byteLength: number; byteStart: number; byteEnd: number; }`,
  ].join("\n"),
};

export class ScoutQueryOperationError extends Error {
  readonly retryable: boolean;
  readonly field?: string;

  constructor(message: string, options: { retryable?: boolean; field?: string } = {}) {
    super(message);
    this.name = "ScoutQueryOperationError";
    this.retryable = Boolean(options.retryable);
    this.field = options.field;
  }
}

function encodeOperationError(payload: {
  operation: string;
  field?: string;
  retryable: boolean;
  message: string;
}): Error {
  return new Error(`${QUERY_ERROR_PREFIX}${JSON.stringify(payload)}`);
}

function decodeOperationError(
  raw: string,
  failureReason?: SandboxFailureReason,
): {
  error: string;
  operation?: string;
  field?: string;
  retryable: boolean;
  truncated: boolean;
} {
  if (failureReason === "return_too_large") {
    return { error: raw, retryable: false, truncated: true };
  }
  if (failureReason === "timeout") {
    return { error: raw, retryable: true, truncated: false };
  }
  if (failureReason === "slice" || failureReason === "non_serializable" || failureReason === "sandbox_error") {
    return { error: raw, retryable: false, truncated: false };
  }

  const markerIndex = raw.indexOf(QUERY_ERROR_PREFIX);
  if (markerIndex !== -1) {
    const jsonSlice = raw.slice(markerIndex + QUERY_ERROR_PREFIX.length).trim();
    const firstLine = jsonSlice.split(/\r?\n/u, 1)[0] ?? jsonSlice;
    try {
      const parsed = JSON.parse(firstLine) as {
        operation?: string;
        field?: string;
        retryable?: boolean;
        message?: string;
      };
      return {
        error: parsed.message || raw,
        ...(parsed.operation ? { operation: parsed.operation } : {}),
        ...(parsed.field ? { field: parsed.field } : {}),
        retryable: Boolean(parsed.retryable),
        truncated: false,
      };
    } catch {
      // Fall through to non-retryable, non-truncated error.
    }
  }

  return {
    error: raw,
    retryable: false,
    truncated: false,
  };
}

function extractZodField(err: ZodError): { field?: string; message: string } {
  const issue = err.issues[0];
  if (!issue) return { message: err.message };
  if (issue.code === "unrecognized_keys" && issue.keys.length > 0) {
    return {
      field: issue.keys[0],
      message: `Unrecognized option "${issue.keys[0]}".`,
    };
  }
  const path = issue.path.length > 0 ? issue.path.join(".") : undefined;
  return {
    ...(path ? { field: path } : {}),
    message: path ? `${path}: ${issue.message}` : issue.message,
  };
}

/**
 * Compile one operation registry into QuickJS sandbox bindings. Every call is
 * validated against its strict Zod schema before executing.
 */
export function buildScoutQueryBindings(
  operations: readonly ScoutQueryOperation[],
): Record<string, SandboxFunction> {
  const bindings: Record<string, SandboxFunction> = {};
  for (const op of operations) {
    const bindingKey = op.namespace ? `${op.namespace}.${op.methodName}` : op.methodName;
    bindings[bindingKey] = async (...args: unknown[]) => {
      if (args.length > 1) {
        throw encodeOperationError({
          operation: op.id,
          retryable: false,
          message: `${op.id} accepts at most one argument object.`,
        });
      }
      const parsed = op.inputSchema.safeParse(args[0]);
      if (!parsed.success) {
        const detail = extractZodField(parsed.error);
        throw encodeOperationError({
          operation: op.id,
          ...(detail.field ? { field: detail.field } : {}),
          retryable: false,
          message: `${op.id} invalid input: ${detail.message}`,
        });
      }
      try {
        return await op.execute(parsed.data);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const retryable = error instanceof ScoutQueryOperationError ? error.retryable : false;
        const field = error instanceof ScoutQueryOperationError ? error.field : undefined;
        throw encodeOperationError({
          operation: op.id,
          ...(field ? { field } : {}),
          retryable,
          message,
        });
      }
    };
  }
  return bindings;
}

/**
 * Generate the TypeScript declaration strictly from the operations actually
 * registered for this server — guaranteeing 1:1 parity between describe and
 * runtime bindings.
 */
export function describeScoutQueryApi(
  section: ScoutQueryDescribeSection,
  operations: readonly ScoutQueryOperation[],
): string {
  const selected = section === "all"
    ? operations
    : operations.filter((op) => op.section === section);

  const header = [
    "// Scout Query (QuickJS WASM — strictly read-only, local metadata + dry-run previews only).",
    "// Session-pinned identity; no filesystem, network, process, imports, or write verbs.",
    "// Write an async snippet body (auto-wrapped) OR `export default async ({ scout }) => ...`.",
    "// Return any JSON value (<= 64 KB) or use console.log(...).",
  ].join("\n");

  const activeSections = new Set<ScoutQueryOperationSection>(selected.map((op) => op.section));
  const typeBlocks = [...activeSections]
    .map((sec) => SECTION_TYPE_DEFS[sec])
    .filter(Boolean);

  const rootMethods: string[] = [];
  const namespaced = new Map<string, string[]>();
  for (const op of selected) {
    if (op.namespace) {
      const list = namespaced.get(op.namespace) ?? [];
      list.push(`  ${op.methodDts}`);
      namespaced.set(op.namespace, list);
    } else {
      rootMethods.push(`  ${op.methodDts}`);
    }
  }

  const ifaceBlocks: string[] = [];
  const rootParts: string[] = [];

  if (rootMethods.length > 0) {
    ifaceBlocks.push(`interface ScoutQueryCoreApi {\n${rootMethods.join("\n\n")}\n}`);
    rootParts.push("ScoutQueryCoreApi");
  }

  for (const [ns, methods] of namespaced.entries()) {
    const ifaceName = `ScoutQuery${ns[0].toUpperCase()}${ns.slice(1)}Api`;
    ifaceBlocks.push(`interface ${ifaceName} {\n${methods.join("\n\n")}\n}`);
    rootParts.push(`{ ${ns}: ${ifaceName} }`);
  }

  const rootDecl = rootParts.length > 0
    ? `declare const scout: ${rootParts.join(" & ")};`
    : "declare const scout: Record<string, never>;";

  return [header, ...typeBlocks, ...ifaceBlocks, rootDecl].join("\n\n");
}

const HAS_EXPORT_DEFAULT = /(?:^|[\r\n;])\s*export\s+default\b/u;

export function wrapQuerySnippet(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) {
    throw new Error("code must be a non-empty JavaScript snippet or ES module");
  }
  if (HAS_EXPORT_DEFAULT.test(trimmed)) {
    return trimmed;
  }
  return `export default async function ({ scout, data }) {\n${trimmed}\n}`;
}

export async function runScoutQuery(input: {
  code: string;
  operations: readonly ScoutQueryOperation[];
  data?: Record<string, unknown>;
  timeoutMs?: number;
  maxReturnBytes?: number;
  hostCalls?: number;
  workerUrl?: URL;
}): Promise<ScoutQueryRunResult> {
  const wrapped = wrapQuerySnippet(input.code);
  const requestedTimeout = input.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const timeoutMs = Math.min(
    MAX_QUERY_TIMEOUT_MS,
    Math.max(MIN_QUERY_TIMEOUT_MS, Math.round(requestedTimeout)),
  );
  const bindings = buildScoutQueryBindings(input.operations);
  const { DEFAULT_SANDBOX_RETURN_BYTES, runSandboxedFunction } = await callbackSandbox();
  const run = await runSandboxedFunction({
    code: wrapped,
    data: input.data ?? {},
    scout: bindings,
    captureReturnValue: true,
    maxReturnBytes: input.maxReturnBytes ?? DEFAULT_SANDBOX_RETURN_BYTES,
    workerUrl: input.workerUrl,
    limits: {
      timeoutMs,
      sliceMs: DEFAULT_QUERY_SLICE_MS,
      hostCalls: input.hostCalls ?? DEFAULT_QUERY_HOST_CALLS,
    },
  });

  if (!run.ok) {
    const decoded = decodeOperationError(run.error ?? "query failed", run.failureReason);
    return {
      ok: false,
      error: decoded.error,
      ...(decoded.operation ? { operation: decoded.operation } : {}),
      ...(decoded.field ? { field: decoded.field } : {}),
      retryable: decoded.retryable,
      truncated: decoded.truncated,
      logs: run.logs,
    };
  }

  return {
    ok: true,
    value: run.value,
    retryable: false,
    truncated: false,
    logs: run.logs,
  };
}

function foldHomePath(value: string, home: string): string {
  if (home && value.startsWith(`${home}/`)) {
    return `~/${value.slice(home.length + 1)}`;
  }
  return value;
}

function foldToolUseQueryResultPaths(result: ToolUseQueryResult, home: string): ToolUseQueryResult {
  return {
    ...result,
    groups: result.groups.map((bucket) => ({
      ...bucket,
      samples: bucket.samples.map((sample) => ({
        ...sample,
        rawRef: {
          ...sample.rawRef,
          path: foldHomePath(sample.rawRef.path, home),
        },
      })),
    })),
    calls: result.calls.map((call) => ({
      ...call,
      projectRoot: call.projectRoot ? foldHomePath(call.projectRoot, home) : null,
      rawRef: {
        ...call.rawRef,
        path: foldHomePath(call.rawRef.path, home),
      },
    })),
    index: {
      ...result.index,
      indexPath: foldHomePath(result.index.indexPath, home),
    },
  };
}

function foldToolUseSummaryResultPaths(result: ToolUseSummaryResult, home: string): ToolUseSummaryResult {
  return {
    ...result,
    index: {
      ...result.index,
      indexPath: foldHomePath(result.index.indexPath, home),
    },
  };
}

const toolUseQueryCodeModeInputSchema = z.object({
  since: z.union([z.string().trim().min(1).max(64), z.number().int().min(0)]).optional(),
  until: z.union([z.string().trim().min(1).max(64), z.number().int().min(0)]).optional(),
  harness: z.union([z.string().trim().min(1).max(64), z.array(z.string().trim().min(1).max(64)).max(16)]).optional(),
  tool: z.string().trim().min(1).max(200).optional(),
  mcpServer: z.string().trim().min(1).max(200).optional(),
  commandBin: z.string().trim().min(1).max(100).optional(),
  sessionId: z.string().trim().min(1).max(200).optional(),
  project: z.string().trim().min(1).max(256).optional(),
  groupBy: z.enum(TOOL_USE_GROUP_BY_VALUES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  samples: z.number().int().min(0).max(10).optional(),
  includeCalls: z.boolean().optional(),
}).strict().optional();

const toolUseSummaryCodeModeInputSchema = z.object({
  since: z.union([z.string().trim().min(1).max(64), z.number().int().min(0)]).optional(),
  until: z.union([z.string().trim().min(1).max(64), z.number().int().min(0)]).optional(),
  harness: z.union([z.string().trim().min(1).max(64), z.array(z.string().trim().min(1).max(64)).max(16)]).optional(),
  project: z.string().trim().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict().optional();

export interface ToolUseCodeModeDeps {
  env?: NodeJS.ProcessEnv;
  indexPath?: string;
  queryToolUse?: (input: ToolUseQueryInput, options?: ToolUseQueryExecutionOptions) => ToolUseQueryResult;
  summarizeToolUse?: (
    input: Pick<ToolUseQueryInput, "since" | "until" | "harness" | "project" | "limit" | "indexPath">,
    options?: ToolUseQueryExecutionOptions,
  ) => ToolUseSummaryResult;
}

/**
 * Build strictly read-only `scout.tools.query(...)` and `scout.tools.summary(...)`
 * operations for `query` code mode.
 */
export function createToolUseQueryOperations(
  deps: ToolUseCodeModeDeps = {},
): ScoutQueryOperation[] {
  const home = deps.env?.HOME?.trim() || homedir();
  const runQuery = deps.queryToolUse ?? queryToolUseIndex;
  const runSummary = deps.summarizeToolUse ?? summarizeToolUseIndex;

  return [
    {
      id: "tools.query",
      section: "tools",
      namespace: "tools",
      methodName: "query",
      methodDts:
        "/** Query the local incremental 30-day cross-session tool-use index with aggregated groups, revealed-preference stats, and rawRef deep links. */\n  query(opts?: { since?: string | number; until?: string | number; harness?: string | string[]; tool?: string; mcpServer?: string; commandBin?: string; sessionId?: string; project?: string; groupBy?: ToolUseGroupBy; limit?: number; samples?: number; includeCalls?: boolean }): Promise<{ schema: \"scout.tool-use-query/v1\"; window: { sinceMs: number; untilMs: number; sinceIso: string; untilIso: string }; totals: { calls: number; distinctSessions: number; distinctTools: number; distinctHarnesses: number }; groupBy: ToolUseGroupBy; groups: Array<{ key: string; count: number; distinctSessions: number; sharePct: number; samples: Array<{ id: string; ts: number; harness: string; sessionId: string; toolName: string; commandBin: string | null; summary: string | null; rawRef: ToolCallRawRef }> }>; revealedPreference: { scoutMcpCalls: number; scoutCliCalls: number; scoutTotalCalls: number; rawHarnessCliCalls: number; scoutSharePct: number | null; scoutMcpByTool: Array<{ toolName: string; count: number; distinctSessions: number }>; rawHarnessCliByBin: Array<{ commandBin: string; count: number; distinctSessions: number }> }; calls: Array<{ id: string; sessionId: string; harness: string; ts: number; toolName: string; toolCategory: string; mcpServer: string | null; commandBin: string | null; status: string; summary: string | null; rawRef: ToolCallRawRef }> }>;",
      inputSchema: toolUseQueryCodeModeInputSchema,
      execute: async (opts: z.infer<typeof toolUseQueryCodeModeInputSchema>) => {
        const result = await runQuery(
          {
            ...(opts ?? {}),
            ...(deps.indexPath ? { indexPath: deps.indexPath } : {}),
            limit: opts?.limit ?? 25,
            samples: opts?.samples ?? 3,
          },
          { env: deps.env },
        );
        return foldToolUseQueryResultPaths(result, home);
      },
    },
    {
      id: "tools.summary",
      section: "tools",
      namespace: "tools",
      methodName: "summary",
      methodDts:
        "/** Compact 30-day cross-session tool-use summary: top tools, per-harness totals, and Scout-vs-raw-CLI revealed preference. */\n  summary(opts?: { since?: string | number; until?: string | number; harness?: string | string[]; project?: string; limit?: number }): Promise<{ schema: \"scout.tool-use-summary/v1\"; window: { sinceMs: number; untilMs: number; sinceIso: string; untilIso: string }; totals: { calls: number; distinctSessions: number; distinctTools: number; distinctHarnesses: number }; topTools: Array<{ toolName: string; count: number; distinctSessions: number; sharePct: number }>; byHarness: Array<{ harness: string; count: number; distinctSessions: number; sharePct: number }>; revealedPreference: { scoutMcpCalls: number; scoutCliCalls: number; scoutTotalCalls: number; rawHarnessCliCalls: number; scoutSharePct: number | null } }>;",
      inputSchema: toolUseSummaryCodeModeInputSchema,
      execute: async (opts: z.infer<typeof toolUseSummaryCodeModeInputSchema>) => {
        const result = await runSummary(
          {
            ...(opts ?? {}),
            ...(deps.indexPath ? { indexPath: deps.indexPath } : {}),
            limit: opts?.limit ?? 15,
          },
          { env: deps.env },
        );
        return foldToolUseSummaryResultPaths(result, home);
      },
    },
  ];
}
