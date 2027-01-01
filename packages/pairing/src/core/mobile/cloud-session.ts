// Cloud sessions from the phone: what this host can start, and the start.
//
// A start goes through the runtime's own delivery (`host: "cloud"`), so the
// phone gets a conversation at once, a reply continues the same cloud session,
// and a repeated request id joins the first start instead of paying for a second.

import {
  isHubIdempotencyKey,
  SCOUT_RUNTIME_CATALOG,
  type AgentHarness,
} from "@openscout/protocol";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";
import {
  cloudEnvironmentModels,
  readCloudEnvironments,
  type CloudEnvironment,
} from "@openscout/runtime/hub";

import {
  askScoutQuestion,
  readScoutBrokerRuntimeCatalog,
  type ScoutAskResult,
} from "../broker/service.ts";

/** Codex Cloud readiness runs its CLI, so a phone that reopens the screen shares one answer. */
const CLOUD_STATUS_TTL_MS = 15_000;

export type MobileCloudStatusDeps = {
  readEnvironments: () => Promise<CloudEnvironment[]>;
  readRuntimeCatalog: typeof readScoutBrokerRuntimeCatalog;
  now: () => number;
};

export type MobileCloudStatus = Awaited<ReturnType<typeof readMobileCloudStatus>>;

/**
 * The environments, and the models of the ones that can start a session, in the
 * same catalog shape as `mobile.runtimeCapabilities`. No efforts: a cloud
 * session runs at its provider's own.
 */
async function readMobileCloudStatus(deps: MobileCloudStatusDeps) {
  const [environments, live] = await Promise.all([deps.readEnvironments(), deps.readRuntimeCatalog()]);
  const runtimeCatalog = live?.catalog ?? SCOUT_RUNTIME_CATALOG;
  const available = environments.filter((environment) => environment.available);
  return {
    environments,
    catalog: {
      schemaVersion: "openscout.runtime-capabilities.v1" as const,
      catalogVersion: runtimeCatalog.schemaVersion,
      catalogRevision: runtimeCatalog.revision,
      generatedAt: deps.now(),
      scope: "global" as const,
      harnesses: available.map((environment) => {
        const entry = runtimeCatalog.harnesses.find((harness) => harness.id === environment.harness);
        return {
          id: environment.harness,
          label: entry?.label ?? environment.label,
          ...(entry?.presentation ? { presentation: entry.presentation } : {}),
        };
      }),
      models: available.flatMap((environment) => cloudEnvironmentModels(environment, runtimeCatalog)),
      efforts: [],
    },
  };
}

export function createMobileCloudStatusReader(overrides: Partial<MobileCloudStatusDeps> = {}) {
  const deps: MobileCloudStatusDeps = {
    readEnvironments: () => readCloudEnvironments(),
    readRuntimeCatalog: readScoutBrokerRuntimeCatalog,
    now: Date.now,
    ...overrides,
  };
  let cached: { at: number; status: MobileCloudStatus } | undefined;
  let reading: Promise<MobileCloudStatus> | undefined;
  return async (): Promise<MobileCloudStatus> => {
    if (cached && deps.now() - cached.at < CLOUD_STATUS_TTL_MS) return cached.status;
    reading ??= readMobileCloudStatus(deps)
      .then((status) => {
        cached = { at: deps.now(), status };
        return status;
      })
      .finally(() => { reading = undefined; });
    return reading;
  };
}

export const getMobileCloudStatus = createMobileCloudStatusReader();

export type StartMobileCloudSessionInput = {
  /** Which environment: its harness, as `cloudStatus` lists it. */
  harness: string;
  prompt: string;
  /** The environment's default when absent. */
  model?: string | null;
  /** A Codex Cloud environment id. The host's default when absent. */
  environmentId?: string | null;
  /** One per start. The same key with the same content never starts a second session. */
  idempotencyKey: string;
};

export type StartMobileCloudSessionResult =
  | {
      ok: true;
      conversationId: string;
      messageId?: string;
      flightId?: string;
      agentId?: string;
      sessionId?: string;
    }
  | { ok: false; code: StartMobileCloudSessionRefusal; message: string };

export type StartMobileCloudSessionRefusal =
  | "empty_prompt"
  | "invalid_idempotency_key"
  | "runtime_unavailable"
  | "not_available"
  | "start_refused"
  | "idempotency_key_conflict"
  | "outcome_unknown";

