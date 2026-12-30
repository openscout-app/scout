import { existsSync } from "node:fs";
import { isCodingAgentHost } from "@openscout/runtime/coding-agent-host";
import {
  adoptBrokerAttributionKey,
  forgetAdoptedBrokerAttributionKey,
  requestScoutBrokerJson,
  resolveLocalBrokerSocketPathForBaseUrl,
  setUnsignedOperatorClaimPolicy,
} from "@openscout/runtime/broker-api";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";
import { defaultOperatorAttributionKeyFile } from "@openscout/runtime/mesh/local-auth";
import { resolveScoutBrokerUrl } from "../lib/core/broker/url.ts";
import { directoryAgentSenderId, isOperatorSenderId, resolveHerdrAgentName } from "../lib/core/broker/sender.ts";

/**
 * The routes a terminal-adopted key signs. This list is the fence: any other
 * route goes out unsigned, exactly as it would without the key, and so does a
 * body over the broker's 1 MiB proof limit. A route belongs here only if the
 * broker attributes it through `brokerAttributionFor` with the caller's own
 * claim and gates nothing on the operator proof (`operator_attribution_required`,
 * `person_attribution_unverified`, `isOperator`, local review operator). That
 * keeps permissions, decisions, Ready decisions, operator requests, hub policy,
 * actors and workspace suggestions out: a terminal key never decides those.
 * The sandbox manager is the one gate below the router: a `local-admin` ask may
 * opt out of a required sandbox, replace an agent's pinned profile, or pick any
 * workload on an unpinned WAG profile. OPERATOR_TERMINAL_UNSIGNED_BODY_KEYS
 * keeps those asks unsigned, so a terminal never gains that right.
 * `GET /v1/head` stays so the adoption probe tests the key.
 */
export const OPERATOR_TERMINAL_SIGNED_ROUTES: readonly string[] = [
  "GET /v1/head",
  "POST /v1/deliver",
  "POST /v1/skills/run",
  "POST /v1/messages",
  "POST /v1/messages/reply",
  "POST /v1/invocations",
  "POST /v1/flights",
  "POST /v1/work/move",
  "POST /v1/work/review",
  "POST /v1/work/update",
  "POST /v1/work/plan",
  "POST /v1/work/claim",
  "POST /v1/work/checkpoint",
  "POST /v1/collaboration/records",
  "POST /v1/collaboration/events",
  "POST /v1/tasks/notify",
  "POST /v1/rooms/messages",
  "POST /v1/rooms/convene",
  "POST /v1/shows",
  "POST /v1/posts",
  "POST /v1/work/start",
];

/**
 * A body with an object key, at any depth, whose name contains one of these
 * parts (case-insensitive) goes out unsigned, and so does a body that is not
 * JSON. Only key names count: `executionMode: "workload"` or message text that
 * mentions a sandbox stays signed. Without a `sandbox` or `workload` key the
 * sandbox manager treats a verified operator like anyone else.
 */
export const OPERATOR_TERMINAL_UNSIGNED_BODY_KEYS: readonly string[] = ["sandbox", "workload"];

/**
 * Commands that serve, relay for, start or supervise other processes. They
 * never adopt the operator key, even when run by hand in a terminal: what
 * they send to the broker is not only the operator's own word. This is the
 * second layer; the route list above is the fence.
 */
const NON_SIGNING_COMMANDS = new Set([
  "mcp", "server", "web", "pair", "up", "down", "restart", "tui", "app", "desktop", "menu",
  "install", "update", "uninstall", "hook", "hooks", "lifecycle", "permission-hook", "statusline",
]);

export type OperatorTerminalInput = {
  env: NodeJS.ProcessEnv;
  stdinIsTty: boolean;
  stdoutIsTty: boolean;
};

/** A shell a coding agent runs in: an agent host, an OPENSCOUT_AGENT, or a named Herdr agent. */
export function isAgentShell(env: NodeJS.ProcessEnv): boolean {
  return Boolean(isCodingAgentHost(env) || env.OPENSCOUT_AGENT?.trim()
    || resolveHerdrAgentName(env) || env.HERDR_AGENT_NAME?.trim());
}

