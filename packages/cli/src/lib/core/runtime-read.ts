import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import {
  NORMALIZED_SESSION_LIMITS,
  NormalizedSessionSchema,
  OBSERVED_SESSION_BRIEF_SCHEMA,
  OBSERVED_SESSION_RADAR_SCHEMA,
  SessionRawRefSchema,
  SessionRawSliceSchema,
  type NormalizedSession,
  type SessionRawRef,
  type SessionRawSlice,
  type ObservedSessionBrief,
  type ObservedSessionFleetRadar,
  type ObservedSessionIdentity,
  type ObservedSessionMaterials,
  type ObservedSessionRadar,
} from "@openscout/protocol";
import { ScoutCliError } from "../shared/errors.ts";
import {
  locateNodeId,
  parseCanonicalSessionRef,
  readObservedSessionBriefOnMachine,
  readObservedSessionRadarAllHosts,
  readObservedSessionRadarOnMachine,
} from "./mesh/session-brief.ts";

export type ScoutRuntimeEnvContext = {
  env: NodeJS.ProcessEnv;
};

export type ReadObservedSessionRadarOptions = {
  on?: string;
  project?: string;
  query?: string;
  model?: string;
  activeOnly?: boolean;
  all?: boolean;
  maxAgeSeconds?: number;
  limit?: number;
};

export type ReadObservedSessionFleetRadarOptions = Omit<ReadObservedSessionRadarOptions, "on">;

export type ReadObservedSessionBriefOptions = {
  on?: string;
  ref?: string;
  nodeId?: string;
  harness?: string;
  nativeSessionId?: string;
};

function isValidSelectorPart(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f]/u.test(value);
}

/** Read the selected broker only. No web cookie, app startup, or local fallback. */
export async function readScoutRuntimeJson<T>(
  context: ScoutRuntimeEnvContext,
  path: string,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)])
    : AbortSignal.timeout(10_000);
  try {
    return await requestScoutBrokerJson<T>(baseUrl, path, {
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal,
    });
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError)) throw error;
    const code = error.code;
    let hint = code ? RUNTIME_ERROR_HINTS[code] : undefined;
    if (hint) {
      // Never print an arbitrary response body or stack trace.
      try {
        const detail = JSON.parse(error.body).hint;
        if (typeof detail === "string" && detail.length <= 2048 && !/[\x00-\x1f\x7f]/u.test(detail)) hint = detail;
      } catch {}
    }
    throw new ScoutCliError(`Scout runtime API request failed: HTTP ${error.status}${typeof code === "string" ? ` ${code}` : ""}${hint ? ` (${hint})` : ""}`);
  }
}

const RUNTIME_ERROR_HINTS: Record<string, string> = {
  session_source_unavailable: "the harness scan can't see this session right now; it may have ended or gone idle. Try `scout status <handle>`",
  session_not_observed: "use the native session identity from `scout radar --all --json` on the target host",
  session_lookup_incomplete: "a harness scan is incomplete, so this ref can't be proven unique; pass --node and --harness with the session id",
  session_inventory_unavailable: "inspect source coverage with `scout radar --all --json` on the target host",
  repo_diff_path_not_found: "the target path does not exist or is not a directory",
  repo_diff_path_unreadable: "the target path could not be read by the runtime; check filesystem permissions",
  repo_diff_unavailable: "the native repo-diff service is unavailable on this host or the path is not a Git repository; try `git status` or `git diff` directly",
  repo_diff_busy: "the runtime repo-diff service is busy; retry in a moment or run `git diff` directly",
  session_harness_unsupported: "this adapter cannot provide bounded transcript reads; use the session brief instead",
  session_source_malformed: "the transcript is incomplete or malformed; retry after the harness finishes writing",
  invalid_raw_ref: "pass a rawRef exactly as a normalized session read returned it",
  raw_ref_misaligned: "the span no longer starts and ends at record boundaries; read the normalized session again for fresh rawRefs",
  raw_ref_out_of_range: "the transcript is shorter than the span; read the normalized session again for fresh rawRefs",
  raw_ref_kind_mismatch: "this harness stores records, not lines (or the reverse); use the rawRef kind the normalized read returned",
  raw_ref_not_found: "that record is no longer in the session; read the normalized session again for fresh rawRefs",
};