const REFUSAL_MESSAGES: Record<StartMobileCloudSessionRefusal, string> = {
  empty_prompt: "Enter a prompt to start a cloud session.",
  invalid_idempotency_key: "Update the app on this device before starting a cloud session.",
  runtime_unavailable: "Scout on this host didn't answer, so nothing was started. Send again in a moment.",
  not_available: "This host can no longer start cloud sessions there. Check its cloud connection.",
  start_refused: "This host couldn't start the cloud session.",
  idempotency_key_conflict: "This request was already used to start a different cloud session.",
  outcome_unknown: "Scout couldn't confirm whether the cloud session started. Send again to check; it won't start a second one.",
};

function refusal(code: StartMobileCloudSessionRefusal, detail?: string): StartMobileCloudSessionResult {
  return { ok: false, code, message: detail?.trim() || REFUSAL_MESSAGES[code] };
}

/** The runtime's own words from a refused request, which name what to fix on the host. */
function runtimeDetail(error: ScoutBrokerHttpError): string {
  try {
    const detail = (JSON.parse(error.body) as { detail?: unknown }).detail;
    return typeof detail === "string" ? detail : "";
  } catch {
    return "";
  }
}

function refusalFromError(error: unknown): StartMobileCloudSessionResult {
  // No answer, or a server failure: the runtime may still be starting it.
  if (!(error instanceof ScoutBrokerHttpError)) return refusal("outcome_unknown");
  const detail = runtimeDetail(error);
  if (detail.includes("already assigned to different content")) return refusal("idempotency_key_conflict");
  if (detail.includes("request_outcome_unknown")) return refusal("outcome_unknown");
  if (error.status >= 500 && error.code !== "broker_busy") return refusal("outcome_unknown");
  return refusal("start_refused", detail);
}

export type StartMobileCloudSessionContext = {
  ask?: typeof askScoutQuestion;
  readEnvironments?: () => Promise<CloudEnvironment[]>;
  currentDirectory?: string;
  deviceId?: string;
};

export async function startMobileCloudSession(
  input: StartMobileCloudSessionInput,
  context: StartMobileCloudSessionContext = {},
): Promise<StartMobileCloudSessionResult> {
  const prompt = input.prompt.trim();
  if (!prompt) return refusal("empty_prompt");
  if (!isHubIdempotencyKey(input.idempotencyKey)) return refusal("invalid_idempotency_key");
  const model = input.model?.trim();
  const environment = input.environmentId?.trim();
  const device = context.deviceId ? { deviceId: context.deviceId } : undefined;

  let result: ScoutAskResult;
  try {
    result = await (context.ask ?? askScoutQuestion)({
      // A fixed requester: receipts are looked up by it, and the operator can be renamed.
      senderId: "operator",
      target: {
        kind: "project_path",
        projectPath: "cloud",
        host: "cloud",
        ...(environment ? { environment } : {}),
      },
      body: prompt,
      executionHarness: input.harness as AgentHarness,
      ...(model ? { executionModel: model } : {}),
      executionSession: "new",
      projectAgent: { persistence: "one_time" },
      clientMessageId: input.idempotencyKey,
      currentDirectory: context.currentDirectory,
      source: "scout-mobile",
      messageMetadata: device,
      invocationMetadata: device,
    });
  } catch (error) {
    const refused = refusalFromError(error);
    if (refused.ok || refused.code !== "start_refused") return refused;
    // The place can lose its sign-in after the phone listed it. The runtime
    // answers that in CLI terms, so say it in the phone's.
    const environments = await (context.readEnvironments ?? readCloudEnvironments)();
    return environments.some((entry) => entry.harness === input.harness && entry.available)
      ? refused
      : refusal("not_available");
  }
  if (!result.usedBroker) return refusal("runtime_unavailable");
  if (!result.conversationId) {
    const diagnostic = result.targetDiagnostic;
    return refusal("start_refused", diagnostic && "detail" in diagnostic ? diagnostic.detail : undefined);
  }
  return {
    ok: true,
    conversationId: result.conversationId,
    ...(result.messageId ? { messageId: result.messageId } : {}),
    ...(result.flight ? { flightId: result.flight.id } : {}),
    ...(result.targetAgentId ? { agentId: result.targetAgentId } : {}),
    ...(result.targetSessionId ? { sessionId: result.targetSessionId } : {}),
  };
}
