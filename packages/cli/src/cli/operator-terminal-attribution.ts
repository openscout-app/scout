import { existsSync } from "node:fs";
import { isCodingAgentHost } from "@openscout/runtime";
import { adoptBrokerAttributionKey, forgetAdoptedBrokerAttributionKey, requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";
import { defaultOperatorAttributionKeyFile } from "@openscout/runtime/mesh";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import { resolveScoutBrokerUrl } from "../lib/core/broker/service.ts";
import { resolveHerdrAgentName } from "../lib/core/broker/sender.ts";

/**
 * Commands that serve, relay for, start or supervise other processes. They
 * never adopt the operator key, even when run by hand in a terminal: what
 * they send to the broker is not only the operator's own word.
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

/**
 * A person at a terminal, as far as this process can tell: not a coding-agent
 * host, no OPENSCOUT_AGENT, no Herdr agent name, and a TTY on stdin or stdout.
 * The TTY condition is what keeps long-lived servers (the shared MCP server,
 * services under launchd) out: they are not agent hosts by environment.
 */
export function isOperatorTerminal(input: OperatorTerminalInput): boolean {
  const { env } = input;
  if (isCodingAgentHost(env)) return false;
  if (env.OPENSCOUT_AGENT?.trim()) return false;
  if (resolveHerdrAgentName(env) || env.HERDR_AGENT_NAME?.trim()) return false;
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
 * requests to its broker. Nothing is exported to child processes. A missing or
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
    if (!adopt({ OPENSCOUT_ATTRIBUTION_KEY_FILE: file }, { onlyFor: baseUrl })) return "unreadable";
  } catch {
    forget();
    return "unreadable";
  }
  const socketPath = (deps.socketPath ?? resolveBrokerSocketPathForBaseUrl)(baseUrl);
  try {
    await (deps.probe ?? ((url, socket) => requestScoutBrokerJson(url, "/v1/node", { socketPath: socket, signal: AbortSignal.timeout(5_000) })))(baseUrl, socketPath);
    return "adopted";
  } catch {
    forget();
    return "refused";
  }
}
