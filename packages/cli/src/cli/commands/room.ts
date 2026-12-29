import {
  ROOMS_CONVENE_OPERATION,
  ROOMS_CONVENE_STATUS_OPERATION,
  ROOMS_READ_OPERATION,
  ROOMS_SAY_OPERATION,
  roomOperatorUrl,
  type RoomConveneRecord,
  type RoomsConveneOutput,
  type RoomsConveneStatusOutput,
  type RoomsReadOutput,
  type RoomsSayOutput,
} from "@openscout/runtime/operations";
import {
  requestScoutBrokerJson,
  ScoutBrokerHttpError,
} from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import {
  invokeOperationViaBroker,
  parseOperationCliArgs,
  renderOperationHelp,
} from "../operation-cli.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { resolveCommandSenderId } from "../../lib/core/broker/sender.ts";

export const ROOM_HELP = [
  "Scout Room — create or attach to a room, summon tracked participants, read, and reply.",
  "",
  "Usage:",
  "  scout room convene <title> --participant <target> [--participant <target> ...] [options]",
  "  scout room status [convene-id] [options]",
  "  scout room read <room> [--limit 30] [--since <ms>]",
  "  scout room say <room> <message> [--reply-to <message-id>] [--as <actor-id>]",
  "",
  "Venues:",
  "  --venue local         Host a room on this Scout node (uses publicOrigin, mesh/tailnet, or local web)",
  "  --venue vercel-board  Target a Vercel Board channel (--board '{\"team\":\"...\",\"board\":\"...\"}')",
  "",
  "Participant shorthand (-p / --participant, repeatable):",
  "  operator                                 Include the operator as joined",
  "  agent:<id> or @<handle>                  Summon a durable Scout agent",
  "  session:<id>                             Summon an exact session",
  "  host:<host>:<project>[:<harness>[:<model>]]  Summon a remote host session",
  "",
  "Run `scout room <subcommand> --help` for generated flag details.",
].join("\n");

function formatConveneRecord(record: RoomConveneRecord, joinUrl?: string | null): string {
  const operatorUrl = roomOperatorUrl(record);
  const lines: string[] = [
    `Room "${record.title}" (${record.id}) — ${record.state} [${record.venue}]`,
    `Channel:      ${record.channelId}`,
    ...(operatorUrl ? [`Open in Scout: ${operatorUrl}`] : []),
    ...(record.routeOrigin ? [`Route:        ${record.routeOrigin} (${record.routeSource})`] : []),
    ...(joinUrl ? [`Guest invite: ${joinUrl}`] : []),
    ...(record.board
      ? [`Board:        ${[record.board.team, record.board.board, record.board.channel].filter(Boolean).join(" / ")}`]
      : []),
    `Attendance:   ${record.summary.joined}/${record.summary.total} joined (${record.summary.pending} pending, ${record.summary.failed} failed, ${record.summary.timedOut} timed out)`,
    `On missing:   ${record.onMissing}${record.escalatedAt ? ` (escalated to ${record.escalationTarget ?? record.onMissing})` : ""}`,
    "",
    "Participants:",
  ];
  for (const seat of record.participants) {
    const extra = [
      seat.flightId ? `flight:${seat.flightId}` : undefined,
      seat.error ? `error: ${seat.error}` : undefined,
    ].filter(Boolean).join(" · ");
    lines.push(`  - ${seat.label} [${seat.kind}]: ${seat.status}${extra ? ` (${extra})` : ""}`);
  }
  return lines.join("\n");
}

async function brokerOperationRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const baseUrl = resolveScoutBrokerUrl();
  const method = (init?.method ?? "GET").toUpperCase() === "POST" ? "POST" : "GET";
  let body: unknown = undefined;
  if (typeof init?.body === "string" && init.body.length > 0) {
    body = JSON.parse(init.body);
  }
  try {
    return await requestScoutBrokerJson<T>(baseUrl, path, {
      method,
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(30_000),
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
    });
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(error.body);
        if (parsed && typeof parsed === "object") payload = parsed as Record<string, unknown>;
      } catch {
        // Non-JSON error body; fall back to HTTP status text.
      }
      const issues = Array.isArray(payload.issues)
        ? ` (${(payload.issues as Array<{ path?: string; message?: string }>).map((i) => `${i.path || "input"}: ${i.message}`).join("; ")})`
        : "";
      throw new ScoutCliError(
        String(payload.message ?? payload.detail ?? payload.error ?? `Broker returned HTTP ${error.status}`) + issues,
      );
    }
    throw error;
  }
}

