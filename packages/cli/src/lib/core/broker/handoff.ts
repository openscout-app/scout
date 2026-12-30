import type { WorkHandoffConflict, WorkHandoffList, WorkHandoffRequest, WorkHandoffResponse, WorkHandoffView } from "@openscout/protocol";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";

import { scoutBrokerPaths } from "./paths.ts";
import { brokerPostJson, brokerReadJson } from "./transport.ts";
import { resolveScoutBrokerUrl } from "./url.ts";

/** A handoff the runtime refused. The message says what stands and what to do next. */
export class ScoutHandoffConflictError extends Error {
  constructor(readonly conflict: WorkHandoffConflict) {
    super(conflict.error);
    this.name = "ScoutHandoffConflictError";
  }
}

function refusal(error: unknown): unknown {
  if (!(error instanceof ScoutBrokerHttpError)) return error;
  try {
    const body = JSON.parse(error.body) as Partial<WorkHandoffConflict>;
    if (typeof body.error !== "string") return error;
    return error.status === 409 && typeof body.code === "string"
      ? new ScoutHandoffConflictError(body as WorkHandoffConflict)
      : new Error(body.error);
  } catch {
    return error;
  }
}

async function read<T>(baseUrl: string, query: Record<string, string | undefined>): Promise<T> {
  const params = new URLSearchParams(Object.entries(query).filter((entry): entry is [string, string] => Boolean(entry[1])));
  try {
    return await brokerReadJson<T>(baseUrl, `${scoutBrokerPaths.v1.workHandoff}?${params}`);
  } catch (error) {
    throw refusal(error);
  }
}

/** One work item's lead, offer, context and candidates. Reading sends nothing. */
export const readScoutWorkHandoff = (
  input: { workId: string; actorId: string; query?: string },
  baseUrl = resolveScoutBrokerUrl(),
): Promise<WorkHandoffView> => read(baseUrl, { workId: input.workId, actorId: input.actorId, q: input.query });

/** Work this agent leads, or that is on offer to it. */
export const listScoutWorkHandoffs = (actorId: string, baseUrl = resolveScoutBrokerUrl()): Promise<WorkHandoffList> =>
  read(baseUrl, { actorId });

export async function applyScoutWorkHandoff(input: WorkHandoffRequest, baseUrl = resolveScoutBrokerUrl()): Promise<WorkHandoffResponse> {
  try {
    return await brokerPostJson<WorkHandoffResponse>(baseUrl, scoutBrokerPaths.v1.workHandoff, input);
  } catch (error) {
    throw refusal(error);
  }
}