/** Only explicit tuples can establish identity while link domains are incomplete. */
export function parseObservedSessionSelector(args: string[]): ObservedSessionIdentity {
  let nativeSessionId: string | undefined, nodeId: string | undefined, harness: string | undefined;
  let literal = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!literal && arg === "--") {
      literal = true;
      continue;
    }
    if (!literal && (arg === "--node" || arg === "--harness")) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new ScoutCliError(`${arg} needs a value`);
      if (arg === "--node") {
        if (nodeId !== undefined) throw new ScoutCliError("--node may appear only once");
        nodeId = value;
      } else {
        if (harness !== undefined) throw new ScoutCliError("--harness may appear only once");
        harness = value;
      }
    } else if (!literal && arg.startsWith("-")) throw new ScoutCliError(`unknown session selector option: ${arg}`);
    else if (nativeSessionId !== undefined) throw new ScoutCliError(`unexpected extra session id: ${arg}`);
    else nativeSessionId = arg;
  }
  if (!nativeSessionId || !nodeId || !harness) throw new ScoutCliError("Use <native-session-id> --node <node-id> --harness <claude|codex|pi>; unqualified refs cannot prove session identity.");
  if (![nodeId, nativeSessionId].every(value => value.length <= 1024 && !/[\x00-\x1f]/u.test(value)) || !["claude", "codex", "pi"].includes(harness)) throw new ScoutCliError("invalid observed-session tuple");
  return { nodeId, harness, nativeSessionId };
}

export async function readObservedSessionMaterials(context: ScoutRuntimeEnvContext, identity: ObservedSessionIdentity): Promise<ObservedSessionMaterials> {
  const params = new URLSearchParams(identity);
  const result = await readScoutRuntimeJson<ObservedSessionMaterials>(context, `/v1/observed-sessions/materials?${params}`);
  if (result.schema !== "scout.session-materials/v1" || result.identity?.nodeId !== identity.nodeId || result.identity?.harness !== identity.harness || result.identity?.nativeSessionId !== identity.nativeSessionId) throw new ScoutCliError("session_materials_identity_mismatch");
  return result;
}

export function buildObservedSessionRadarQuery(opts: ReadObservedSessionRadarOptions = {}): URLSearchParams {
  const params = new URLSearchParams();
  if (opts.project !== undefined) {
    const project = opts.project.trim();
    if (!project || project.length > 4096 || /[\x00-\x1f]/u.test(project)) {
      throw new ScoutCliError("invalid project filter");
    }
    params.set("project", project);
  }
  if (opts.query !== undefined) {
    const query = opts.query.trim();
    if (!query || query.length > 300 || /[\x00-\x1f]/u.test(query)) {
      throw new ScoutCliError("invalid query filter");
    }
    params.set("query", query);
  }
  if (opts.model !== undefined) {
    const model = opts.model.trim();
    if (!model || model.length > 96 || /[\x00-\x1f]/u.test(model)) {
      throw new ScoutCliError("invalid model filter");
    }
    params.set("model", model);
  }
  if (opts.activeOnly) {
    params.set("activeOnly", "1");
  }
  if (opts.all && opts.maxAgeSeconds !== undefined) {
    throw new ScoutCliError("invalid radar options: cannot combine all with maxAgeSeconds");
  }
  if (opts.all) {
    params.set("all", "1");
  } else if (opts.maxAgeSeconds !== undefined) {
    if (!Number.isInteger(opts.maxAgeSeconds) || opts.maxAgeSeconds < 1 || opts.maxAgeSeconds > 365 * 86_400) {
      throw new ScoutCliError("invalid maxAgeSeconds: expected an integer between 1 and 31536000");
    }
    params.set("maxAgeSeconds", String(opts.maxAgeSeconds));
  }
  if (opts.limit !== undefined) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 100) {
      throw new ScoutCliError("invalid limit: expected an integer between 1 and 100");
    }
    params.set("limit", String(opts.limit));
  }
  return params;
}

export async function readObservedSessionRadar(
  context: ScoutRuntimeEnvContext,
  opts: ReadObservedSessionRadarOptions & { signal?: AbortSignal } = {},
): Promise<ObservedSessionRadar> {
  const params = buildObservedSessionRadarQuery(opts);
  const query = params.toString();
  const readLocalRadar = async (): Promise<ObservedSessionRadar> => {
    const result = await readScoutRuntimeJson<ObservedSessionRadar>(
      context,
      `/v1/observed-sessions/radar${query ? `?${query}` : ""}`,
      opts.signal ? { signal: opts.signal } : {},
    );
    if (result?.schema !== OBSERVED_SESSION_RADAR_SCHEMA || !Array.isArray(result.sessions)) {
      throw new ScoutCliError("session_radar_invalid_response");
    }
    return result;
  };
  if (opts.on?.trim()) {
    try {
      return await readObservedSessionRadarOnMachine(opts.on.trim(), params, {
        brokerUrl: context.env.OPENSCOUT_BROKER_URL?.trim() || undefined,
        readLocalRadar,
      });
    } catch (error) {
      if (error instanceof ScoutCliError) throw error;
      throw new ScoutCliError(error instanceof Error ? error.message : String(error));
    }
  }
  return readLocalRadar();
}

