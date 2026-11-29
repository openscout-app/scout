import {
  ROOMS_CONVENE_OPERATION,
  ROOMS_CONVENE_STATUS_OPERATION,
  type RoomConveneRecord,
  type RoomsConveneOutput,
  type RoomsConveneStatusOutput,
} from "@openscout/runtime/operations";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import {
  invokeOperationViaBroker,
  parseOperationCliArgs,
  renderOperationHelp,
} from "../operation-cli.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/service.ts";

export const ROOM_HELP = [
  "Scout Room — create or attach to a room and summon tracked participants.",
  "",
  "Usage:",
  "  scout room convene <title> --participant <target> [--participant <target> ...] [options]",
  "  scout room status [convene-id] [options]",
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
  "Run `scout room convene --help` or `scout room status --help` for generated flag details.",
].join("\n");

function formatConveneRecord(record: RoomConveneRecord, joinUrl?: string | null): string {
  const lines: string[] = [
    `Room "${record.title}" (${record.id}) — ${record.state} [${record.venue}]`,
    `Channel:      ${record.channelId}`,
    ...(record.roomUrl ? [`Room URL:     ${record.roomUrl}`] : []),
    ...(record.routeOrigin ? [`Route:        ${record.routeOrigin} (${record.routeSource})`] : []),
    ...(joinUrl ? [`Join URL:     ${joinUrl}`] : []),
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

/**
 * The runtime's request path, like every other command: its local socket for the local runtime, its URL only
 * when no socket serves it. A plain fetch of an https runtime URL fails on the host's self-signed certificate.
 */
async function brokerOperationRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? "GET") as "GET" | "POST" | "PATCH" | "DELETE";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
  const baseUrl = resolveScoutBrokerUrl();
  try {
    return await requestScoutBrokerJson<T>(baseUrl, path, {
      method,
      ...(body === undefined ? {} : { body }),
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError)) throw error;
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(error.body) as Record<string, unknown>; } catch { /* not JSON */ }
    const issues = Array.isArray(payload.issues)
      ? ` (${(payload.issues as Array<{ path?: string; message?: string }>).map((i) => `${i.path || "input"}: ${i.message}`).join("; ")})`
      : "";
    throw new ScoutCliError(
      String(payload.message ?? payload.detail ?? payload.error ?? `Runtime returned HTTP ${error.status}`) + issues,
    );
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
      parsed.input,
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

  throw new ScoutCliError(`Unknown room subcommand "${subcommand}". Use \`scout room --help\`.`);
}
