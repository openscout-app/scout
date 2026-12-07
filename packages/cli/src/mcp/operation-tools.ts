import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { OperationDefinition } from "@openscout/runtime/operations";

export type OperationBrokerFetch = (
  path: string,
  init?: RequestInit,
) => Promise<unknown>;

/**
 * Serialize a GET operation's validated input object into query parameters.
 * Arrays serialize as repeated query keys (or JSON for object arrays); objects
 * serialize as compact JSON strings.
 */
export function buildOperationRequestUrl(
  operation: OperationDefinition<any, any>,
  input: Record<string, unknown>,
): string {
  if (operation.method !== "GET") return operation.path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      const hasObjects = value.some((item) => item !== null && typeof item === "object");
      if (hasObjects) {
        params.append(key, JSON.stringify(value));
      } else {
        for (const item of value) {
          if (item !== undefined) params.append(key, String(item));
        }
      }
      continue;
    }
    if (value !== null && typeof value === "object") {
      params.set(key, JSON.stringify(value));
      continue;
    }
    params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `${operation.path}?${query}` : operation.path;
}

/**
 * Project defined operations straight into MCP tools using each operation's
 * shared Zod schema, title, description, annotations, and broker HTTP path.
 */
export function registerOperationTools(
  server: McpServer,
  operations: readonly OperationDefinition<any, any>[],
  brokerRequest: OperationBrokerFetch,
  options: {
    enrichInput?: (
      operation: OperationDefinition<any, any>,
      input: Record<string, unknown>,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>;
    toolMetaFor?: (
      operation: OperationDefinition<any, any>,
    ) => Record<string, unknown> | undefined;
  } = {},
): void {
  for (const operation of operations) {
    const meta = options.toolMetaFor?.(operation);
    server.registerTool(
      operation.mcpName,
      {
        title: operation.title,
        description: operation.description,
        inputSchema: operation.input as any,
        annotations: {
          readOnlyHint: operation.annotations.readOnly,
          idempotentHint: operation.annotations.idempotent,
          destructiveHint: operation.annotations.destructive,
          openWorldHint: operation.annotations.openWorld,
        },
        ...(meta ? { _meta: meta } : {}),
      },
      async (rawInput: Record<string, unknown>) => {
        const input = options.enrichInput
          ? await options.enrichInput(operation, rawInput ?? {})
          : (rawInput ?? {});
        const requestPath = buildOperationRequestUrl(operation, input);
        const result = operation.method === "GET"
          ? await brokerRequest(requestPath, { method: "GET" })
          : await brokerRequest(requestPath, {
              method: operation.method,
              body: JSON.stringify(input),
            });
        const structuredContent = result && typeof result === "object" && !Array.isArray(result)
          ? { ...(result as Record<string, unknown>), _operation: operation.mcpName }
          : undefined;
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          ...(structuredContent ? { structuredContent } : {}),
        };
      },
    );
  }
}
