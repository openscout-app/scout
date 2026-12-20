import { parseArgs } from "node:util";

import type {
  AgentNotificationLevel,
  CreateOperatorNotificationInput,
  OperatorNotificationDestination,
  OperatorNotificationStatus,
  OperatorNotificationTarget,
  OperatorNotificationUrgency,
} from "@openscout/protocol";

import {
  ackOperatorNotificationOnBroker,
  getOperatorNotificationFromBroker,
  listOperatorNotificationsFromBroker,
  sendOperatorNotification,
} from "../../lib/notify.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const USAGE = [
  "Usage:",
  '  scout notify "<title>" [--body <text>] [--subtitle <text>] [--to inbox|home|chat|session|swarm|work|show|agent|project|terminal|ops|settings|route]',
  "               [--path </app/route>] [--payload <json>] [--urgency interrupt|badge|silent] [--level time-sensitive|active|passive]",
  "               [--action <label> ...] [--conversation <id>] [--session <id>] [--swarm <id>] [--work <id>] [--show <id>]",
  "               [--flight <id>] [--request <id>] [--agent <id>] [--project <name>] [--collapse <id>] [--as <name>] [--json]",
  "  scout notify list [--status unread|read|acted|archived|dismissed|open|all] [--to <destination>] [--limit <n>] [--json]",
  "  scout notify get <id> [--json]",
  "  scout notify ack <id> [--status read|acted|archived|dismissed] [--action <actionId>] [--note <text>] [--json]",
].join("\n");

