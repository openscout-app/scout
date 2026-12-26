import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DEFINED_OPERATIONS, type OperationDefinition } from "@openscout/runtime/operations";
import { buildOperationRequestUrl } from "../../lib/operation-request-url.ts";

export { buildOperationRequestUrl, DEFINED_OPERATIONS };

export type OperationBrokerFetch = (
  path: string,
  init?: RequestInit,
) => Promise<unknown>;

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
