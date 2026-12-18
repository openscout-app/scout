import {
  brokerServiceStatus,
  restartBrokerService,
  startBrokerService,
  stopBrokerService,
  type BrokerServiceStatus,
} from "@openscout/runtime/broker-process-manager";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export type ServiceAction = "status" | "start" | "stop" | "restart";

export type ServiceDeps = Record<ServiceAction, () => Promise<BrokerServiceStatus>>;

const DEFAULT_DEPS: ServiceDeps = {
  status: () => brokerServiceStatus(),
  start: () => startBrokerService(),
  stop: () => stopBrokerService(),
  restart: () => restartBrokerService(),
};

export function renderServiceCommandHelp(): string {
  return [
    "Usage: scout service [status|start|stop|restart] [--json]",
    "",
    "The Scout runtime runs as a background service (on macOS, the launchd job",
    "app.openscout). These commands manage that service for the selected",
    "instance; `scout --instance dev service restart` restarts the dev instance.",
    "",
    "status    Show whether the runtime runs, its health, and whether it runs",
    "          the code on disk (default).",
    "start     Start the runtime and wait until it is healthy.",
    "stop      Stop the runtime. Agents and apps lose it until it starts again.",
    "restart   Stop the runtime, start it on the code on disk, and wait until it",
    "          is healthy. Use it after you pull or rebuild a source checkout.",
    "",
    "A Claude permission dialog that is open during a restart stays open: its",
    "hook reaches the new runtime and asks again.",
  ].join("\n");
}

export function parseServiceArgs(args: string[]): { action: ServiceAction } | { help: true } {
  const rest = args.filter((arg) => arg !== "--json");
  const [first, ...extra] = rest;
  if (first === "--help" || first === "-h" || first === "help") return { help: true };
  const action = (first ?? "status") as ServiceAction;
  if (!["status", "start", "stop", "restart"].includes(action)) {
    throw new ScoutCliError(`unknown service command: ${first}. Use status, start, stop or restart.`);
  }
  if (extra.length > 0) throw new ScoutCliError(`unexpected arguments for service ${action}: ${extra.join(" ")}`);
  return { action };
}

function freshnessLine(status: BrokerServiceStatus): string | null {
  const freshness = status.runtimeFreshness;
  if (!freshness) return null;
  switch (freshness.state) {
    case "current":
      return "code     runs the code on disk";
    case "stale":
      return `code     older than the code on disk: ${freshness.detail}. Run \`scout service restart\`.`;
    case "pinned":
      return `code     pinned${freshness.pinReason ? `: ${freshness.pinReason}` : ""}`;
    default:
      return `code     ${freshness.state}: ${freshness.detail}`;
  }
}

export function renderServiceStatus(status: BrokerServiceStatus, action: ServiceAction): string {
  const version = status.health.build?.version;
  const where = [status.pid ? `pid ${status.pid}` : null, version].filter(Boolean).join(", ");
  const verb = action === "restart" ? "Restarted the Scout runtime" : action === "start" ? "Started the Scout runtime" : "The Scout runtime is running";
  const headline = action === "stop"
    ? (status.pid ? `The Scout runtime is still running (pid ${status.pid}).` : "Stopped the Scout runtime.")
    : !status.health.ok
      ? `The Scout runtime is not healthy: ${status.health.error ?? (status.reachable ? "health check failed" : "unreachable")}.`
      : `${verb}${where ? ` (${where})` : ""}.`;
  const lines = [
    headline,
    `service  ${status.label} (instance ${status.instance ?? "prod"})`,
    `url      ${status.brokerUrl}`,
  ];
  const code = action === "stop" ? null : freshnessLine(status);
  if (code) lines.push(code);
  if (!status.health.ok && status.lastLogLine) lines.push(`last log ${status.lastLogLine}`);
  lines.push(`logs     ${status.stdoutLogPath}`);
  for (const warning of status.warnings ?? []) lines.push(`warning  ${warning}`);
  return lines.join("\n");
}

export async function runServiceCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: ServiceDeps = DEFAULT_DEPS,
): Promise<void> {
  const parsed = parseServiceArgs(args);
  if ("help" in parsed) {
    context.output.writeText(renderServiceCommandHelp());
    return;
  }
  const status = await deps[parsed.action]();
  context.output.writeValue(status, (value) => renderServiceStatus(value, parsed.action));
  const failed = parsed.action === "stop" ? Boolean(status.pid) : parsed.action !== "status" && !status.health.ok;
  if (failed) process.exitCode = 1;
}
