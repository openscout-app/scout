import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";

import {
  CLI_PERMISSION_DECISIONS,
  permissionNextStep,
  type CliPermissionDecision,
} from "../lib/waiting-guidance.ts";
import type { ScoutCommandContext } from "./context.ts";
import { ScoutCliError } from "./errors.ts";
import { isAgentShell } from "./operator-terminal-attribution.ts";

/** One entry of `GET /v1/permissions/pending`. */
export type PendingPermission = {
  id: string; version: string; sessionId: string; harness?: string; invocationId: string | null; flightId: string | null;
  decisions: string[]; actionKind: string; title: string; detail: string | null; summary: string; text: string;
  auth: boolean; actionUrl: string | null; createdAt: number;
  /** What stopped an automatic answer, and why. A runtime older than this field leaves them out. */
  heldBy?: string; reason?: string | null;
};
export type PendingOptions = { sessionId?: string };
export type DecideOptions = { requestId: string; decision: CliPermissionDecision; version?: string };
type Broker = { baseUrl: string; socketPath?: string; signal: AbortSignal };

/** Reads `--name value` and `--name=value`; everything else is positional. */
function readArgs(command: string, args: string[], flags: readonly string[]): { values: Map<string, string>; positional: string[] } {
  const values = new Map<string, string>();
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") continue;
    const flag = flags.find((name) => arg === name || arg.startsWith(`${name}=`));
    if (!flag) {
      if (arg.startsWith("-")) throw new ScoutCliError(`unexpected flag for permissions ${command}: ${arg}`);
      positional.push(arg);
      continue;
    }
    const value = arg === flag ? args[++index] : arg.slice(flag.length + 1);
    if (!value?.trim() || (arg === flag && value.startsWith("--"))) throw new ScoutCliError(`${flag} needs a value`);
    if (values.has(flag)) throw new ScoutCliError(`${flag} may appear only once`);
    values.set(flag, value.trim());
  }
  return { values, positional };
}

export function parsePendingArgs(args: string[]): PendingOptions {
  const { values, positional } = readArgs("pending", args, ["--session"]);
  if (positional.length) throw new ScoutCliError("scout permissions pending takes no arguments but --session <id>");
  const sessionId = values.get("--session");
  return sessionId ? { sessionId } : {};
}

export function parseDecideArgs(args: string[]): DecideOptions {
  const { values, positional } = readArgs("decide", args, ["--decision", "--version"]);
  if (positional.length !== 1) throw new ScoutCliError("scout permissions decide needs one request id (see scout permissions pending)");
  const decision = values.get("--decision");
  if (!(CLI_PERMISSION_DECISIONS as readonly string[]).includes(decision ?? "")) {
    throw new ScoutCliError(`scout permissions decide needs --decision ${CLI_PERMISSION_DECISIONS.join(", ")}`);
  }
  const version = values.get("--version");
  return { requestId: positional[0]!, decision: decision as CliPermissionDecision, ...(version ? { version } : {}) };
}

export function renderPendingPermissions(permissions: readonly PendingPermission[]): string {
  if (!permissions.length) return "No permission request is open on this machine.";
  return permissions.map((item) => [
    `${item.id}  ${item.title}${item.harness ? ` (${item.harness})` : ""}`,
    `  ${(item.actionKind === "command" && item.detail ? item.detail : item.text).split("\n").join("\n  ")}`,
    `  session ${item.sessionId}${item.flightId ? ` · flight ${item.flightId}` : ""} · since ${new Date(item.createdAt).toISOString().replace("T", " ").slice(0, 16)}`,
    ...(item.heldBy ? [`  held by ${item.heldBy}${item.reason ? `: ${item.reason}` : ""}`] : []),
    `  version ${item.version} · offers ${item.decisions.join(", ") || "nothing this command can send"}`,
    `  Next: ${permissionNextStep({ requestId: item.id, version: item.version, decisions: item.decisions, auth: item.auth, actionUrl: item.actionUrl })}`,
  ].join("\n")).join("\n\n");
}

async function readPending(broker: Broker, query: Record<string, string>): Promise<PendingPermission[]> {
  const search = new URLSearchParams(query);
  try {
    const result = await requestScoutBrokerJson<{ permissions: PendingPermission[] }>(broker.baseUrl,
      `/v1/permissions/pending${search.size ? `?${search}` : ""}`, { method: "GET", socketPath: broker.socketPath, signal: broker.signal });
    return result.permissions;
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && error.status === 404) {
      throw new ScoutCliError("The running Scout runtime is older than this command and cannot list open permission requests.", { cause: error });
    }
    throw error;
  }
}

export async function runPermissionsPending(context: ScoutCommandContext, broker: Broker, options: PendingOptions): Promise<void> {
  const permissions = await readPending(broker, options.sessionId ? { sessionId: options.sessionId } : {});
  context.output.writeValue({ permissions }, (value) => renderPendingPermissions(value.permissions));
}

/** What a refused decision means for the person who sent it. Null for an error this command does not explain. */
export function decideFailure(requestId: string, error: ScoutBrokerHttpError): string | null {
  let body: { error?: unknown } = {};
  try { body = JSON.parse(error.body) as typeof body; } catch { /* The status still says what happened. */ }
  const detail = typeof body?.error === "string" ? body.error : `the runtime answered ${error.status}`;
  if (error.status === 403) {
    return detail === "operator_attribution_required"
      ? `${requestId} was not answered: the runtime accepts a permission decision only with operator proof, and this terminal sent none. Answer it in Scout or in the session's own terminal.`
      : `${requestId} was not answered: decide works only on the machine that runs the session.`;
  }
  if (error.status === 409) return `${requestId} was not answered: ${detail} Read it again with scout permissions pending.`;
  if (error.status === 410) return `${requestId} is not open on this machine: ${detail} If the session runs elsewhere, decide it there.`;
  if (error.status === 502) return `${requestId}: the decision was sent, but the session did not confirm it (${detail}). Check the session. Do not send it again.`;
  return null;
}

export async function runPermissionsDecide(context: ScoutCommandContext, broker: Broker, options: DecideOptions): Promise<void> {
  // An agent can inherit a key its operator exported. It still must not answer for them.
  if (isAgentShell(context.env)) {
    throw new ScoutCliError(`${options.requestId} was not answered: only the operator decides a permission request, and this shell belongs to an agent. Show them scout permissions pending.`);
  }
  let version = options.version;
  if (!version) {
    const [request] = await readPending(broker, { id: options.requestId });
    if (!request) throw new ScoutCliError(`${options.requestId} is not open on this machine. See scout permissions pending.`);
    if (!request.decisions.includes(options.decision)) {
      throw new ScoutCliError(`${options.requestId} was not answered: the harness offers ${request.decisions.join(", ")}, not ${options.decision}.`);
    }
    version = request.version;
  }
  try {
    await requestScoutBrokerJson<{ ok: true }>(broker.baseUrl, "/v1/permissions/decide", {
      method: "POST", socketPath: broker.socketPath, signal: broker.signal,
      body: { requestId: options.requestId, version, decision: options.decision, via: "cli" },
    });
  } catch (error) {
    const message = error instanceof ScoutBrokerHttpError ? decideFailure(options.requestId, error) : null;
    if (message) throw new ScoutCliError(message, { cause: error });
    throw error;
  }
  const said = { once: "Allowed once", project: "Allowed for this project", deny: "Denied" }[options.decision];
  context.output.writeValue({ ok: true, requestId: options.requestId, version, decision: options.decision },
    () => `${said}: ${options.requestId}. The session has the answer.`);
}