export async function readObservedSessionFleetRadar(
  context: ScoutRuntimeEnvContext,
  opts: ReadObservedSessionFleetRadarOptions = {},
): Promise<ObservedSessionFleetRadar> {
  const params = buildObservedSessionRadarQuery(opts);
  const readLocalRadar = async (effectiveQuery: URLSearchParams): Promise<ObservedSessionRadar> => {
    const query = effectiveQuery.toString();
    const result = await readScoutRuntimeJson<ObservedSessionRadar>(
      context,
      `/v1/observed-sessions/radar${query ? `?${query}` : ""}`,
    );
    if (result?.schema !== OBSERVED_SESSION_RADAR_SCHEMA || !Array.isArray(result.sessions)) {
      throw new ScoutCliError("session_radar_invalid_response");
    }
    return result;
  };
  try {
    return await readObservedSessionRadarAllHosts(params, {
      brokerUrl: context.env.OPENSCOUT_BROKER_URL?.trim() || undefined,
      readLocalRadar,
    });
  } catch (error) {
    if (error instanceof ScoutCliError) throw error;
    throw new ScoutCliError(error instanceof Error ? error.message : String(error));
  }
}

export function normalizeObservedSessionBriefOptions(
  opts: ReadObservedSessionBriefOptions,
): ReadObservedSessionBriefOptions {
  if (opts.nativeSessionId !== undefined || !opts.ref) return opts;
  const rawRef = opts.ref.startsWith("@") ? opts.ref.slice(1) : opts.ref;
  const canonical = parseCanonicalSessionRef(rawRef);
  if (!canonical) return opts;
  if (opts.nodeId !== undefined && opts.nodeId !== canonical.nodeId) {
    throw new ScoutCliError(`conflicting_session_node: ref targets ${canonical.nodeId}, --node specified ${opts.nodeId}`);
  }
  if (opts.harness !== undefined && opts.harness !== canonical.harness) {
    throw new ScoutCliError(`conflicting_session_harness: ref targets ${canonical.harness}, --harness specified ${opts.harness}`);
  }
  return {
    on: opts.on,
    nodeId: canonical.nodeId,
    harness: canonical.harness,
    nativeSessionId: canonical.nativeSessionId,
  };
}

export function buildObservedSessionBriefQuery(opts: ReadObservedSessionBriefOptions): URLSearchParams {
  const normalized = normalizeObservedSessionBriefOptions(opts);
  const rawRef = normalized.ref !== undefined ? (normalized.ref.startsWith("@") ? normalized.ref.slice(1) : normalized.ref) : undefined;
  if (rawRef !== undefined && normalized.nativeSessionId !== undefined) {
    throw new ScoutCliError("mixed_session_selector: pass either ref or nativeSessionId, not both");
  }
  if (normalized.nativeSessionId !== undefined) {
    if (!isValidSelectorPart(normalized.nodeId) || !isValidSelectorPart(normalized.harness) || !isValidSelectorPart(normalized.nativeSessionId)) {
      throw new ScoutCliError("invalid_session_selector: nativeSessionId requires valid nodeId and harness");
    }
    return new URLSearchParams({
      nodeId: normalized.nodeId,
      harness: normalized.harness,
      nativeSessionId: normalized.nativeSessionId,
    });
  }
  if (!isValidSelectorPart(rawRef)) {
    throw new ScoutCliError("invalid_session_selector: provide ref or { nodeId, harness, nativeSessionId }");
  }
  const params = new URLSearchParams({ ref: rawRef });
  if (normalized.nodeId !== undefined) {
    if (!isValidSelectorPart(normalized.nodeId)) throw new ScoutCliError("invalid_session_selector: invalid nodeId");
    params.set("nodeId", normalized.nodeId);
  }
  if (normalized.harness !== undefined) {
    if (!isValidSelectorPart(normalized.harness)) throw new ScoutCliError("invalid_session_selector: invalid harness");
    params.set("harness", normalized.harness);
  }
  return params;
}

/**
 * The node id last reported at each broker URL. A peek at this machine needs no
 * inventory once it is known. The broker can restart as another node, so a
 * failed local read looks the id up again.
 */
