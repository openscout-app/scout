import { z, ZodError } from "zod";
import {
  DEFAULT_SANDBOX_RETURN_BYTES,
  runSandboxedFunction,
  type SandboxFailureReason,
  type SandboxFunction,
} from "@openscout/runtime";
import { A2A_GRANT_ACTIONS, ORCHESTRATION_ROLE_IDS } from "@openscout/protocol";

export const SCOUT_QUERY_DESCRIBE_SECTIONS = ["all", "core", "providers", "address"] as const;
export type ScoutQueryDescribeSection = (typeof SCOUT_QUERY_DESCRIBE_SECTIONS)[number];
export type ScoutQueryOperationSection = Exclude<ScoutQueryDescribeSection, "all">;

export interface ScoutQueryOperation<TInput = unknown, TOutput = unknown> {
  readonly id: string;
  readonly section: ScoutQueryOperationSection;
  readonly namespace?: string;
  readonly methodName: string;
  readonly methodDts: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly execute: (input: TInput) => Promise<TOutput>;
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

const SECTION_TYPE_DEFS: Record<ScoutQueryOperationSection, string> = {
  core: "",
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
  operations: readonly ScoutQueryOperation<any, any>[],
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
  operations: readonly ScoutQueryOperation<any, any>[],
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
    const ifaceName = `ScoutQuery${ns[0]!.toUpperCase()}${ns.slice(1)}Api`;
    ifaceBlocks.push(`interface ${ifaceName} {\n${methods.join("\n\n")}\n}`);
    rootParts.push(`{ ${ns}: ${ifaceName} }`);
  }

  const rootDecl = rootParts.length > 0
    ? `declare const scout: ${rootParts.join(" & ")};`
    : "declare const scout: Record<string, never>;";

  return [header, ...typeBlocks, ...ifaceBlocks, rootDecl].join("\n\n");
}

const HAS_EXPORT_DEFAULT = /(?:^|[\r\n;])\s*export\s+default\b/u;

const GUEST_SCOUT_UNWRAP_HELPER = [
  `const __ERR_PREFIX = ${JSON.stringify(QUERY_ERROR_PREFIX)};`,
  "function __unwrapScoutError(err) {",
  "  const raw = err && typeof err.message === 'string' ? err.message : String(err);",
  "  const idx = raw.indexOf(__ERR_PREFIX);",
  "  if (idx < 0) return err;",
  "  try {",
  "    const payload = JSON.parse(raw.slice(idx + __ERR_PREFIX.length));",
  "    const clean = new Error(typeof payload.message === 'string' ? payload.message : raw);",
  "    if (typeof payload.operation === 'string') clean.operation = payload.operation;",
  "    if (typeof payload.field === 'string') clean.field = payload.field;",
  "    if (typeof payload.retryable === 'boolean') clean.retryable = payload.retryable;",
  "    clean.__scoutQueryPayload = payload;",
  "    return clean;",
  "  } catch { return err; }",
  "}",
  "function __wrapScoutApi(target) {",
  "  if (!target || typeof target !== 'object') return target;",
  "  const wrapped = {};",
  "  for (const key of Object.keys(target)) {",
  "    const value = target[key];",
  "    if (typeof value === 'function') {",
  "      wrapped[key] = async (...args) => {",
  "        try { return await value(...args); } catch (err) { throw __unwrapScoutError(err); }",
  "      };",
  "    } else if (value && typeof value === 'object') {",
  "      wrapped[key] = __wrapScoutApi(value);",
  "    } else {",
  "      wrapped[key] = value;",
  "    }",
  "  }",
  "  return wrapped;",
  "}",
  "function __rethrowIfStructured(err) {",
  "  if (err && err.__scoutQueryPayload) {",
  "    throw new Error(__ERR_PREFIX + JSON.stringify(err.__scoutQueryPayload));",
  "  }",
  "  throw err;",
  "}",
].join("\n");

export function wrapQuerySnippet(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) {
    throw new Error("code must be a non-empty JavaScript snippet or ES module");
  }
  if (HAS_EXPORT_DEFAULT.test(trimmed)) {
    const rewritten = trimmed.replace(/(^|[\r\n;])\s*export\s+default\b/u, "$1const __userDefault = ");
    return [
      rewritten,
      "export default async function ({ scout: __rawScout, data }) {",
      GUEST_SCOUT_UNWRAP_HELPER,
      "  const scout = __wrapScoutApi(__rawScout);",
      "  try {",
      "    return await __userDefault({ scout, data });",
      "  } catch (__err) {",
      "    __rethrowIfStructured(__err);",
      "  }",
      "}",
    ].join("\n");
  }
  return [
    "export default async function ({ scout: __rawScout, data }) {",
    GUEST_SCOUT_UNWRAP_HELPER,
    "  const scout = __wrapScoutApi(__rawScout);",
    "  try {",
    "    return await (async () => {",
    trimmed,
    "    })();",
    "  } catch (__err) {",
    "    __rethrowIfStructured(__err);",
    "  }",
    "}",
  ].join("\n");
}

export async function runScoutQuery(input: {
  code: string;
  operations: readonly ScoutQueryOperation<any, any>[];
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
    const decoded = decodeOperationError(run.error ?? "scout_query failed", run.failureReason);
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
