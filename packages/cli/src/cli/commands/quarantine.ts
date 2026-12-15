import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

type QuarantineMetadata = {
  id: string;
  kind: string;
  reason: string;
  status: "open" | "acknowledged" | "deferred" | "resolved";
  bytes: number;
  scope: { sessionIds: string[] };
  sessionId?: string | null;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
};

type QuarantineSummary = {
  openCount: number;
  acknowledgedCount: number;
  deferredCount?: number;
  resolvedCount?: number;
  samples: QuarantineMetadata[];
};

type QuarantineOptions = {
  command: "list" | "show" | "acknowledge" | "defer" | "retry";
  id?: string;
  sessionId?: string;
  status: "open" | "acknowledged" | "deferred" | "resolved";
  limit: number;
  json: boolean;
  help: boolean;
};

export type QuarantineList = {
  status: QuarantineSummary;
  records: QuarantineMetadata[];
  retired?: boolean;
  message?: string;
};

const QUARANTINE_RETIRED_MESSAGE =
  "The legacy projection quarantine ledger has been retired; Spine is now the broker's primary store.";

export function renderQuarantineCommandHelp(): string {
  return [
    "Usage:",
    "  scout quarantine [list] [--session <id>] [--status open|acknowledged|deferred|resolved] [--limit 1..100] [--json]",
    "  scout quarantine show <id> [--json]",
    "  scout quarantine acknowledge <id> [--json]",
    "  scout quarantine defer <id> [--json]",
    "  scout quarantine retry <id> [--json]",
    "",
    QUARANTINE_RETIRED_MESSAGE,
    "List reports 0 open records without hitting retired broker quarantine routes and never retries work.",
  ].join("\n");
}

export function parseQuarantineCommandOptions(args: string[]): QuarantineOptions {
  const result: QuarantineOptions = { command: "list", status: "open", limit: 50, json: false, help: false };
  if (args.some(value => value === "--help" || value === "-h" || value === "help")) return { ...result, help: true };
  const positional: string[] = [];
  let listFlags = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--json") { result.json = true; continue; }
    if (arg.startsWith("--")) {
      const separator = arg.indexOf("=");
      const flag = separator < 0 ? arg : arg.slice(0, separator);
      if (!["--session", "--status", "--limit"].includes(flag)) throw new ScoutCliError(`Unknown quarantine option: ${flag}`);
      const value = separator < 0 ? args[++index] : arg.slice(separator + 1);
      if (!value?.trim() || value.startsWith("--")) throw new ScoutCliError(`${flag} requires a value`);
      listFlags = true;
      if (flag === "--session") result.sessionId = value;
      if (flag === "--status") {
        if (!["open", "acknowledged", "deferred", "resolved"].includes(value)) throw new ScoutCliError("--status must be open, acknowledged, deferred, or resolved");
        result.status = value as QuarantineOptions["status"];
      }
      if (flag === "--limit") {
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) throw new ScoutCliError("--limit must be an integer from 1 to 100");
        result.limit = Number(value);
      }
    } else positional.push(arg);
  }
  if (positional.length) {
    const command = positional[0];
    if (command !== "list" && command !== "show" && command !== "acknowledge" && command !== "defer" && command !== "retry") throw new ScoutCliError(`Unknown quarantine command: ${command}`);
    result.command = command;
  }
  if (result.command === "list") {
    if (positional.length > 1) throw new ScoutCliError("quarantine list does not take a record id");
  } else {
    if (positional.length !== 2 || !positional[1]?.trim()) throw new ScoutCliError(`quarantine ${result.command} requires one record id`);
    if (listFlags) throw new ScoutCliError("--session, --status and --limit apply only to quarantine list");
    result.id = positional[1];
  }
  return result;
}

export async function readQuarantine(_context: ScoutCommandContext): Promise<QuarantineList> {
  return {
    status: { openCount: 0, acknowledgedCount: 0, deferredCount: 0, resolvedCount: 0, samples: [] },
    records: [],
    retired: true,
    message: QUARANTINE_RETIRED_MESSAGE,
  };
}

export async function runQuarantineCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const options = parseQuarantineCommandOptions(args);
  if (options.help) { context.output.writeText(renderQuarantineCommandHelp()); return; }
  if (options.command !== "list") {
    throw new ScoutCliError(QUARANTINE_RETIRED_MESSAGE);
  }
  const result = await readQuarantine(context);
  if (options.json) { context.output.writeText(JSON.stringify(result, null, 2)); return; }
  context.output.writeValue(result, value => [
    `Quarantine: ${value.status.openCount} open, ${value.status.acknowledgedCount} acknowledged, ${value.status.deferredCount ?? 0} deferred, ${value.status.resolvedCount ?? 0} resolved`,
    value.message ?? QUARANTINE_RETIRED_MESSAGE,
  ].join("\n"));
}
