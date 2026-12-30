import {
  requestScoutBrokerJson,
  resolveLocalBrokerSocketPathForBaseUrl,
} from "@openscout/runtime/broker-api";
import type { ExecuteCatalog, ExecuteResult } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { resolveScoutSenderId } from "../../lib/core/broker/sender.ts";

export function renderExecuteCommandHelp(): string {
  return [
    "Usage: scout execute                                  List the operations execute can run",
    "       scout execute <op> [key=value ...] [options]  Run one",
    "       scout execute <op> '<json>' | -               Args as a JSON object, or - to read it from stdin",
    "       scout execute <op> --help                     Show one operation's arguments",
    "",
    "execute is Scout's one action verb. Reads go through `query`; actions run here.",
    "",
    "  --dry-run          Show the change without making it",
    "  --request-id <id>  Make a retry safe: the same id and args return the first outcome",
    "  --as <agent>       Run as this agent id",
    "  --json             Emit machine-readable JSON",
    "",
    "Example:",
    "  scout execute profiles.add id=review-bot runtime=claude/opus/high --dry-run",
  ].join("\n");
}

export interface ScoutExecuteCommandOptions {
  op?: string;
  args?: Record<string, unknown>;
  readArgsFromStdin: boolean;
  dryRun: boolean;
  requestId?: string;
  as?: string;
  help: boolean;
}

function flagValue(args: string[], index: number, token: string, flag: string): { value: string; next: number } {
  const raw = token === flag ? args[index + 1] : token.slice(flag.length + 1);
  const value = raw?.trim() ?? "";
  if (!value || (token === flag && value.startsWith("--"))) throw new ScoutCliError(`missing value for ${flag}`);
  return { value, next: token === flag ? index + 1 : index };
}

function parseKeyValue(token: string): [string, unknown] {
  const eq = token.indexOf("=");
  const key = token.slice(0, eq).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) throw new ScoutCliError(`invalid argument "${token}"; use key=value`);
  const raw = token.slice(eq + 1);
  // `replace=true` and `limit=5` mean what they look like; anything else stays text.
  if (raw === "true" || raw === "false" || raw === "null" || /^-?\d+(?:\.\d+)?$/u.test(raw)) return [key, JSON.parse(raw)];
  return [key, raw];
}

export function parseExecuteCommandOptions(args: string[]): ScoutExecuteCommandOptions {
  const options: ScoutExecuteCommandOptions = { readArgsFromStdin: false, dryRun: false, help: false };
  let pairs: Record<string, unknown> | undefined;
  let json: Record<string, unknown> | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--") break;
    if (token === "--help" || token === "-h") { options.help = true; continue; }
    if (token === "--dry-run") { options.dryRun = true; continue; }
    if (token === "--request-id" || token.startsWith("--request-id=")) {
      if (options.requestId !== undefined) throw new ScoutCliError("--request-id may appear only once");
      const { value, next } = flagValue(args, i, token, "--request-id");
      options.requestId = value; i = next; continue;
    }
    if (token === "--as" || token.startsWith("--as=")) {
      if (options.as !== undefined) throw new ScoutCliError("--as may appear only once");
      const { value, next } = flagValue(args, i, token, "--as");
      options.as = value; i = next; continue;
    }
    if (token.startsWith("--")) throw new ScoutCliError(`unknown option ${token}; see scout execute --help`);
    if (options.op === undefined) { options.op = token.trim(); continue; }
    if (token === "-") { options.readArgsFromStdin = true; continue; }
    if (token.trimStart().startsWith("{")) {
      if (json) throw new ScoutCliError("pass one JSON args object");
      json = parseJsonArgs(token);
      continue;
    }
    if (token.includes("=")) {
      const [key, value] = parseKeyValue(token);
      (pairs ??= {})[key] = value;
      continue;
    }
    throw new ScoutCliError(`unexpected argument "${token}"; use key=value or a JSON object`);
  }
  if ([json, pairs, options.readArgsFromStdin ? {} : undefined].filter(Boolean).length > 1) {
    throw new ScoutCliError("pass args one way: key=value pairs, a JSON object, or - for stdin");
  }
  const parsed = json ?? pairs;
  if (parsed) options.args = parsed;
  return options;
}

