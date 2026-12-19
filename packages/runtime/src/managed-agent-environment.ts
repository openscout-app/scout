import type { RuntimeEnv } from "./portable-types.js";
import { normalizeCodingAgentHarness } from "./coding-agent-host.js";
import { buildUserSpawnEnvironment } from "./instance.js";
import {
  W3C_TRACEPARENT_ENV,
  W3C_TRACESTATE_ENV,
  currentTraceContext,
  currentTraceparent,
  parseTraceparent,
} from "./trace-context.js";

type ManagedAgentEnvironmentOptions = {
  agentName: string;
  currentDirectory: string;
  harness?: string;
  crewRole?: string;
  baseEnv?: RuntimeEnv;
  traceparent?: string;
  tracestate?: string;
};

/** The broker opt-in enables the Claude beta unless the operator opted out. */
export function claudeEventEnvironment(base: RuntimeEnv = process.env): Array<[string, string]> {
  const value = base.CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS ?? (base.OPENSCOUT_MCP_EVENTS === "1" ? "1" : undefined);
  return value === undefined ? [] : [["CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS", value === "1" ? "1" : "0"]];
}

function managedAgentEnvironmentEntries(
  options: ManagedAgentEnvironmentOptions,
): Array<[key: string, value: string]> {
  const agentName = options.agentName.trim();
  const currentDirectory = options.currentDirectory.trim();
  const harness = normalizeCodingAgentHarness(options.harness) ?? "";
  const crewRole = options.crewRole?.trim() ?? "";
  const rawTraceparent = options.traceparent?.trim() || currentTraceparent();
  const validTraceparent = rawTraceparent && parseTraceparent(rawTraceparent) ? rawTraceparent : "";
  const traceState = validTraceparent
    ? (options.tracestate?.trim() || currentTraceContext()?.traceState || "")
    : "";
  const entries: Array<[key: string, value: string]> = [
    ["OPENSCOUT_AGENT", agentName],
    ["OPENSCOUT_SETUP_CWD", currentDirectory],
    ["OPENSCOUT_MANAGED_AGENT", "1"],
    ...(harness ? [["OPENSCOUT_HARNESS", harness] as [string, string]] : []),
    ...(harness === "claude" ? claudeEventEnvironment(options.baseEnv) : []),
    ...(crewRole ? [["OPENSCOUT_CREW_ROLE", crewRole] as [string, string]] : []),
    ...(validTraceparent ? [[W3C_TRACEPARENT_ENV, validTraceparent] as [string, string]] : []),
    ...(traceState ? [[W3C_TRACESTATE_ENV, traceState] as [string, string]] : []),
  ];

  return entries.filter(([, value]) => value.length > 0);
}

export function buildManagedAgentEnvironment(
  options: ManagedAgentEnvironmentOptions,
): RuntimeEnv {
  // Agents are user-facing spawns: no instance-derived env, only the client
  // pointer to the broker that launched them (OPENSCOUT_CLIENT_INSTANCE).
  const env: RuntimeEnv = buildUserSpawnEnvironment(options.baseEnv ?? process.env);
  delete env.OPENSCOUT_HARNESS;

  for (const [key, value] of managedAgentEnvironmentEntries(options)) {
    env[key] = value;
  }

  return env;
}

export function buildManagedAgentShellExports(
  options: ManagedAgentEnvironmentOptions,
): string[] {
  return managedAgentEnvironmentEntries(options)
    .map(([key, value]) => `export ${key}=${JSON.stringify(value)}`);
}