/**
 * A person at a terminal, as far as this process can tell: not a coding-agent
 * host, no OPENSCOUT_AGENT, no Herdr agent name, and a TTY on stdin or stdout.
 * The TTY condition is what keeps long-lived servers (the shared MCP server,
 * services under launchd) out: they are not agent hosts by environment.
 */
export function isOperatorTerminal(input: OperatorTerminalInput): boolean {
  if (isAgentShell(input.env)) return false;
  return input.stdinIsTty || input.stdoutIsTty;
}

/**
 * Whether this command adopts the setup key. An explicit
 * OPENSCOUT_ATTRIBUTION_KEY_FILE keeps today's behaviour and wins.
 */
export function shouldAdoptOperatorTerminalKey(command: string, input: OperatorTerminalInput): boolean {
  if (NON_SIGNING_COMMANDS.has(command)) return false;
  if (input.env.OPENSCOUT_ATTRIBUTION_KEY_FILE?.trim()) return false;
  return isOperatorTerminal(input);
}

/**
 * The CLI claims the operator only on a request a key signs. Any request that
 * goes out unsigned (no TTY, no key, proof refused, a route or body outside the
 * fence) claims the named sender for the working directory instead, the same id
 * the MCP server falls back to, so the runtime never has to refuse it.
 */
export function installUnsignedOperatorClaimPolicy(env: NodeJS.ProcessEnv, currentDirectory: () => string = () => process.cwd()): void {
  setUnsignedOperatorClaimPolicy({
    isOperatorClaim: isOperatorSenderId,
    replacement: () => directoryAgentSenderId(currentDirectory(), env),
  });
}

export type OperatorTerminalAdoptionDeps = {
  keyFile?: () => string;
  brokerUrl?: () => string;
  socketPath?: (baseUrl: string) => string | null;
  adopt?: typeof adoptBrokerAttributionKey;
  forget?: typeof forgetAdoptedBrokerAttributionKey;
  probe?: (baseUrl: string, socketPath: string | null) => Promise<unknown>;
};

export type OperatorTerminalAdoption = "skipped" | "no-key" | "unreadable" | "refused" | "adopted";

/**
 * Read the setup key of the selected instance into memory for this command's
 * requests to its broker, signing only OPERATOR_TERMINAL_SIGNED_ROUTES. Nothing is exported to child processes. A missing or
 * unreadable key, or a broker that does not accept the proof (for example one
 * verifying with a different key), leaves the command unsigned, as before.
 */
export async function adoptOperatorTerminalKey(
  command: string,
  input: OperatorTerminalInput,
  deps: OperatorTerminalAdoptionDeps = {},
): Promise<OperatorTerminalAdoption> {
  if (!shouldAdoptOperatorTerminalKey(command, input)) return "skipped";
  const file = (deps.keyFile ?? (() => defaultOperatorAttributionKeyFile(resolveOpenScoutSupportPaths().supportDirectory)))();
  if (!existsSync(file)) return "no-key";
  const baseUrl = (deps.brokerUrl ?? resolveScoutBrokerUrl)();
  const adopt = deps.adopt ?? adoptBrokerAttributionKey;
  const forget = deps.forget ?? forgetAdoptedBrokerAttributionKey;
  try {
    if (!adopt({ OPENSCOUT_ATTRIBUTION_KEY_FILE: file }, {
      onlyFor: baseUrl,
      onlyRoutes: OPERATOR_TERMINAL_SIGNED_ROUTES,
      unsignedBodyKeys: OPERATOR_TERMINAL_UNSIGNED_BODY_KEYS,
    })) return "unreadable";
  } catch {
    forget();
    return "unreadable";
  }
  const socketPath = (deps.socketPath ?? resolveLocalBrokerSocketPathForBaseUrl)(baseUrl);
  try {
    await (deps.probe ?? ((url, socket) => requestScoutBrokerJson(url, "/v1/head", { socketPath: socket, signal: AbortSignal.timeout(5_000) })))(baseUrl, socketPath);
    return "adopted";
  } catch {
    forget();
    return "refused";
  }
}
