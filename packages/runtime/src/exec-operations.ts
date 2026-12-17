import { z } from "zod";

/**
 * `exec` is Scout's one generic action verb: `exec({ op, args })`.
 *
 * Reads go through `query` (the read-only QuickJS code mode). Actions go
 * through this registry. A new action is one entry here: the MCP `exec` tool,
 * `scout exec`, and `POST /v1/exec` all reach it without a new tool or
 * command. `exec({})` returns the catalog, generated from the same entries
 * that run, so the catalog and the runtime cannot drift apart.
 */

export type ExecOperationAccess = "agent" | "operator";

export interface ExecOperationContext {
  /** The attributed caller. */
  readonly actorId: string;
  /** True when the caller is the local operator (not an agent). */
  readonly operator: boolean;
}

export interface ExecOperation<TInput = unknown, TPreview = unknown, TResult = unknown> {
  /** Dotted id, such as `profiles.add`. */
  readonly id: string;
  /** One line for the catalog. */
  readonly summary: string;
  /** `operator` operations refuse agent callers. */
  readonly access: ExecOperationAccess;
  readonly inputSchema: z.ZodType<TInput>;
  /** Describes the change without making it. Every operation has a dry run. */
  readonly preview: (input: TInput, context: ExecOperationContext) => TPreview | Promise<TPreview>;
  readonly execute: (input: TInput, context: ExecOperationContext) => TResult | Promise<TResult>;
}

export interface ExecCatalogEntry {
  op: string;
  summary: string;
  access: ExecOperationAccess;
  args: unknown;
}

export interface ExecCatalog {
  schema: "scout.exec-catalog/v1";
  operations: ExecCatalogEntry[];
}

export interface ExecRequest {
  op: string;
  args?: unknown;
  dryRun?: boolean;
  requestId?: string;
}

export type ExecResult =
  | { ok: true; op: string; dryRun: true; preview: unknown }
  | { ok: true; op: string; dryRun: false; result: unknown };

export type ExecErrorCode =
  | "invalid_request"
  | "unknown_operation"
  | "invalid_args"
  | "operator_required"
  | "conflict"
  | "not_found";

export class ExecOperationError extends Error {
  readonly code: ExecErrorCode;
  readonly field?: string;
  readonly status: number;

  constructor(code: ExecErrorCode, message: string, options: { field?: string } = {}) {
    super(message);
    this.name = "ExecOperationError";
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

export class ExecRegistry {
  private readonly operations = new Map<string, ExecOperation<any, any, any>>();

  constructor(operations: readonly ExecOperation<any, any, any>[] = []) {
    for (const operation of operations) this.register(operation);
  }

  register(operation: ExecOperation<any, any, any>): void {
    if (!OPERATION_ID.test(operation.id)) {
      throw new Error(`exec operation id "${operation.id}" must be dotted lowercase, such as profiles.add`);
    }
    if (this.operations.has(operation.id)) {
      throw new Error(`exec operation "${operation.id}" is already registered`);
    }
    this.operations.set(operation.id, operation);
  }

  ids(): string[] {
    return [...this.operations.keys()].sort();
  }

  catalog(): ExecCatalog {
    return {
      schema: "scout.exec-catalog/v1",
      operations: this.ids().map((id) => {
        const operation = this.operations.get(id)!;
        return {
          op: id,
          summary: operation.summary,
          access: operation.access,
          args: z.toJSONSchema(operation.inputSchema, { io: "input", unrepresentable: "any" }),
        };
      }),
    };
  }

  /** Validates and runs one request. Throws `ExecOperationError` for caller mistakes. */
  async run(request: ExecRequest, context: ExecOperationContext): Promise<ExecResult> {
    const op = typeof request.op === "string" ? request.op.trim() : "";
    if (!op) throw new ExecOperationError("invalid_request", "exec needs an op; call exec({}) for the catalog", { field: "op" });
    const operation = this.operations.get(op);
    if (!operation) {
      const near = this.ids().filter((id) => id.split(".")[0] === op.split(".")[0]);
      const hint = near.length ? ` Did you mean ${near.join(", ")}?` : ` Known operations: ${this.ids().join(", ") || "none"}.`;
      throw new ExecOperationError("unknown_operation", `unknown exec operation "${op}".${hint}`, { field: "op" });
    }
    if (operation.access === "operator" && !context.operator) {
      throw new ExecOperationError("operator_required", `${op} changes what the operator decides; only the operator may run it`);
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
      throw new ExecOperationError("invalid_args", `${op}: ${field && issue?.code !== "unrecognized_keys" ? `${field}: ` : ""}${detail}`, field ? { field } : {});
    }
    if (request.dryRun) {
      return { ok: true, op, dryRun: true, preview: await operation.preview(parsed.data, context) };
    }
    return { ok: true, op, dryRun: false, result: await operation.execute(parsed.data, context) };
  }
}

/** Parses an HTTP or MCP body into an `ExecRequest`. Unknown fields are refused. */
export function parseExecRequest(body: unknown): ExecRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ExecOperationError("invalid_request", "exec expects { op, args?, dryRun?, requestId? }");
  }
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["op", "args", "dryRun", "requestId"].includes(key)) {
      throw new ExecOperationError("invalid_request", `unrecognized exec field "${key}"`, { field: key });
    }
  }
  if (typeof record.op !== "string") {
    throw new ExecOperationError("invalid_request", "exec needs an op string; call exec({}) for the catalog", { field: "op" });
  }
  if (record.args !== undefined && (!record.args || typeof record.args !== "object" || Array.isArray(record.args))) {
    throw new ExecOperationError("invalid_request", "args must be an object", { field: "args" });
  }
  if (record.dryRun !== undefined && typeof record.dryRun !== "boolean") {
    throw new ExecOperationError("invalid_request", "dryRun must be a boolean", { field: "dryRun" });
  }
  if (record.requestId !== undefined) {
    if (typeof record.requestId !== "string" || !record.requestId.trim() || record.requestId.length > 256) {
      throw new ExecOperationError("invalid_request", "requestId must be a non-empty string of at most 256 characters", { field: "requestId" });
    }
  }
  return {
    op: record.op,
    ...(record.args !== undefined ? { args: record.args } : {}),
    ...(record.dryRun !== undefined ? { dryRun: record.dryRun as boolean } : {}),
    ...(record.requestId !== undefined ? { requestId: (record.requestId as string).trim() } : {}),
  };
}
