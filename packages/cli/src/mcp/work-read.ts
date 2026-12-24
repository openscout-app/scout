import * as z from "zod/v4";
import {
  COORDINATION_AUTHORITY, COORDINATION_REACH, COORDINATION_SOURCES, WORK_LENSES, scoutBrokerPaths, workDigest,
  type CoordinationWorkPage, type WorkPayload, type WorkQuery,
} from "@openscout/protocol";
import type { BrokerJsonRequest } from "../lib/core/broker/request.ts";

export const workQuery = z.strictObject({
  schema: z.literal("scout.work/v1"),
  surface: z.enum(["inline", "pane", "digest"]),
  lens: z.enum(WORK_LENSES),
  before: z.string().trim().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  rootRef: z.string().trim().min(1).max(4096).optional(),
  reach: z.enum(COORDINATION_REACH).optional(),
  authority: z.enum(COORDINATION_AUTHORITY).optional(),
  executionMode: z.enum(["work", "workload"]).optional(),
  source: z.enum(COORDINATION_SOURCES).optional(),
});
const legacy = z.strictObject({
  workId: z.string().trim().min(1).max(200).optional(),
  flightId: z.string().trim().min(1).max(200).optional(),
  selectedFlightId: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(60).optional(),
});
// MCP advertises one object schema. Validate the selected branch strictly at call time.
export const snapshotQuery = legacy.extend(workQuery.partial().shape).refine(
  input => (input.schema ? workQuery : legacy).safeParse(input).success,
  "Use either scout.work/v1 with surface and lens, or legacy flight/work selectors.",
);

export async function readWorkPage(request: BrokerJsonRequest, input: WorkQuery) {
  const { schema, surface, ...filters } = input;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value !== undefined) params.set(key, String(value));
  const read = () => request<CoordinationWorkPage>(scoutBrokerPaths.v1.coordinationWork + "?" + params.toString());
  try {
    return await read();
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    if (!filters.before || !cause || typeof cause !== "object" || !("status" in cause) || cause.status !== 410) throw error;
    params.delete("before");
    return read();
  }
}

export async function workResult(input: WorkQuery, read?: (input: WorkQuery) => Promise<CoordinationWorkPage>) {
  const fail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
  if (!read) return fail("Work is available on the local Scout runtime only.");
  try {
    const page = await read(input);
    if (page.schema !== "scout.coordination/v1") return fail("Unsupported Scout Work version.");
    // Neither the stream cursor nor broker/source internals belong in the iframe.
    const { asOf, counts, partial, items, next } = page;
    const payload = { schema: input.schema, surface: input.surface, lens: input.lens, asOf, counts, partial, items, next } as WorkPayload;
    return { content: [{ type: "text" as const, text: workDigest(payload) }], structuredContent: payload };
  } catch {
    return fail("Scout Work is unavailable. Refresh to retry.");
  }
}
