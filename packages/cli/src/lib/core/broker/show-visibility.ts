import { SHOW_ID_PATTERN, type ScoutShowVisibilityResult } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";
import * as z from "zod/v4";

export const showVisibilityId = z.string().regex(SHOW_ID_PATTERN);

/** One transport and confirmation contract for the CLI and local publishing MCP tool. */
export async function setShowVisibility(baseUrl: string, id: string, removed: boolean, dryRun: boolean): Promise<ScoutShowVisibilityResult> {
  let value: unknown;
  try {
    value = await requestScoutBrokerJson(baseUrl, `/v1/shows/${id}/visibility`, {
      method: "POST", body: { removed, dryRun }, socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
    });
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError)) throw error;
    if (error.status === 404 && error.code === "not_found") {
      throw new Error("This runtime does not support Show removal or restoration. Check shows.visibility on the selected runtime.");
    }
    throw new Error(error.code ?? `Show visibility failed (HTTP ${error.status}).`);
  }
  // A successful transport response alone cannot confirm a change or a preview.
  const result = z.object({
    error: z.never().optional(),
    id: z.literal(id),
    removed: z.literal(removed),
    dryRun: z.literal(dryRun),
    changed: z.boolean(),
    count: z.number().int().positive(),
  }).safeParse(value);
  if (!result.success) throw new Error("The runtime did not confirm the requested Show change.");
  return result.data;
}
