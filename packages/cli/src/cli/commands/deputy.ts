import { parseArgs } from "node:util";
import { DeputyRequestSchema } from "@openscout/protocol";
import { isLocalBrokerOrigin, requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl, resolveOpenScoutHomeForEnv } from "@openscout/runtime/config";
import {
  DEPUTY_LEDGER_KINDS, DEPUTY_LEDGER_MAX_LIMIT, DeputyAckSchema, DeputyEvaluator,
  type DeputyLeaseList, type DeputyLedgerEntry,
} from "@openscout/runtime/storage";
import { stripTerminalControls } from "../../lib/ui/terminal/plain.ts";
import { scoutBuiltinValueFlags } from "../command-help.ts";
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const HELP = [
  "Usage:",
  "  scout deputy preview --effect <effect> --scope <scope> [--effects <e1,e2>] [--json]",
  "  scout deputy leases [--json]",
  "  scout deputy ledger [--kind permission_deputy|default_action] [--unreviewed] [--limit <n>] [--json]",
  "  scout deputy ack <id> [--note <text>] [--json]",
  "",
  "Preview checks an exact scope against the host's $OPENSCOUT_HOME/deputy.json.",
  "It never runs an action, changes policy or logs an evaluation. Only the operator writes rules.",
  "Example: scout deputy preview --effect snooze_notice --scope notice:progress --effects notification.state",
  "",
  "Use leases to see active, pending and expired rules, plus invalid rules by array index.",
  "Decided without you: ledger lists the newest decisions first. Ledger and ack require",
  "local operator access to the runtime. Ack keeps the first review and note; it grants nothing.",
].join("\n");

function timestamp(ms: number): string {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(ms);
}

function renderLeases({ leases, invalid }: DeputyLeaseList): string {
  const lines = leases.map(rule => {
    const state = rule.expired ? "expired" : rule.pending ? `pending startsAt=${timestamp(rule.createdAt)}` : "active";
    const left = rule.expired ? "" : ` (${Math.ceil(rule.remainingMs / 1000)}s remaining)`;
    return `${rule.id}  ${state}  ${rule.effect}  ${rule.scope}  tier=${rule.tier}  dryRunOnly=${rule.dryRunOnly}`
      + `  fireCount=${rule.fireCount}  undoCount=${rule.undoCount}  expiresAt=${timestamp(rule.expiresAt)}${left}`;
  });
  for (const { index, reason } of invalid) lines.push(`Skipped invalid rules[${index}]: ${reason.replaceAll("\n", " ")}`);
  return stripTerminalControls(lines.join("\n") || "No deputy leases configured.");
}

function renderEntry(entry: DeputyLedgerEntry): string {
  const review = entry.reviewedAt === undefined ? "unreviewed"
    : `reviewed by ${entry.reviewedBy} at ${timestamp(entry.reviewedAt)}${entry.reviewNote ? ": " + entry.reviewNote : ""}`;
  return stripTerminalControls(`${entry.id}  ${timestamp(entry.at)}  ${entry.kind}  ${entry.actorId} → ${entry.subjectId}: ${entry.decision}  ${review}`).replaceAll("\n", " ");
}

// Keep reads and reviews on the same operator-attributed runtime. Never fall
// back to appending as the operator from an unauthenticated CLI process.
async function ledgerRequest<T>(env: NodeJS.ProcessEnv, suffix: string, body?: { note?: string }): Promise<T> {
  const url = env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  if (!URL.canParse(url) || !isLocalBrokerOrigin(new URL(url))) throw new ScoutCliError("The deputy ledger requires a local runtime.");
  try {
    return await requestScoutBrokerJson<T>(url, `/v1/deputy/ledger${suffix}`, {
      env, socketPath: env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      method: body ? "POST" : "GET", body, signal: AbortSignal.timeout(15_000), redirect: "error",
    });
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && (error.status === 401 || error.status === 403)) {
      throw new ScoutCliError("The deputy ledger requires verified local operator access.");
    }
    if (error instanceof ScoutBrokerHttpError && error.status === 404) {
      throw new ScoutCliError(body ? "No such deputy ledger entry or ledger unavailable." : "Deputy ledger unavailable.");
    }
    throw new ScoutCliError("Could not access the deputy ledger. Check the local runtime with scout doctor.", { cause: error });
  }
}

