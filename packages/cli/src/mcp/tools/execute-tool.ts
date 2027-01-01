import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import type { ExecuteCatalog, ExecuteResult } from "@openscout/runtime";

type ExecuteErrorBody = { ok: false; error: string; message?: string; field?: string };

export interface ExecuteToolDeps {
  resolveBrokerUrl: () => string;
  /** The caller's sender id, resolved per call. */
  resolveRequesterId: (currentDirectory: string | undefined, op: string) => Promise<string>;
  request?: <T>(
    brokerUrl: string,
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; signal?: AbortSignal; acceptErrorJson?: (value: unknown) => value is T },
  ) => Promise<T>;
}

function isExecuteErrorBody(value: unknown): value is ExecuteErrorBody {
  return Boolean(value && typeof value === "object" && (value as { ok?: unknown }).ok === false
    && typeof (value as { error?: unknown }).error === "string");
}

export const EXECUTE_TOOL_DESCRIPTION = [
  "Run one Scout action by name: execute({ op, args }). Call execute({}) first for the catalog of operations and their argument schemas.",
  "execute is for changes, not reads. Pass dryRun: true to see a change without making it,",
  "and a requestId to make a retry safe (the same id and args return the first outcome).",
].join(" ");

function text(value: string) {
  return [{ type: "text" as const, text: value }];
}

function catalogText(catalog: ExecuteCatalog): string {
  return [
    "execute operations (call execute({ op, args })):",
    ...catalog.operations.map((entry) => `- ${entry.op}${entry.access === "operator" ? " [operator]" : ""}: ${entry.summary}\n  args: ${JSON.stringify(entry.args)}`),
  ].join("\n");
}

export function registerExecuteTool(server: McpServer, deps: ExecuteToolDeps): void {
  const request = deps.request ?? (<T>(brokerUrl: string, path: string, init: { method: "GET" | "POST"; body?: unknown; signal?: AbortSignal; acceptErrorJson?: (value: unknown) => value is T }) =>
    requestScoutBrokerJson<T>(brokerUrl, path, init));

  server.registerTool(
    "execute",
    {
      title: "Execute · run one Scout action by name",
      description: EXECUTE_TOOL_DESCRIPTION,
      inputSchema: z.object({
        op: z.string().trim().min(1).max(128).optional().describe("Operation id, such as profiles.add. Omit for the catalog."),
        args: z.record(z.string(), z.unknown()).optional().describe("The operation's arguments, as listed in the catalog."),
        dryRun: z.boolean().optional().describe("Show the change without making it."),
        requestId: z.string().trim().min(1).max(256).optional().describe("Idempotency key for a safe retry."),
        currentDirectory: z.string().optional(),
      }).strict(),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const brokerUrl = deps.resolveBrokerUrl();
      if (!input.op) {
        if (input.args || input.dryRun || input.requestId) {
          const message = "args, dryRun and requestId need an op; call execute({}) for the catalog";
          return { isError: true, content: text(`execute error: ${message}`), structuredContent: { ok: false, error: "invalid_request", message, field: "op" } };
        }
        const catalog = await request<ExecuteCatalog>(brokerUrl, "/v1/execute", { method: "GET", signal: AbortSignal.timeout(10_000) });
        return { content: text(catalogText(catalog)), structuredContent: { ok: true, ...catalog } };
      }
      const requesterId = await deps.resolveRequesterId(input.currentDirectory, input.op);
      const result = await request<ExecuteResult | ExecuteErrorBody>(brokerUrl, "/v1/execute", {
        method: "POST",
        body: {
          op: input.op,
          ...(input.args ? { args: input.args } : {}),
          ...(input.dryRun ? { dryRun: true } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {}),
          requesterId,
        },
        signal: AbortSignal.timeout(30_000),
        acceptErrorJson: isExecuteErrorBody,
      });
      if (isExecuteErrorBody(result)) {
        return {
          isError: true,
          content: text(`execute ${input.op} error: ${result.message ?? result.error}${result.field ? ` (${result.field})` : ""}`),
          structuredContent: result,
        };
      }
      const body = result.dryRun ? result.preview : result.result;
      return {
        content: text(`${result.op}${result.dryRun ? " (dry run, nothing changed)" : " done"}\n${JSON.stringify(body, null, 2)}`),
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );
}
