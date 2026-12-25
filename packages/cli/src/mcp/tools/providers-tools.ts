import { createPlainTextContent } from "../helpers.ts";
import type { McpServerContext } from "../context.ts";
import { ORCHESTRATION_ROLE_IDS } from "@openscout/protocol";
import * as z from "zod/v4";
import type { ProvidersActionInput } from "../../lib/core/providers/providers-service.ts";
import { deferred, lazyCall } from "../lazy.ts";

const quotas = deferred(() => import("../../lib/core/mesh/provider-quotas.ts"));
const service = deferred(() => import("../../lib/core/providers/providers-service.ts"));
const readProviderUsage = lazyCall(() => import("../../lib/core/providers/read-usage.ts"), "readProviderUsage");
const readProviderUsageAllHosts = lazyCall(quotas, "readProviderUsageAllHosts");
const readProviderUsageOnMachine = lazyCall(quotas, "readProviderUsageOnMachine");
const renderFleetProviderUsageText = lazyCall(quotas, "renderFleetProviderUsageText");
const executeProvidersAction = lazyCall(service, "executeProvidersAction");
const renderProvidersActionText = lazyCall(service, "renderProvidersActionText");

export function registerProvidersTools(ctx: McpServerContext): void {
  const providersWatchInputSchema = z.object({
    remainingBelow: z
      .number()
      .min(1)
      .max(100)
      .optional()
      .describe("Fire a one-shot guardrail when any fresh quota window on self drops to or below this percent."),
    remainingAtLeast: z.number().min(1).max(100).optional()
      .describe("Instead of remainingBelow, signal when all watched quota windows have this much fresh capacity on a provider read."),
    note: z
      .string()
      .trim()
      .min(1)
      .max(400)
      .describe("Agent-authored strategy reminder delivered when the threshold crosses."),
    ttlMinutes: z
      .number()
      .int()
      .min(5)
      .max(10_080)
      .optional()
      .describe("Watch lifetime in minutes (default 360)."),
  }).refine(w => (w.remainingBelow === undefined) !== (w.remainingAtLeast === undefined),
    "Choose one of remainingBelow or remainingAtLeast.");

  const providersInputSchema = z.object({
    on: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .optional()
      .describe("Read provider quotas and harness readiness from another mesh host (machine label or node id)."),
    allHosts: z
      .boolean()
      .optional()
      .describe("Fan out across every visible mesh host in parallel and return fleet-wide provider quotas and harness readiness."),
    role: z
      .enum(ORCHESTRATION_ROLE_IDS)
      .optional()
      .describe("Dispatch role to evaluate for stay | delegate | insufficient_evidence advice."),
    bias: z
      .enum(["capability", "balanced", "quota"])
      .optional()
      .describe("Routing bias when role is set (default balanced)."),
    watch: providersWatchInputSchema
      .optional()
      .describe("Register a durable one-shot self-scoped quota guardrail watch."),
    unwatch: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Cancel an active quota watch by id."),
    refresh: z
      .boolean()
      .optional()
      .describe("Request a fresh provider quota read before evaluating (default false)."),
  }).strict();

  async function runProvidersMcpAction(input: ProvidersActionInput) {
    const readUsage = ctx.deps.readProviderUsage ?? ((readOpts: { refresh?: boolean }) =>
      readProviderUsage(
        {
          cwd: ctx.call().defaultCurrentDirectory,
          env: ctx.call().env,
        } as Parameters<typeof readProviderUsage>[0],
        { refresh: readOpts.refresh ?? false },
      )
    );
    const onWatchFired = ctx.call().env.OPENSCOUT_MCP_ENABLE_NOTIFICATIONS === "1"
      ? async (payload: import("@openscout/protocol").ProviderQuotaWatchCallbackPayload) => {
        try {
          await ctx.server.server.notification({
            method: "notifications/scout/quota_watch",
            params: payload as unknown as Record<string, unknown>,
          });
        } catch {
          // Best-effort notification: triggered watches are also returned directly in tool output.
        }
      }
      : undefined;

    return executeProvidersAction(input, {
      env: ctx.call().env,
      readUsage,
      watchStorePath: ctx.deps.providerQuotaWatchStorePath,
      identity: ctx.deps.providerExecutionIdentity,
      now: ctx.deps.providerNow?.(),
      onWatchFired,
    });
  }

  ctx.registerTool(
    "providers",
    {
      title: "Scout Provider Quotas & Guardrails",
      description:
        "Inspect provider quota posture and peer headroom (locally, on a named mesh host via `on`, or across all mesh hosts via `allHosts: true`), ask for role-based routing advice (`stay | delegate | insufficient_evidence`), or register/cancel a one-shot self-scoped quota guardrail watch.",
      inputSchema: providersInputSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const { on: onHost, allHosts, ...localArgs } = args;
      if (onHost && allHosts) {
        throw new Error("providers accepts either `on` or `allHosts`, not both.");
      }
      if ((onHost || allHosts) && (localArgs.watch || localArgs.unwatch)) {
        throw new Error("providers quota watches are local-only; omit `on` and `allHosts` when registering or cancelling watches.");
      }
      const readLocalUsage = ctx.deps.readProviderUsage ?? ((readOpts: { refresh?: boolean }) =>
        readProviderUsage(
          {
            cwd: ctx.call().defaultCurrentDirectory,
            env: ctx.call().env,
          } as Parameters<typeof readProviderUsage>[0],
          { refresh: readOpts.refresh ?? false },
        )
      );
      if (allHosts) {
        const fleet = ctx.deps.readProviderUsageAllHosts
          ? await ctx.deps.readProviderUsageAllHosts({ refresh: Boolean(localArgs.refresh) })
          : await readProviderUsageAllHosts({
              brokerUrl: ctx.deps.resolveBrokerUrl(),
              now: ctx.deps.providerNow?.(),
              readLocalUsage: () => readLocalUsage({ refresh: Boolean(localArgs.refresh) }),
            });
        return {
          content: createPlainTextContent(await renderFleetProviderUsageText(fleet)),
          structuredContent: fleet as unknown as Record<string, unknown>,
        };
      }
      if (onHost) {
        const remote = ctx.deps.readProviderUsageOnMachine
          ? await ctx.deps.readProviderUsageOnMachine(onHost, { refresh: Boolean(localArgs.refresh) })
          : await readProviderUsageOnMachine(onHost, {
              brokerUrl: ctx.deps.resolveBrokerUrl(),
              now: ctx.deps.providerNow?.(),
              readLocalUsage: () => readLocalUsage({ refresh: Boolean(localArgs.refresh) }),
            });
        const actionResult = await executeProvidersAction(localArgs, {
          remoteObservation: true,
          env: ctx.call().env,
          readUsage: async () => remote.usage,
          watchStorePath: ctx.deps.providerQuotaWatchStorePath,
          identity: ctx.deps.providerExecutionIdentity,
          now: ctx.deps.providerNow?.(),
        });
        const structured = {
          ...actionResult,
          host: remote.host,
          nodeId: remote.nodeId,
          local: remote.local,
          harnesses: remote.harnesses,
        };
        const harnessNote = remote.harnesses.length > 0
          ? `\nHarnesses: ${remote.harnesses.map((h) => `${h.harness} (${h.online}/${h.total} online${h.working ? `, ${h.working} working` : ""})`).join(", ")}`
          : "";
        return {
          content: createPlainTextContent(`Host: ${remote.host} (${remote.nodeId})${harnessNote}\n\n${await renderProvidersActionText(actionResult)}`),
          structuredContent: structured as unknown as Record<string, unknown>,
        };
      }
      const result = await runProvidersMcpAction(localArgs);
      return {
        content: createPlainTextContent(await renderProvidersActionText(result)),
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );
}