export async function runRoomCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    context.output.writeText(ROOM_HELP);
    return;
  }

  if (subcommand === "convene") {
    const parsed = await parseOperationCliArgs(ROOMS_CONVENE_OPERATION, rest);
    if (parsed.help) {
      context.output.writeText(renderOperationHelp(ROOMS_CONVENE_OPERATION));
      return;
    }
    const result = await invokeOperationViaBroker<RoomsConveneOutput>(
      ROOMS_CONVENE_OPERATION,
      { ...parsed.input, createdByActorId: await resolveCommandSenderId(parsed.input.createdByActorId, context.cwd, context.env) },
      brokerOperationRequest,
    );
    context.output.writeValue(result, (value) => formatConveneRecord(value.convene, value.joinUrl));
    return;
  }

  if (subcommand === "status") {
    const parsed = await parseOperationCliArgs(ROOMS_CONVENE_STATUS_OPERATION, rest);
    if (parsed.help) {
      context.output.writeText(renderOperationHelp(ROOMS_CONVENE_STATUS_OPERATION));
      return;
    }
    const result = await invokeOperationViaBroker<RoomsConveneStatusOutput>(
      ROOMS_CONVENE_STATUS_OPERATION,
      parsed.input,
      brokerOperationRequest,
    );
    context.output.writeValue(result, (value) => {
      if (value.convene) return formatConveneRecord(value.convene);
      const list = value.convenes ?? [];
      if (list.length === 0) return "No convened rooms recorded.";
      return list
        .map((item) => `${item.id}  ${item.state.padEnd(9)}  ${item.venue.padEnd(12)}  ${item.summary.joined}/${item.summary.total}  ${item.title}`)
        .join("\n");
    });
    return;
  }

  if (subcommand === "read") {
    const parsed = await parseOperationCliArgs(ROOMS_READ_OPERATION, rest);
    if (parsed.help) {
      context.output.writeText(renderOperationHelp(ROOMS_READ_OPERATION));
      return;
    }
    const result = await invokeOperationViaBroker<RoomsReadOutput>(
      ROOMS_READ_OPERATION,
      parsed.input,
      brokerOperationRequest,
    );
    context.output.writeValue(result, (value) => {
      const header = `#${value.title ?? value.channelId} (${value.channelId}) — ${value.messages.length} message(s)`;
      if (value.messages.length === 0) return `${header}\nNo messages yet.`;
      const lines = [header, ""];
      for (const msg of value.messages) {
        const who = msg.actorName ?? msg.actorId;
        const replyTag = msg.replyToMessageId ? ` ↳ ${msg.replyToMessageId}` : "";
        lines.push(`${new Date(msg.createdAt).toISOString().slice(0, 16).replace("T", " ")}Z  ${who}  [${msg.id}]${replyTag}`);
        lines.push(`  ${(msg.body ?? "").replace(/\n/g, "\n  ")}`, "");
      }
      return lines.join("\n").trimEnd();
    });
    return;
  }

  if (subcommand === "say") {
    const parsed = await parseOperationCliArgs(ROOMS_SAY_OPERATION, rest);
    if (parsed.help) {
      context.output.writeText(renderOperationHelp(ROOMS_SAY_OPERATION));
      return;
    }
    const result = await invokeOperationViaBroker<RoomsSayOutput>(
      ROOMS_SAY_OPERATION,
      { ...parsed.input, actorId: await resolveCommandSenderId(parsed.input.actorId, context.cwd, context.env) },
      brokerOperationRequest,
    );
    context.output.writeValue(
      result,
      (value) => `Posted ${value.messageId} in ${value.channelId} as ${value.actorId}.`,
    );
    return;
  }

  throw new ScoutCliError(`Unknown room subcommand "${subcommand}". Use \`scout room --help\`.`);
}