const localNodeIds = new Map<string, string>();

export async function readObservedSessionBrief(
  context: ScoutRuntimeEnvContext,
  opts: ReadObservedSessionBriefOptions,
): Promise<ObservedSessionBrief> {
  const normalized = normalizeObservedSessionBriefOptions(opts);
  const params = buildObservedSessionBriefQuery(normalized);
  const readLocalBrief = async (): Promise<ObservedSessionBrief> => {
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
      normalized.nativeSessionId !== undefined
      && (result.identity.nodeId !== normalized.nodeId || result.identity.nativeSessionId !== normalized.nativeSessionId)
    ) {
      throw new ScoutCliError("session_brief_identity_mismatch");
    }
    return result;
  };
  const brokerUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || undefined;
  let targetMachine = normalized.on?.trim() || undefined;
  if (!targetMachine && normalized.nodeId) {
    const broker = brokerUrl ?? resolveBrokerControlUrl();
    let localError: unknown;
    if (localNodeIds.get(broker) === normalized.nodeId) {
      try {
        return await readLocalBrief();
      } catch (error) {
        localError = error;
      }
    }
    const { localNodeId, remote } = await locateNodeId(normalized.nodeId, { brokerUrl });
    if (localNodeId) localNodeIds.set(broker, localNodeId);
    else localNodeIds.delete(broker);
    if (localError !== undefined && !remote) throw localError;
    targetMachine = remote?.id;
  }
  if (targetMachine) {
    try {
      const result = await readObservedSessionBriefOnMachine(targetMachine, params, {
        brokerUrl,
        readLocalBrief,
      });
      if (
        normalized.nativeSessionId !== undefined
        && (result.identity.nodeId !== normalized.nodeId || result.identity.nativeSessionId !== normalized.nativeSessionId)
      ) {
        throw new ScoutCliError("session_brief_identity_mismatch");
      }
      return result;
    } catch (error) {
      if (error instanceof ScoutCliError) throw error;
      throw new ScoutCliError(error instanceof Error ? error.message : String(error));
    }
  }
  return readLocalBrief();
}

export type ReadNormalizedSessionOptions = Omit<ReadObservedSessionBriefOptions, "on"> & {
  /** Newest turns to return; defaults to 5, at most 20. */
  turns?: number;
};

/**
 * Normalized, typed view of one session on this machine. Validated against the
 * protocol's Zod contract, so a drifting runtime fails loudly here.
 */
export async function readNormalizedSession(
  context: ScoutRuntimeEnvContext,
  opts: ReadNormalizedSessionOptions,
  options: { signal?: AbortSignal } = {},
): Promise<NormalizedSession> {
  const { turns, ...selector } = opts;
  const params = buildObservedSessionBriefQuery(selector);
  if (turns !== undefined) {
    if (!Number.isInteger(turns) || turns < 1 || turns > NORMALIZED_SESSION_LIMITS.maxTurns) {
      throw new ScoutCliError(`invalid_turns: turns must be an integer from 1 to ${NORMALIZED_SESSION_LIMITS.maxTurns}`);
    }
    params.set("turns", String(turns));
  }
  const result = await readScoutRuntimeJson<unknown>(context, `/v1/observed-sessions/normalized?${params.toString()}`, options);
  const parsed = NormalizedSessionSchema.safeParse(result);
  if (!parsed.success) throw new ScoutCliError("normalized_session_invalid_response");
  return parsed.data;
}

/** The bounded, redacted original records behind one normalized item's `rawRef`. */
export async function readSessionRawSlice(
  context: ScoutRuntimeEnvContext,
  opts: { rawRef: SessionRawRef; nodeId?: string },
  options: { signal?: AbortSignal } = {},
): Promise<SessionRawSlice> {
  const ref = SessionRawRefSchema.safeParse(opts.rawRef);
  if (!ref.success) throw new ScoutCliError("invalid_raw_ref");
  const params = new URLSearchParams({ rawRef: JSON.stringify(ref.data) });
  if (opts.nodeId !== undefined) {
    if (!isValidSelectorPart(opts.nodeId)) throw new ScoutCliError("invalid_session_selector: invalid nodeId");
    params.set("nodeId", opts.nodeId);
  }
  const result = await readScoutRuntimeJson<unknown>(context, `/v1/observed-sessions/raw?${params.toString()}`, options);
  const parsed = SessionRawSliceSchema.safeParse(result);
  if (!parsed.success) throw new ScoutCliError("session_raw_invalid_response");
  return parsed.data;
}