export async function runDeputyCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const [command, ...rest] = args;
  // parseArgs requires the equals form for values beginning with a dash.
  // Preserve a literal help flag as data, including after the option terminator.
  const valueFlags = scoutBuiltinValueFlags(["deputy", command]);
  for (let i = 0; i < rest.length && rest[i] !== "--"; i++) {
    if (!valueFlags.has(rest[i]!)) continue;
    if (rest[i + 1] === "--help" || rest[i + 1] === "-h") {
      rest.splice(i, 2, `${rest[i]}=${rest[i + 1]}`);
    } else if (rest[i + 1] !== "--") i++;
  }
  if (!command || command === "help" || hasHelpFlagBeforeSeparator([command, ...rest])) {
    context.output.writeText(HELP);
    return;
  }
  if (command === "preview" || command === "leases") {
    const evaluator = new DeputyEvaluator({ home: resolveOpenScoutHomeForEnv(context.env) });
    if (command === "leases") {
      if (rest.length) throw new ScoutCliError("scout deputy leases takes no arguments");
      context.output.writeValue(evaluator.listLeases(), renderLeases);
      return;
    }
    const { values, tokens } = parseArgs({ args: rest, tokens: true, options: {
      effect: { type: "string" }, scope: { type: "string" }, effects: { type: "string" },
    } });
    // A repeated flag must not silently discard a declared effect.
    const names = tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
    if (new Set(names).size !== names.length) throw new ScoutCliError("Specify each deputy preview flag only once.");
    const request = DeputyRequestSchema.safeParse({
      effect: values.effect, scope: values.scope, effects: values.effects?.split(",").map(value => value.trim()),
    });
    if (!request.success) throw new ScoutCliError("Expected --effect and --scope, with up to 16 comma-separated effects in --effects.");
    context.output.writeValue(evaluator.preview(request.data), result =>
      stripTerminalControls(`${result.verdict}  tier=${result.tier}  ${result.reason}`));
    return;
  }
  if (command === "ledger") {
    const { values } = parseArgs({ args: rest, options: {
      kind: { type: "string" }, unreviewed: { type: "boolean" }, limit: { type: "string" },
    } });
    const query = new URLSearchParams();
    if (values.kind !== undefined) {
      if (!DEPUTY_LEDGER_KINDS.some(kind => kind === values.kind)) throw new ScoutCliError("--kind must be permission_deputy or default_action");
      query.set("kind", values.kind);
    }
    if (values.unreviewed) query.set("unreviewed", "true");
    if (values.limit !== undefined) {
      if (!/^\d+$/.test(values.limit) || Number(values.limit) < 1 || Number(values.limit) > DEPUTY_LEDGER_MAX_LIMIT) {
        throw new ScoutCliError(`--limit must be an integer from 1 to ${DEPUTY_LEDGER_MAX_LIMIT}`);
      }
      query.set("limit", values.limit);
    }
    const result = await ledgerRequest<{ entries: DeputyLedgerEntry[] }>(context.env, query.size ? `?${query}` : "");
    context.output.writeValue(result, ({ entries }) => entries.length
      ? ["Decided without you", ...entries.map(renderEntry)].join("\n") : "No matching deputy decisions.");
    return;
  }
  if (command === "ack") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { note: { type: "string" } } });
    const [id] = positionals;
    if (positionals.length !== 1 || !id?.trim() || id === "." || id === "..") throw new ScoutCliError("scout deputy ack requires one ledger id");
    const body = DeputyAckSchema.safeParse(values);
    if (!body.success) throw new ScoutCliError("--note must contain 1 to 1024 printable characters");
    const result = await ledgerRequest<{ ok: true; entry: DeputyLedgerEntry }>(context.env, `/${encodeURIComponent(id)}/ack`, body.data);
    if (body.data.note && result.entry.reviewNote !== body.data.note) {
      context.stderr("The entry was acknowledged, but this note was not saved. The first review is kept.");
    }
    context.output.writeValue(result, ({ entry }) => renderEntry(entry));
    return;
  }
  throw new ScoutCliError("Unknown deputy command. See scout deputy --help.");
}
