import { createHash } from "node:crypto";
import * as z from "zod/v4";
import { adapterEquivalentUsd, estimateAdapterCost } from "@openscout/agent-sessions/protocol/cost";
import { BUDGET_BILLING_MODES, BUDGET_USAGE_SCOPES, BUDGET_USAGE_SOURCES, type BudgetUsageRecord } from "@openscout/protocol";

const id = z.string().trim().min(1).max(1024);
const count = z.int().nonnegative();
const usd = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const mode = z.enum(BUDGET_BILLING_MODES);
const selectors = {
  sessionId: id, flightId: id, invocationId: id, workId: id, agentId: id, endpointId: id,
  scope: z.enum(BUDGET_USAGE_SCOPES), provider: id,
};
const queryInt = z.string().regex(/^\d+$/).transform(Number).pipe(count);
const filters = z.strictObject({
  ...selectors, since: queryInt, until: queryInt, limit: queryInt.pipe(z.number().min(1).max(500)),
}).partial().refine(q => q.since == null || q.until == null || q.since <= q.until, "since must not exceed until");

const event = z.strictObject({
  ...selectors, harness: id, model: id, transport: id, projectRoot: id, conversationId: id, messageId: id,
  billingMode: mode, currency: z.literal("USD"), metadata: z.object({ billingMode: mode.optional() }).catchall(z.unknown()),
  inputTokens: count, outputTokens: count, reasoningOutputTokens: count, cacheReadInputTokens: count,
  cacheCreationInputTokens: count, totalTokens: count, estimatedUsd: usd.nullable(), billedUsd: usd.nullable(),
}).partial().extend({
  scope: selectors.scope, source: z.enum(BUDGET_USAGE_SOURCES), dedupKey: id, occurredAt: count,
}).refine(e => e.sessionId || e.flightId || e.invocationId || e.workId, "usage needs a session, flight, invocation or work id")
  .refine(e => e.inputTokens != null || e.outputTokens != null || e.totalTokens != null ||
    e.estimatedUsd != null || e.billedUsd != null, "usage needs tokens or USD")
  .refine(e => !e.billingMode || !e.metadata?.billingMode || e.billingMode === e.metadata.billingMode, "conflicting billing modes")
  .refine(e => (e.billingMode ?? e.metadata?.billingMode) !== "subscription" || !e.billedUsd, "subscriptions cannot report API spend")
  .refine(e => e.inputTokens == null || (e.cacheReadInputTokens ?? 0) + (e.cacheCreationInputTokens ?? 0) <= e.inputTokens,
    "inputTokens must include cache reads and writes")
  .refine(e => e.outputTokens == null || (e.reasoningOutputTokens ?? 0) <= e.outputTokens,
    "outputTokens must include reasoning")
  .refine(e => e.totalTokens == null || e.totalTokens >= (e.inputTokens ?? 0) + (e.outputTokens ?? 0),
    "totalTokens cannot be smaller than input plus output");

function enrich(input: z.infer<typeof event>): BudgetUsageRecord {
  const { billingMode, ...record } = input;
  const estimate = estimateAdapterCost({
    provider: input.provider, adapterType: input.harness, model: input.model,
    billingMode: billingMode ?? input.metadata?.billingMode, billedUsd: input.billedUsd,
    usage: { ...input, planType: typeof input.metadata?.planType === "string" ? input.metadata.planType : undefined },
  });
  const hash = createHash("sha256").update(JSON.stringify([input.scope, input.source, input.dedupKey])).digest("hex");
  return {
    ...record, id: `budget:api:${hash}`, currency: "USD",
    provider: estimate.provider === "unknown" ? input.provider : estimate.provider,
    totalTokens: estimate.usage.total ?? undefined,
    billingMode: estimate.billingMode,
    estimatedUsd: adapterEquivalentUsd(estimate, input.estimatedUsd),
    billedUsd: estimate.billingMode === "subscription" ? 0 : input.billedUsd,
    metadata: { ...input.metadata, billingMode: estimate.billingMode },
  };
}

export type BudgetQuery =
  | { kind: "workRun"; id: string }
  | { kind: "ingest"; records: BudgetUsageRecord[] }
  | { kind: "observations"; records: BudgetUsageRecord[] }
  | { kind: "usage" | "summary"; filters: z.infer<typeof filters> };

export function budgetRead(url: URL, encodedSessionId?: string): BudgetQuery {
  const options = filters.parse(Object.fromEntries(url.searchParams));
  if (encodedSessionId !== undefined) {
    const sessionId = id.parse(decodeURIComponent(encodedSessionId));
    if (options.sessionId && options.sessionId !== sessionId) throw new Error("conflicting session ids");
    options.sessionId = sessionId;
  }
  const kind = encodedSessionId !== undefined || url.pathname === "/v1/budget/summary" ? "summary" : "usage";
  if (kind === "summary" && options.limit !== undefined) throw new Error("limit applies only to usage");
  return { kind, filters: options };
}

export function budgetWrite(body: unknown): BudgetQuery {
  const records = z.array(event).min(1).max(500).parse(Array.isArray(body) ? body : [body]);
  return { kind: "ingest", records: records.map(enrich) };
}
