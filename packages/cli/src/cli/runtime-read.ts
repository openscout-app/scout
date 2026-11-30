import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import {
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  type ObservedSessionBrief,
  type ObservedSessionIdentity,
  type ObservedSessionMaterials,
  type ObservedSessionRadar,
} from "@openscout/protocol";
import type { ScoutCommandContext } from "./context.ts";
import { ScoutCliError } from "./errors.ts";

export type ReadObservedSessionRadarOptions = {
  project?: string;
  activeOnly?: boolean;
  limit?: number;
};

export type ReadObservedSessionBriefOptions = {
  ref?: string;
  nodeId?: string;
  harness?: string;
  nativeSessionId?: string;
};

function isValidSelectorPart(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f]/u.test(value);
}

/** Read the selected broker only. No web cookie, app startup, or local fallback. */
export async function readScoutRuntimeJson<T>(context: Pick<ScoutCommandContext, "env">, path: string): Promise<T> {
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  try {
    return await requestScoutBrokerJson<T>(baseUrl, path, {
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError)) throw error;
    let code: unknown;
    try { code = JSON.parse(/returned \d+: (.*)$/s.exec(error.message)?.[1] ?? "").error; } catch {}
    // Status is part of the materials contract: identity_unverified at 409 and
    // 503 are not interchangeable. Never turn unavailable into empty data.
    throw new ScoutCliError(`Scout runtime API request failed: HTTP ${error.status}${typeof code === "string" ? ` ${code}` : ""}`);
  }
}

/** Only explicit tuples can establish identity while link domains are incomplete. */
export function parseObservedSessionSelector(args: string[]): ObservedSessionIdentity {
  let nativeSessionId: string | undefined, nodeId: string | undefined, harness: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--node" || arg === "--harness") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new ScoutCliError(`${arg} needs a value`);
      if (arg === "--node") {
        if (nodeId !== undefined) throw new ScoutCliError("--node may appear only once");
        nodeId = value;
      } else {
        if (harness !== undefined) throw new ScoutCliError("--harness may appear only once");
        harness = value;
      }
    } else if (arg.startsWith("-")) throw new ScoutCliError(`unknown session selector option: ${arg}`);
    else if (nativeSessionId !== undefined) throw new ScoutCliError(`unexpected extra session id: ${arg}`);
    else nativeSessionId = arg;
  }
  if (!nativeSessionId || !nodeId || !harness) throw new ScoutCliError("Use <native-session-id> --node <node-id> --harness <claude|codex|pi>; unqualified refs cannot prove session identity.");
  if (![nodeId, nativeSessionId].every(value => value.length <= 1024 && !/[\x00-\x1f]/u.test(value)) || !["claude", "codex", "pi"].includes(harness)) throw new ScoutCliError("invalid observed-session tuple");
  return { nodeId, harness, nativeSessionId };
}

export async function readObservedSessionMaterials(context: ScoutCommandContext, identity: ObservedSessionIdentity): Promise<ObservedSessionMaterials> {
  const params = new URLSearchParams(identity);
  const result = await readScoutRuntimeJson<ObservedSessionMaterials>(context, `/v1/observed-sessions/materials?${params}`);
  if (result.schema !== "scout.session-materials/v1" || result.identity?.nodeId !== identity.nodeId || result.identity?.harness !== identity.harness || result.identity?.nativeSessionId !== identity.nativeSessionId) throw new ScoutCliError("session_materials_identity_mismatch");
  return result;
}

export async function readObservedSessionRadar(
  context: Pick<ScoutCommandContext, "env">,
  opts: ReadObservedSessionRadarOptions = {},
): Promise<ObservedSessionRadar> {
  const params = new URLSearchParams();
  if (opts.project !== undefined) {
    const project = opts.project.trim();
    if (!project || project.length > 4096 || /[\x00-\x1f]/u.test(project)) {
      throw new ScoutCliError("invalid project filter");
    }
    params.set("project", project);
  }
  if (opts.activeOnly) {
    params.set("activeOnly", "1");
  }
  if (opts.limit !== undefined) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 100) {
      throw new ScoutCliError("invalid limit: expected an integer between 1 and 100");
    }
    params.set("limit", String(opts.limit));
  }
  const query = params.toString();
  const result = await readScoutRuntimeJson<ObservedSessionRadar>(
    context,
    `/v1/observed-sessions/radar${query ? `?${query}` : ""}`,
  );
  if (result?.schema !== OBSERVED_SESSION_RADAR_SCHEMA || !Array.isArray(result.sessions)) {
    throw new ScoutCliError("session_radar_invalid_response");
  }
  return result;
}

export function buildObservedSessionBriefQuery(opts: ReadObservedSessionBriefOptions): URLSearchParams {
  const rawRef = opts.ref !== undefined ? (opts.ref.startsWith("@") ? opts.ref.slice(1) : opts.ref) : undefined;
  if (rawRef !== undefined && opts.nativeSessionId !== undefined) {
    throw new ScoutCliError("mixed_session_selector: pass either ref or nativeSessionId, not both");
  }
  if (opts.nativeSessionId !== undefined) {
    if (!isValidSelectorPart(opts.nodeId) || !isValidSelectorPart(opts.harness) || !isValidSelectorPart(opts.nativeSessionId)) {
      throw new ScoutCliError("invalid_session_selector: nativeSessionId requires valid nodeId and harness");
    }
    return new URLSearchParams({
      nodeId: opts.nodeId,
      harness: opts.harness,
      nativeSessionId: opts.nativeSessionId,
    });
  }
  if (!isValidSelectorPart(rawRef)) {
    throw new ScoutCliError("invalid_session_selector: provide ref or { nodeId, harness, nativeSessionId }");
  }
  const params = new URLSearchParams({ ref: rawRef });
  if (opts.nodeId !== undefined) {
    if (!isValidSelectorPart(opts.nodeId)) throw new ScoutCliError("invalid_session_selector: invalid nodeId");
    params.set("nodeId", opts.nodeId);
  }
  if (opts.harness !== undefined) {
    if (!isValidSelectorPart(opts.harness)) throw new ScoutCliError("invalid_session_selector: invalid harness");
    params.set("harness", opts.harness);
  }
  return params;
}

export async function readObservedSessionBrief(
  context: Pick<ScoutCommandContext, "env">,
  opts: ReadObservedSessionBriefOptions,
): Promise<ObservedSessionBrief> {
  const params = buildObservedSessionBriefQuery(opts);
  const result = await readScoutRuntimeJson<ObservedSessionBrief>(
    context,
    `/v1/observed-sessions/brief?${params.toString()}`,
  );
  if (
    result?.schema !== OBSERVED_SESSION_BRIEF_SCHEMA
    || !result.identity?.nodeId
    || !result.identity?.harness
    || !result.identity?.nativeSessionId
  ) {
    throw new ScoutCliError("session_brief_invalid_response");
  }
  if (
    opts.nativeSessionId !== undefined
    && (result.identity.nodeId !== opts.nodeId || result.identity.nativeSessionId !== opts.nativeSessionId)
  ) {
    throw new ScoutCliError("session_brief_identity_mismatch");
  }
  return result;
}
