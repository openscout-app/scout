import { z } from "zod";

/**
 * `execute` is Scout's one generic action verb: `execute({ op, args })`.
 *
 * Reads go through `query` (the read-only QuickJS code mode). Actions go
 * through this registry. A new action is one entry here: the MCP `execute` tool,
 * `scout execute`, and `POST /v1/execute` all reach it without a new tool or
 * command. `execute({})` returns the catalog, generated from the same entries
 * that run, so the catalog and the runtime cannot drift apart.
 */

export type ExecuteOperationAccess = "agent" | "operator";

export interface ExecuteOperationContext {
  /** The attributed caller. */
  readonly actorId: string;
  /** True when the caller is the local operator (not an agent). */
  readonly operator: boolean;
}

export interface ExecuteOperation<TInput = unknown, TPreview = unknown, TResult = unknown> {
  /** Dotted id, such as `profiles.add`. */
  readonly id: string;
  /** One line for the catalog. */
  readonly summary: string;
  /** `operator` operations refuse agent callers. */
  readonly access: ExecuteOperationAccess;
  readonly inputSchema: z.ZodType<TInput>;
  /** Describes the change without making it. Every operation has a dry run. */
  readonly preview: (input: TInput, context: ExecuteOperationContext) => TPreview | Promise<TPreview>;
  readonly execute: (input: TInput, context: ExecuteOperationContext) => TResult | Promise<TResult>;
}

export interface ExecuteCatalogEntry {
  op: string;
  summary: string;
  access: ExecuteOperationAccess;
  args: unknown;
}

export interface ExecuteCatalog {
  schema: "scout.execute-catalog/v1";
  operations: ExecuteCatalogEntry[];
}

export interface ExecuteRequest {
  op: string;
  args?: unknown;
  dryRun?: boolean;
  requestId?: string;
}

export type ExecuteResult =
  | { ok: true; op: string; dryRun: true; preview: unknown }
  | { ok: true; op: string; dryRun: false; result: unknown };

export type ExecuteErrorCode =
  | "invalid_request"
  | "unknown_operation"
  | "invalid_args"
  | "operator_required"
  | "conflict"
  | "not_found";

export class ExecuteOperationError extends Error {
  readonly code: ExecuteErrorCode;
  readonly field?: string;
  readonly status: number;

  constructor(code: ExecuteErrorCode, message: string, options: { field?: string } = {}) {
    super(message);
    this.name = "ExecuteOperationError";
    this.code = code;
    this.field = options.field;
    this.status = code === "operator_required" ? 403
      : code === "unknown_operation" || code === "not_found" ? 404
        : code === "conflict" ? 409
          : 400;
  }

  toJSON() {
    return {
      ok: false,
      error: this.code,
      message: this.message,
      ...(this.field ? { field: this.field } : {}),
    };
  }
}

const OPERATION_ID = /^[a-z][a-z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/u;

// A heterogeneous collection can inspect schemas, but must not call a
// handler until the matching schema has validated the input.
type RegisteredOperation = Omit<ExecuteOperation<never>, "inputSchema"> & { readonly inputSchema: z.ZodType };

export class ExecuteRegistry {
  private readonly operations = new Map<string, RegisteredOperation>();

  constructor(operations: readonly RegisteredOperation[] = []) {
    for (const operation of operations) this.register(operation);
  }

  register(operation: RegisteredOperation): void {
    if (!OPERATION_ID.test(operation.id)) {
      throw new Error(`execute operation id "${operation.id}" must be dotted lowercase, such as profiles.add`);
    }
    if (this.operations.has(operation.id)) {
      throw new Error(`execute operation "${operation.id}" is already registered`);
    }
    this.operations.set(operation.id, operation);
  }

  ids(): string[] {
    return [...this.operations.keys()].sort();
  }

  catalog(): ExecuteCatalog {
    return {
      schema: "scout.execute-catalog/v1",
      operations: [...this.operations.entries()]
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([op, { summary, access, inputSchema }]) => ({
          op, summary, access,
          args: z.toJSONSchema(inputSchema, { io: "input", unrepresentable: "any" }),
        })),
    };
  }

  /** Validates and runs one request. Throws `ExecuteOperationError` for caller mistakes. */
  async run(request: ExecuteRequest, context: ExecuteOperationContext): Promise<ExecuteResult> {
    const op = typeof request.op === "string" ? request.op.trim() : "";
    if (!op) throw new ExecuteOperationError("invalid_request", "execute needs an op; call execute({}) for the catalog", { field: "op" });
    const operation = this.operations.get(op);
    if (!operation) {
      const ids = this.ids();
      const group = op.split(".")[0];
      const near = ids.filter((id) => id.split(".")[0] === group);
      const hint = near.length ? ` Did you mean ${near.join(", ")}?` : ` Known operations: ${ids.join(", ") || "none"}.`;
      throw new ExecuteOperationError("unknown_operation", `unknown execute operation "${op}".${hint}`, { field: "op" });
    }
    if (operation.access === "operator" && !context.operator) {
      throw new ExecuteOperationError("operator_required", `${op} changes what the operator decides; only the operator may run it`);
    }
    const parsed = operation.inputSchema.safeParse(request.args ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.code === "unrecognized_keys" && issue.keys.length
        ? issue.keys[0]
        : issue?.path.length ? issue.path.join(".") : undefined;
      const detail = issue?.code === "unrecognized_keys" && issue.keys.length
        ? `unrecognized option "${issue.keys[0]}"`
        : issue?.message ?? parsed.error.message;
      throw new ExecuteOperationError("invalid_args", `${op}: ${field && issue?.code !== "unrecognized_keys" ? `${field}: ` : ""}${detail}`, field ? { field } : {});
    }
    const handler = operation as ExecuteOperation;
    if (request.dryRun) {
      return { ok: true, op, dryRun: true, preview: await handler.preview(parsed.data, context) };
    }
    return { ok: true, op, dryRun: false, result: await handler.execute(parsed.data, context) };
  }
}

/** Parses an HTTP or MCP body into an `ExecuteRequest`. Unknown fields are refused. */
export function parseExecuteRequest(body: unknown): ExecuteRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ExecuteOperationError("invalid_request", "execute expects { op, args?, dryRun?, requestId? }");
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["op", "args", "dryRun", "requestId"].includes(key)) {
      throw new ExecuteOperationError("invalid_request", `unrecognized execute field "${key}"`, { field: key });
    }
  }
  if (typeof record.op !== "string") {
    throw new ExecuteOperationError("invalid_request", "execute needs an op string; call execute({}) for the catalog", { field: "op" });
  }
  if (record.args !== undefined && (!record.args || typeof record.args !== "object" || Array.isArray(record.args))) {
    throw new ExecuteOperationError("invalid_request", "args must be an object", { field: "args" });
  }
  if (record.dryRun !== undefined && typeof record.dryRun !== "boolean") {
    throw new ExecuteOperationError("invalid_request", "dryRun must be a boolean", { field: "dryRun" });
  }
  if (record.requestId !== undefined) {
    if (typeof record.requestId !== "string" || !record.requestId.trim() || record.requestId.length > 256) {
      throw new ExecuteOperationError("invalid_request", "requestId must be a non-empty string of at most 256 characters", { field: "requestId" });
    }
  }
  return {
    op: record.op,
    ...(record.args !== undefined ? { args: record.args } : {}),
    ...(record.dryRun !== undefined ? { dryRun: record.dryRun } : {}),
    ...(record.requestId !== undefined ? { requestId: record.requestId.trim() } : {}),
  };
}
