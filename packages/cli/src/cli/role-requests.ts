import { SCOUT_WATCHER_ROLE_ID, type WatchAttachment, type WatchBinding } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";

import { requireWatchSetups } from "../lib/core/broker/contract-capability.ts";
import type { ScoutCommandContext } from "./context.ts";
import { ScoutCliError } from "./errors.ts";

function roleRuntime(context: ScoutCommandContext) {
  return {
    baseUrl: context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(),
    socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
  };
}

/** Checking the seat's harness and reading the repository can take a while. */
export const WATCH_REQUEST_TIMEOUT_MS = 60_000;

export interface WatcherAssignment {
  id: string;
  agentId: string;
  scope: { kind: string; missionId?: string; projectRoot?: string };
  metadata?: { watch?: WatchBinding; source?: string };
}

export async function assignWatcher(context: ScoutCommandContext, input: {
  watch: WatchAttachment;
  scope: { kind: "mission"; missionId: string } | { kind: "project"; projectRoot: string };
  projectRoot?: string;
  agentId?: string;
  assignedById: string;
  allowMultiple: boolean;
  source?: "crew";
}): Promise<WatcherAssignment> {
  const { baseUrl, socketPath } = roleRuntime(context);
  await requireWatchSetups(baseUrl, socketPath);
  const { allowMultiple, ...body } = input;
  const { assignment } = await requestRoleJson<{ assignment: WatcherAssignment }>(context, "/v1/roles/assignments", {
    roleId: SCOUT_WATCHER_ROLE_ID, ...body, enforceSingleHolder: !allowMultiple,
  }, WATCH_REQUEST_TIMEOUT_MS);
  return assignment;
}

// Roles and the mission log live in the runtime, so these commands need no web app.
export async function requestRoleJson<T>(
  context: ScoutCommandContext,
  path: string,
  body?: unknown,
  timeoutMs = 10_000,
): Promise<T> {
  const { baseUrl } = roleRuntime(context);
  try {
    return await requestScoutBrokerJson<T>(baseUrl, path, {
      method: body === undefined ? "GET" : "POST",
      body,
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError)) throw error;
    const detail = /returned \d+: (.*)$/s.exec(error.message)?.[1] ?? "";
    let parsed: { error?: unknown; detail?: unknown } = {};
    try { parsed = JSON.parse(detail); } catch {}
    if (parsed.error === "roles_unavailable") {
      throw new ScoutCliError("Roles are unavailable: the runtime has no roles store open (HTTP 503).");
    }
    throw new ScoutCliError(typeof parsed.error === "string" ? parsed.error : `runtime returned HTTP ${error.status}`);
  }
}