function parseJsonArgs(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ScoutCliError(`args are not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ScoutCliError("args must be a JSON object");
  return value as Record<string, unknown>;
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

type ExecuteErrorBody = { ok: false; error: string; message?: string; field?: string };

function isExecuteErrorBody(value: unknown): value is ExecuteErrorBody {
  return Boolean(value && typeof value === "object" && (value as { ok?: unknown }).ok === false
    && typeof (value as { error?: unknown }).error === "string");
}

export function renderExecuteCatalogText(catalog: ExecuteCatalog): string {
  if (catalog.operations.length === 0) return "No execute operations are registered.";
  const width = Math.max(...catalog.operations.map((entry) => entry.op.length));
  return [
    "Operations (scout execute <op> --help for arguments):",
    ...catalog.operations.map((entry) =>
      `  ${entry.op.padEnd(width)}  ${entry.summary}${entry.access === "operator" ? " [operator]" : ""}`),
  ].join("\n");
}

export function renderExecuteOperationHelp(entry: ExecuteCatalog["operations"][number]): string {
  const schema = entry.args as { properties?: Record<string, { type?: unknown; description?: string }>; required?: string[] };
  const required = new Set(schema.required ?? []);
  const lines = [`scout execute ${entry.op}`, "", entry.summary, "", "Arguments:"];
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const type = typeof property.type === "string" ? property.type : "value";
    lines.push(`  ${name}=<${type}>${required.has(name) ? "" : " (optional)"}${property.description ? `  ${property.description}` : ""}`);
  }
  if (!Object.keys(schema.properties ?? {}).length) lines.push("  none");
  return lines.join("\n");
}

function renderExecuteResultText(result: ExecuteResult): string {
  const body = result.dryRun ? result.preview : result.result;
  const head = result.dryRun ? `${result.op} (dry run, nothing changed)` : `${result.op} done`;
  return `${head}\n${JSON.stringify(body, null, 2)}`;
}

export async function runExecuteCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: {
    resolveBrokerUrl?: () => string;
    request?: <T>(brokerUrl: string, path: string, options: { method: "GET" | "POST"; body?: unknown; acceptErrorJson?: (value: unknown) => value is T }) => Promise<T>;
    readStdin?: () => Promise<string>;
  } = {},
): Promise<void> {
  const options = parseExecuteCommandOptions(args);
  if (options.help && !options.op) {
    context.output.writeText(renderExecuteCommandHelp());
    return;
  }
  const brokerUrl = (deps.resolveBrokerUrl ?? resolveScoutBrokerUrl)();
  const request = deps.request ?? (<T>(url: string, path: string, init: { method: "GET" | "POST"; body?: unknown; acceptErrorJson?: (value: unknown) => value is T }) =>
    requestScoutBrokerJson<T>(url, path, { ...init, socketPath: resolveLocalBrokerSocketPathForBaseUrl(url, context.env) }));

  if (!options.op || options.help) {
    const catalog = await request<ExecuteCatalog>(brokerUrl, "/v1/execute", { method: "GET" });
    if (!options.op) {
      context.output.writeValue(catalog, renderExecuteCatalogText);
      return;
    }
    const entry = catalog.operations.find((candidate) => candidate.op === options.op);
    if (!entry) throw new ScoutCliError(`unknown execute operation "${options.op}"; run scout execute to list them`);
    context.output.writeValue(entry, renderExecuteOperationHelp);
    return;
  }

  const executeArgs = options.readArgsFromStdin
    ? parseJsonArgs(await (deps.readStdin ?? readStdinText)())
    : options.args ?? {};
  let sender = options.as;
  if (options.op.startsWith("handoff.")) {
    const { workSenderHint } = await import("../../lib/core/broker/work-sender.ts");
    sender = await workSenderHint(brokerUrl, context.env, sender);
  }
  const requesterId = await resolveScoutSenderId(sender, defaultScoutContextDirectory(context), context.env);
  const result = await request<ExecuteResult | ExecuteErrorBody>(brokerUrl, "/v1/execute", {
    method: "POST",
    body: {
      op: options.op,
      args: executeArgs,
      ...(options.dryRun ? { dryRun: true } : {}),
      ...(options.requestId ? { requestId: options.requestId } : {}),
      requesterId,
    },
    acceptErrorJson: isExecuteErrorBody,
  });
  if (isExecuteErrorBody(result)) {
    throw new ScoutCliError(`execute ${options.op}: ${result.message ?? result.error}${result.field ? ` (${result.field})` : ""}`);
  }
  context.output.writeValue(result, renderExecuteResultText);
}
