import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { SenderUnverifiedError } from "../broker-attribution.js";
import {
  OperationError,
  unwrapZodSchema,
  type OperationDefinition,
} from "./define-operation.js";

export type OperationHandlerContext = {
  readonly method: string;
  readonly pathname: string;
  readonly forwardedNodeId?: string;
};

export type OperationHandler = (
  input: any,
  context: OperationHandlerContext,
) => Promise<unknown>;

export interface OperationHttpDispatchOptions {
  readonly method: string;
  readonly url: URL;
  readonly request: RuntimeHttpRequestLike;
  readonly response: RuntimeHttpResponseLike;
  readonly operations: readonly OperationDefinition<any, any>[];
  readonly handlers: Readonly<Record<string, OperationHandler | undefined>>;
  readonly forwardedNodeId?: string;
  readonly denyRemoteMutation: () => boolean;
  readonly readBody: <T>(request: RuntimeHttpRequestLike, options?: { maxBytes?: number }) => Promise<T>;
  readonly sendJson: (response: RuntimeHttpResponseLike, status: number, payload: unknown) => void;
}

function coerceQueryValue(rawValues: string[], schema: any): unknown {
  const { inner } = unwrapZodSchema(schema);
  const type = inner?.def?.type ?? inner?._def?.type;
  if (type === "array") {
    const items = rawValues.flatMap((entry) => {
      const trimmed = entry.trim();
      if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) return parsed;
        } catch {
          // Fall back to comma-splitting below.
        }
      }
      return entry.split(",").map((part) => part.trim()).filter(Boolean);
    });
    return items;
  }
  const raw = rawValues[rawValues.length - 1] ?? "";
  if (type === "boolean") {
    if (raw === "true" || raw === "1" || raw === "") return true;
    if (raw === "false" || raw === "0") return false;
    return raw;
  }
  if (type === "number") {
    if (/^-?\d+(?:\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
    return raw;
  }
  if (type === "object") {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function parseOperationQueryParams(
  searchParams: URLSearchParams,
  operation: OperationDefinition<any, any>,
): Record<string, unknown> {
  const shape = operation.input.shape as Record<string, any>;
  const raw: Record<string, unknown> = {};
  for (const [key, fieldSchema] of Object.entries(shape)) {
    const values = searchParams.getAll(key);
    if (values.length === 0) continue;
    raw[key] = coerceQueryValue(values, fieldSchema);
  }
  return raw;
}

/**
 * Dispatch a broker HTTP request against a table of defined operations.
 *
 * Returns `true` when the request matched an operation path (even if the
 * handler returned an error response) and `false` so the router can fall
 * through to other routes.
 */
export async function dispatchOperationHttp(
  options: OperationHttpDispatchOptions,
): Promise<boolean> {
  const matchedPath = options.operations.filter((op) => op.path === options.url.pathname);
  if (matchedPath.length === 0) return false;

  const operation = matchedPath.find((op) => op.method === options.method);
  if (!operation) {
    options.sendJson(options.response, 405, {
      error: "method_not_allowed",
      allowed: matchedPath.map((op) => op.method),
    });
    return true;
  }

  const handler = options.handlers[operation.name];
  if (!handler) {
    options.sendJson(options.response, 503, {
      error: "operation_unavailable",
      operation: operation.name,
    });
    return true;
  }

  if (operation.localOnly) {
    if (operation.method !== "GET" && options.denyRemoteMutation()) return true;
    if (options.forwardedNodeId) {
      options.sendJson(options.response, 403, {
        error: "operation_local_only",
        operation: operation.name,
      });
      return true;
    }
  }

  try {
    const rawInput = operation.method === "GET"
      ? parseOperationQueryParams(options.url.searchParams, operation)
      : await options.readBody<Record<string, unknown>>(options.request, { maxBytes: 256 * 1024 });

    const parsed = operation.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      options.sendJson(options.response, 400, {
        error: "invalid_input",
        operation: operation.name,
        issues: parsed.error.issues.map((issue: { path: readonly PropertyKey[]; message: string }) => ({
          path: issue.path.map(String).join("."),
          message: issue.message,
        })),
      });
      return true;
    }

    const result = await handler(parsed.data, {
      method: options.method,
      pathname: options.url.pathname,
      forwardedNodeId: options.forwardedNodeId,
    });
    options.sendJson(options.response, 200, result);
  } catch (error) {
    if (error instanceof SenderUnverifiedError) {
      options.sendJson(options.response, error.status, { error: error.code, detail: error.detail });
      return true;
    }
    if (error instanceof OperationError) {
      options.sendJson(options.response, error.status, {
        error: error.code,
        message: error.message,
        ...(error.fix ? { fix: error.fix } : {}),
      });
      return true;
    }
    options.sendJson(options.response, 500, {
      error: "operation_failed",
      operation: operation.name,
      message: error instanceof Error ? error.message.slice(0, 300) : "failed",
    });
  }
  return true;
}
