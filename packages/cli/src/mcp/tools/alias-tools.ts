import { scoutAgentNameInputSchema } from "../schemas.ts";
import { createTextContent, resolveToolCurrentDirectory } from "../helpers.ts";
import type { McpServerContext } from "../context.ts";
import { parseScoutComposerRouteTarget, type RouteAliasBinding, type RouteAliasResolveResult } from "@openscout/protocol";
import * as z from "zod/v4";

export function registerAliasTools(ctx: McpServerContext): void {
  const aliasScopeSchema = {
    projectRoot: z.string().optional(),
    nodeId: z.string().optional(),
    currentDirectory: z.string().optional(),
    senderId: z.string().optional(),
  };

  ctx.registerTool(
    "alias_set",
    {
      title: "Set Scout Route Alias",
      description: "Create a scoped broker-owned pointer to one existing durable agent or exact session. This never creates or mutates an agent card.",
      inputSchema: z.object({
        alias: scoutAgentNameInputSchema,
        to: z.string().optional(),
        self: z.enum(["session", "agent"]).optional(),
        replace: z.boolean().optional(),
        expectedRevision: z.number().int().positive().optional(),
        expiresAt: z.number().int().positive().optional(),
        ...aliasScopeSchema,
      }),
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      const currentDirectory = resolveToolCurrentDirectory(input.currentDirectory, ctx.call().defaultCurrentDirectory);
      const target = input.to ? parseScoutComposerRouteTarget(input.to) : undefined;
      if (input.to && !target) throw new Error(`invalid route target: ${input.to}`);
      const result = await ctx.aliasBrokerRequest<{ binding: RouteAliasBinding }>("/v1/aliases", {
        method: "POST",
        body: JSON.stringify({
          alias: input.alias,
          target,
          self: input.self,
          replace: input.replace,
          expectedRevision: input.expectedRevision,
          expiresAt: input.expiresAt,
          scope: { projectRoot: input.projectRoot, nodeId: input.nodeId },
          caller: await ctx.aliasToolCaller(input.senderId, currentDirectory),
        }),
      });
      return { content: createTextContent(result), structuredContent: { ...result } };
    },
  );

  ctx.registerTool(
    "alias_list",
    {
      title: "List Scout Route Aliases",
      description: "List scoped route pointers without adding them to the configured-agent roster.",
      inputSchema: z.object({
        includeInactive: z.boolean().optional(),
        targetAgentId: z.string().optional(),
        targetSessionId: z.string().optional(),
        ...aliasScopeSchema,
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      const currentDirectory = resolveToolCurrentDirectory(input.currentDirectory, ctx.call().defaultCurrentDirectory);
      const params = new URLSearchParams({ currentDirectory });
      if (input.projectRoot) params.set("projectRoot", input.projectRoot);
      if (input.nodeId) params.set("nodeId", input.nodeId);
      if (input.includeInactive) params.set("includeInactive", "true");
      if (input.targetAgentId) params.set("targetAgentId", input.targetAgentId);
      if (input.targetSessionId) params.set("targetSessionId", input.targetSessionId);
      const result = await ctx.aliasBrokerRequest<{ bindings: RouteAliasBinding[] }>(`/v1/aliases?${params}`);
      return { content: createTextContent(result), structuredContent: result };
    },
  );

  ctx.registerTool(
    "alias_resolve",
    {
      title: "Resolve Scout Route Alias",
      description: "Resolve one alias without waking or delivering, returning the pinned target/revision proof and separate availability state.",
      inputSchema: z.object({ alias: z.string().min(1), bindingId: z.string().optional(), ...aliasScopeSchema }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      const currentDirectory = resolveToolCurrentDirectory(input.currentDirectory, ctx.call().defaultCurrentDirectory);
      const result = await ctx.aliasBrokerRequest<RouteAliasResolveResult>("/v1/aliases/resolve", {
        method: "POST",
        body: JSON.stringify({
          alias: input.alias,
          bindingId: input.bindingId,
          scope: { projectRoot: input.projectRoot, nodeId: input.nodeId },
          caller: await ctx.aliasToolCaller(input.senderId, currentDirectory),
        }),
      });
      return { content: createTextContent(result), structuredContent: { ...result } };
    },
  );

  const registerAliasMutationTool = (
    name: "alias_repoint" | "alias_unset",
    description: string,
  ): void => {
    ctx.registerTool(
      name,
      {
        title: name === "alias_repoint" ? "Repoint Scout Route Alias" : "Unset Scout Route Alias",
        description,
        inputSchema: z.object({
          alias: z.string().min(1),
          bindingId: z.string().optional(),
          to: z.string().optional(),
          expectedRevision: z.number().int().positive().optional(),
          ...aliasScopeSchema,
        }),
        annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: name === "alias_unset", openWorldHint: false },
      },
      async (input) => {
        const currentDirectory = resolveToolCurrentDirectory(input.currentDirectory, ctx.call().defaultCurrentDirectory);
        let bindingId = input.bindingId;
        if (!bindingId) {
          const resolved = await ctx.aliasBrokerRequest<RouteAliasResolveResult>("/v1/aliases/resolve", {
            method: "POST",
            body: JSON.stringify({
              alias: input.alias,
              scope: { projectRoot: input.projectRoot, nodeId: input.nodeId },
              caller: await ctx.aliasToolCaller(input.senderId, currentDirectory),
            }),
          });
          bindingId = resolved.binding?.id;
        }
        if (!bindingId) throw new Error(`unknown alias ${input.alias}`);
        const target = input.to ? parseScoutComposerRouteTarget(input.to) : undefined;
        if (name === "alias_repoint" && !target) throw new Error("alias_repoint requires to");
        const result = await ctx.aliasBrokerRequest<{ binding: RouteAliasBinding }>(`/v1/aliases/${encodeURIComponent(bindingId)}`, {
          method: name === "alias_repoint" ? "PATCH" : "DELETE",
          body: JSON.stringify({
            target,
            expectedRevision: input.expectedRevision,
            scope: { projectRoot: input.projectRoot, nodeId: input.nodeId },
            caller: await ctx.aliasToolCaller(input.senderId, currentDirectory),
          }),
        });
        return { content: createTextContent(result), structuredContent: result };
      },
    );
  };

  registerAliasMutationTool("alias_repoint", "Atomically move an existing alias binding to another canonical agent/session target and increment its revision.");
  registerAliasMutationTool("alias_unset", "Soft-revoke an alias for future dispatch while retaining authorized revision history.");
}