function parseJsonObjectFlag(raw: string | undefined, flag: string): Record<string, unknown> | undefined {
  if (!raw?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ScoutCliError(`${flag} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ScoutCliError(`${flag} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function brokerUrl(context: ScoutCommandContext): string {
  return context.env.OPENSCOUT_BROKER_URL?.trim() || resolveScoutBrokerUrl();
}

export async function runNotifyCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    context.output.writeText(USAGE);
    return;
  }

  const sub = args[0];
  const baseUrl = brokerUrl(context);

  if (sub === "list") {
    const { values } = parseArgs({
      args: args.slice(1),
      allowPositionals: false,
      options: {
        status: { type: "string" },
        to: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const limit = values.limit ? Number.parseInt(values.limit, 10) : undefined;
    const result = await listOperatorNotificationsFromBroker(baseUrl, {
      ...(values.status ? { status: values.status as OperatorNotificationStatus | "open" | "all" } : {}),
      ...(values.to ? { destination: values.to as OperatorNotificationDestination } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
    });
    if (values.json || context.output.mode === "json") {
      context.stdout(JSON.stringify(result));
      return;
    }
    if (result.notifications.length === 0) {
      context.output.writeText("No notifications.");
      return;
    }
    const lines = result.notifications.map((n) => {
      const dest = n.target.path ? `${n.target.destination} (${n.target.path})` : n.target.destination;
      const delivered = n.delivery
        ? `delivered=${n.delivery.deliveredCount}/${n.delivery.attemptedCount}`
        : "untracked";
      return `${n.id}  [${n.status}]  -> ${dest}  (${delivered})  ${n.title}`;
    });
    context.output.writeText(lines.join("\n"));
    return;
  }

  if (sub === "get") {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    const id = positionals[0]?.trim();
    if (!id) throw new ScoutCliError("Usage: scout notify get <id> [--json]");
    const result = await getOperatorNotificationFromBroker(baseUrl, id);
    if (values.json || context.output.mode === "json") {
      context.stdout(JSON.stringify(result));
      return;
    }
    const n = result.notification;
    context.output.writeText([
      `${n.id} [${n.status}] ${n.title}`,
      ...(n.body ? [n.body] : []),
      `Target: ${JSON.stringify(n.target)}`,
      `Payload: ${JSON.stringify(n.payload)}`,
      ...(n.delivery ? [`Delivery: ${JSON.stringify(n.delivery)}`] : []),
    ].join("\n"));
    return;
  }

  if (sub === "ack") {
    const { values, positionals } = parseArgs({
      args: args.slice(1),
      allowPositionals: true,
      options: {
        status: { type: "string" },
        action: { type: "string" },
        note: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const id = positionals[0]?.trim();
    if (!id) throw new ScoutCliError("Usage: scout notify ack <id> [--status read|acted|archived|dismissed] [--action <id>] [--note <text>]");
    const result = await ackOperatorNotificationOnBroker(baseUrl, id, {
      ...(values.status ? { status: values.status as OperatorNotificationStatus } : {}),
      ...(values.action ? { actionId: values.action } : {}),
      ...(values.note ? { note: values.note } : {}),
    });
    if (values.json || context.output.mode === "json") {
      context.stdout(JSON.stringify(result));
      return;
    }
    context.output.writeText(`Notification ${result.notification.id} -> ${result.notification.status}`);
    return;
  }

  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      body: { type: "string" },
      message: { type: "string" },
      subtitle: { type: "string" },
      to: { type: "string" },
      destination: { type: "string" },
      path: { type: "string" },
      payload: { type: "string" },
      urgency: { type: "string" },
      level: { type: "string" },
      action: { type: "string", multiple: true },
      conversation: { type: "string" },
      session: { type: "string" },
      swarm: { type: "string" },
      work: { type: "string" },
      show: { type: "string" },
      flight: { type: "string" },
      request: { type: "string" },
      agent: { type: "string" },
      project: { type: "string" },
      collapse: { type: "string" },
      as: { type: "string" },
      json: { type: "boolean" },
    },
  });

  const title = positionals.join(" ").trim() || values.message?.trim() || "";
  if (!title) throw new ScoutCliError(USAGE);

  const destination = (values.to ?? values.destination ?? (values.path ? "route" : "inbox")) as OperatorNotificationDestination;
  const target: Partial<OperatorNotificationTarget> = {
    destination,
    ...(values.path ? { path: values.path } : {}),
    ...(values.conversation ? { conversationId: values.conversation } : {}),
    ...(values.session ? { sessionId: values.session } : {}),
    ...(values.swarm ? { swarmId: values.swarm } : {}),
    ...(values.work ? { workId: values.work } : {}),
    ...(values.show ? { showId: values.show } : {}),
    ...(values.flight ? { flightId: values.flight } : {}),
    ...(values.request ? { requestId: values.request } : {}),
    ...(values.agent ? { agentId: values.agent } : {}),
    ...(values.project ? { project: values.project } : {}),
  };

  const payload = parseJsonObjectFlag(values.payload, "--payload");
  const senderName = values.as?.trim() || context.env.OPENSCOUT_AGENT?.trim() || "Scout";

  const input: CreateOperatorNotificationInput = {
    title,
    ...(values.body ? { body: values.body } : {}),
    ...(values.subtitle ? { subtitle: values.subtitle } : {}),
    ...(values.urgency ? { urgency: values.urgency as OperatorNotificationUrgency } : {}),
    ...(values.level ? { level: values.level as AgentNotificationLevel } : {}),
    ...(values.collapse ? { collapseId: values.collapse } : {}),
    ...(values.project ? { project: values.project } : {}),
    sender: {
      name: senderName,
      ...(context.env.OPENSCOUT_AGENT?.trim() ? { agentId: context.env.OPENSCOUT_AGENT.trim() } : {}),
    },
    target,
    ...(payload ? { payload } : {}),
    ...(values.action && values.action.length > 0 ? { actions: values.action } : {}),
  };

  const result = await sendOperatorNotification(baseUrl, input);
  if (values.json || context.output.mode === "json") {
    context.stdout(JSON.stringify(result));
    return;
  }

  const d = result.delivery;
  const destLabel = result.notification.target.path
    ? `${result.notification.target.destination} (${result.notification.target.path})`
    : result.notification.target.destination;
  const failureSummary = d.failures.length > 0
    ? ` | failures: ${d.failures.map((f) => `${f.deviceId}:${f.reason ?? f.status ?? "failed"}`).join(", ")}`
    : "";
  const statusNote = d.deliveredCount > 0
    ? `delivered to ${d.deliveredCount} device(s)`
    : d.configMissing
      ? "stored durably (push relay not configured)"
      : `stored durably (push failed: ${d.failedCount}${failureSummary})`;
  context.output.writeText(`Notification ${result.notification.id} -> ${destLabel} — ${statusNote}`);
}
