import { dirname, join, resolve } from "node:path";

import type { MemoryProposal } from "@openscout/protocol";
import {
  MEMORY_ENTRIES_DIRNAME,
  MemoryStore,
  MemoryValidationError,
  hasMemoryAgentContext,
  isMemoryScope,
  listPendingMemoryProposals,
  memoryEntryRevision,
  migrateLegacyMemorySqlite,
  readMemoryProposalCandidates,
  runSupervisedDream,
  type MemoryEntry,
  type MemoryStoreOptions,
  type MemorySearchHit,
  type MemoryTrust,
} from "@openscout/runtime/memory";

import { fetchLocalFleetMemoryRadar, localMemoryRadar, renderMemoryRadar, validateRadarOptions } from "../../lib/core/memory-radar.ts";
import { memoryAgentWriter } from "../../lib/core/memory-writer.ts";
import { resolveExplicitSessionId } from "../../lib/session-env.ts";
import { printable } from "../../lib/core/printable.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { isOperatorTerminal } from "../operator-terminal-attribution.ts";

const HELP_FLAGS = new Set(["help", "--help", "-h"]);
const VALUE_FLAGS = new Set(["--scope", "--title", "--body", "--tags", "--source", "--trust", "--ttl-hours", "--limit", "--max-bytes", "--dir"]);
const BOOLEAN_FLAGS = new Set(["--pinned", "--include-superseded", "--json"]);

const RADAR_VALUES = new Set(["--scope", "--since", "--max-headers", "--max-bytes", "--timeout"]);
const RADAR_BOOLEANS = new Set(["--fleet", "--json"]);

export function renderMemoryCommandHelp(): string {
  return [
    "Usage:",
    "  scout memory put --scope <scope> --title <t> --body <b> [--tags a,b] [--pinned] [--source <ref>] [--trust explicit|receipt|inferred] [--ttl-hours <n>]",
    "  scout memory search <query> [--scope <scope>] [--limit <n>] [--include-superseded]",
    "  scout memory list [--scope <scope>] [--pinned] [--include-superseded]",
    "  scout memory get <id>",
    "  scout memory history [--scope <scope>] [--id <entry-id>] [--limit <n>]",
    "  scout memory undo <mutation-id> [--if-revision <hash>]",
    "  scout memory redact <mutation-id> (direct operator terminal only)",
    "  scout memory policy --scope <scope> [--freeze | --unfreeze]",
    "  scout memory supersede <oldId> --title <t> --body <b> [--source <ref>] [--pinned] [--if-revision <hash>]",
    "  scout memory forget <id> [--if-revision <hash>]",
    "  scout memory hot-block [--scope <scope>]... [--max-bytes <n>]",
    "  scout memory radar --scope <scope> [--fleet] [--since <cursor>] [--max-headers <n>] [--max-bytes <n>] [--timeout <ms>] [--json]",
    "  scout memory sync [--dir <path>]",
    "  scout memory migrate [--dry-run | --apply] [--json]",
    "  scout memory rebuild [--json]",
    "  scout memory dream --scope <scope> [--days <n>] [--max <n>] [--from <path>] [--dry-run | --write] [--json]",
    "  scout memory proposals [--scope <scope>] [--json]",
    "",
    "Scopes: operator, project:<slug>, role:<name>, repo:<slug>, repo:<owner>/<name>, workspace:<slug>, room:<slug>.",
    "radar reads local headers. --fleet queries enrolled hosts for repo:*, workspace:*, role:* or room:* only.",
    "--since is an exclusive updatedAt watermark in milliseconds. --timeout sets the fleet wait (1–5000 ms).",
    "History holds up to 1024 undo snapshots for at most 90 days. Redact removes a snapshot, not the Markdown.",
    "Use --sensitive or --no-undo on put, supersede or forget to skip recovery. Never put secrets in memory.",
    "Pass the revision from get to --if-revision to refuse changes since your read.",
    "policy shows agent writes. Only a direct operator terminal may change policy or write while frozen.",
    "MCP, harness sessions and non-terminal calls count as agents. Live broker turns include verified flight ids.",
    "Supersede replaces an entry; forget hides it. Every subcommand takes --json.",
    "",
    "Memory lives in Markdown under $OPENSCOUT_HOME/memory/entries/.",
    "migrate previews legacy memory.sqlite rows by default. --apply exports missing",
    "files and keeps the database as a backup. Run the preview before opening the",
    "store with other commands, which can migrate automatically on first use.",
    "rebuild indexes the files in $OPENSCOUT_HOME/cache/memory/index.sqlite.",
    "sync writes a separate Markdown summary per scope.",
    "",
    "dream previews up to 7 proposals from recent clues and memory (default 7 days,",
    "range 1–90). --from uses a JSON batch, array or single proposal instead.",
    "For 14 days, dream skips matching forgotten or superseded notes in this scope.",
    "--write queues proposals for operator review. It never applies them.",
    "proposals lists pending items. Both commands accept repo, workspace, role",
    "and room scopes only.",
    "",
    "Examples:",
    "  scout memory put --scope operator --title \"Prefers bun\" --body \"Use bun, not npm.\" --pinned",
    "  scout memory search \"release steps\" --scope project:scout",
    "  scout memory hot-block --scope operator --scope role:reviewer",
  ].join("\n");
}

type ParsedArgs = {
  positionals: string[];
  values: Map<string, string[]>;
  booleans: Set<string>;
};

function parseArgs(args: string[], values = VALUE_FLAGS, booleans = BOOLEAN_FLAGS): ParsedArgs {
  const parsed: ParsedArgs = { positionals: [], values: new Map(), booleans: new Set() };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("--")) {
      parsed.positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    if (booleans.has(name)) {
      if (equals > 0) throw new ScoutCliError(`${name} does not take a value`);
      parsed.booleans.add(name);
      continue;
    }
    if (!values.has(name)) throw new ScoutCliError(`unknown flag for scout memory: ${name}`);
    let value: string | undefined;
    if (equals > 0) {
      value = arg.slice(equals + 1);
    } else {
      value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new ScoutCliError(`${name} requires a value`);
      index++;
    }
    parsed.values.set(name, [...(parsed.values.get(name) ?? []), value]);
  }
  return parsed;
}

function one(parsed: ParsedArgs, name: string): string | undefined {
  const values = parsed.values.get(name);
  if (!values) return undefined;
  if (values.length > 1) throw new ScoutCliError(`${name} may be given once`);
  return values[0];
}

function required(parsed: ParsedArgs, name: string, usage: string): string {
  const value = one(parsed, name);
  if (value === undefined || value.trim() === "") throw new ScoutCliError(`${usage} requires ${name}`);
  return value;
}

function positiveInt(parsed: ParsedArgs, name: string): number | undefined {
  const raw = one(parsed, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1) throw new ScoutCliError(`${name} must be a positive integer`);
  return value;
}

function tagsOf(parsed: ParsedArgs): string[] | undefined {
  const raw = parsed.values.get("--tags");
  if (!raw) return undefined;
  return raw.flatMap((value) => value.split(",")).map((tag) => tag.trim()).filter(Boolean);
}

function scopesOf(parsed: ParsedArgs): string[] {
  return (parsed.values.get("--scope") ?? []).flatMap((value) => value.split(","));
}

function onePositional(parsed: ParsedArgs, usage: string): string {
  if (parsed.positionals.length !== 1) throw new ScoutCliError(`usage: ${usage}`);
  return parsed.positionals[0]!;
}

function noPositionals(parsed: ParsedArgs, usage: string): void {
  if (parsed.positionals.length > 0) throw new ScoutCliError(`usage: ${usage}`);
}

function renderEntry(entry: MemoryEntry): string {
  const state = entry.forgottenAt !== null
    ? `forgotten ${new Date(entry.forgottenAt).toISOString()}`
    : entry.supersededBy
    ? `superseded by ${entry.supersededBy}`
    : "active";
  return [
    `${entry.id}  ${entry.scope}${entry.pinned ? "  pinned" : ""}`,
    `  ${entry.title}`,
    `  trust ${entry.trust} · verified ${new Date(entry.verifiedAt).toISOString()} · ${state}`
      + (entry.sourceRef ? ` · source ${entry.sourceRef}` : "")
      + (entry.tags.length ? ` · tags ${entry.tags.join(",")}` : "")
      + (entry.ttlAt !== null ? ` · expires ${new Date(entry.ttlAt).toISOString()}` : ""),
  ].join("\n");
}

function renderFull(entry: MemoryEntry & { revision: string }): string {
  const writers = Object.entries(entry.writers ?? {}).map(([action, writer]) =>
    `${action}: ${writer.kind === "flight" ? printable(writer.agentId + " / " + writer.flightId) : writer.kind}`);
  return `${renderEntry(entry)}\n  writers ${writers.join(" · ") || "unknown"}\n  revision ${entry.revision}\n\n${entry.body}`;
}

function renderList(entries: MemoryEntry[] | MemorySearchHit[], empty: string): string {
  return entries.length ? entries.map(renderEntry).join("\n\n") : empty;
}

function directOperator({ env, isTty }: ScoutCommandContext): boolean {
  return !resolveExplicitSessionId(env)
    && !hasMemoryAgentContext(env)
    && isOperatorTerminal({ env, stdinIsTty: Boolean(process.stdin.isTTY), stdoutIsTty: isTty });
}

async function withStore<T>(
  context: ScoutCommandContext,
  run: (store: MemoryStore) => T,
  options: Pick<MemoryStoreOptions, "autoMigrateLegacy" | "ephemeralIndex"> & { mutation?: boolean } = {},
): Promise<T> {
  let store: MemoryStore | undefined;
  try {
    const { mutation, ...settings } = options;
    const writer = !mutation ? undefined : directOperator(context) ? { kind: "operator" as const } : await memoryAgentWriter(context.env);
    store = new MemoryStore({ env: context.env, writer, ...settings });
    return run(store);
  } catch (error) {
    if (error instanceof MemoryValidationError) throw new ScoutCliError(error.message);
    throw error;
  } finally {
    store?.close();
  }
}

function renderProposals(items: MemoryProposal[], skipped: number): string {
  return [
    `${items.length} proposal${items.length === 1 ? "" : "s"}, ${skipped} skipped.`,
    ...items.map((p) => {
      const expires = new Date(p.expiresAt).toJSON() ?? String(p.expiresAt);
      return `  ${printable(p.id)}  ${p.kind}  ${p.scope}  ${printable(p.title)}  evidence: ${p.evidence.length}  expires: ${expires}`;
    }),
  ].join("\n");
}

function runProposalCommand(context: ScoutCommandContext, command: "dream" | "proposals", args: string[]) {
  const usage = `scout memory ${command}`;
  const parsed = command === "dream"
    ? parseArgs(args, new Set(["--scope", "--from", "--days", "--max"]), new Set(["--write", "--dry-run", "--json"]))
    : parseArgs(args, new Set(["--scope"]), new Set(["--json"]));
  noPositionals(parsed, usage);
  try {
    if (command === "proposals") {
      const inbox = listPendingMemoryProposals({ env: context.env, scope: one(parsed, "--scope") });
      context.output.writeValue(inbox, ({ proposals, skipped }) => renderProposals(proposals, skipped));
      return;
    }

    const write = parsed.booleans.has("--write");
    if (write && parsed.booleans.has("--dry-run")) throw new ScoutCliError("--dry-run and --write are mutually exclusive");
    const from = one(parsed, "--from");
    if (from !== undefined && !from.trim()) throw new ScoutCliError("--from requires a non-empty path");
    const result = runSupervisedDream({
      env: context.env,
      scope: required(parsed, "--scope", usage),
      windowDays: positiveInt(parsed, "--days"),
      maxProposals: positiveInt(parsed, "--max"),
      candidates: from === undefined ? undefined : readMemoryProposalCandidates(resolve(context.cwd, from)),
      dryRun: !write,
    });
    context.output.writeValue(result, ({ batch, skipped, dryRun, outputPath }) => [
      renderProposals(batch.proposals, skipped),
      dryRun ? "Dry run: nothing written. Run with --write to queue for operator review."
        : outputPath ? `Queued for operator review: ${printable(outputPath)}` : "Nothing to queue. Nothing written.",
    ].join("\n"));
  } catch (error) {
    throw new ScoutCliError(printable(error instanceof Error ? error.message : String(error)));
  }
}

export async function runMemoryCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const command = args[0] ?? "";
  if (!command || HELP_FLAGS.has(command) || args.includes("--help") || args.includes("-h")) {
    context.output.writeText(renderMemoryCommandHelp());
    return;
  }
  if (command === "dream" || command === "proposals") return runProposalCommand(context, command, args.slice(1));
  if (command === "migrate") {
    const flags = args.slice(1);
    const apply = flags.includes("--apply");
    if (flags.some((flag) => !["--apply", "--dry-run", "--json"].includes(flag)) || (apply && flags.includes("--dry-run"))) {
      throw new ScoutCliError("usage: scout memory migrate [--dry-run | --apply] [--json]");
    }

    // Opening MemoryStore would create the cache and could auto-export before the preview.
    // Match the store's directory fallback when only a cache path is configured.
    const db = context.env.OPENSCOUT_MEMORY_DB?.trim();
    const memoryDir = context.env.OPENSCOUT_MEMORY_DIR?.trim() || (db && db !== ":memory:" ? dirname(db) : undefined);
    const { items, ...report } = migrateLegacyMemorySqlite({ env: context.env, memoryDir, dryRun: !apply });
    const entriesDir = join(report.memoryDir, MEMORY_ENTRIES_DIRNAME);
    const sample = items.filter((item) => item.action === "write").slice(0, 5);
    const failures = items.filter((item) => item.action === "fail");
    const backupPath = report.found ? report.legacyPath : null;
    context.output.writeValue({ ...report, entriesDir, sample, failures, backupPath }, (value) => {
      if (!value.found) return `No legacy database at ${value.legacyPath}. Nothing to export.`;
      return [
        `${value.dryRun ? "Dry run: would export" : "Exported"} ${value.written} of ${value.total} rows to ${value.entriesDir} (${value.skipped} skipped, ${value.failed} failed).`,
        ...value.sample.map((item) => `  ${item.id}  ${item.scope}  ${item.title}`),
        ...value.failures.map(({ id, scope, reason }) => `  ${id}  ${scope}: ${reason}`),
        value.dryRun
          ? "Nothing written. Run scout memory migrate --apply to export."
          : `Legacy database kept untouched as backup: ${value.backupPath}`,
      ].join("\n");
    });
    return;
  }
  if (command === "rebuild") {
    if (args.slice(1).some((flag) => flag !== "--json")) throw new ScoutCliError("usage: scout memory rebuild [--json]");
    const result = await withStore(context, (store) => ({
      cachePath: store.path,
      ...store.rebuildIndexFromFiles(),
    }), { autoMigrateLegacy: false });
    context.output.writeValue(result, (value) => [
      `Indexed ${value.indexed} entries in ${value.cachePath} (${value.skipped.length} skipped).`,
      ...value.skipped.map(({ file, reason }) => `  ${file}: ${reason}`),
    ].join("\n"));
    return;
  }

  if (command === "policy") {
    const flags = parseArgs(args.slice(1), new Set(["--scope"]), new Set(["--freeze", "--unfreeze", "--json"]));
    const usage = "scout memory policy --scope <scope> [--freeze | --unfreeze]";
    noPositionals(flags, usage);
    const scope = required(flags, "--scope", "scout memory policy");
    const freeze = flags.booleans.has("--freeze");
    const unfreeze = flags.booleans.has("--unfreeze");
    if (freeze && unfreeze) throw new ScoutCliError(`usage: ${usage}`);
    const mutation = freeze || unfreeze;
    const policy = await withStore(context, store => mutation ? store.setAgentWrites(scope, unfreeze) : store.policy(scope),
      { mutation, autoMigrateLegacy: false });
    context.output.writeValue(policy, value => `${value.scope}: agent writes ${value.agentWrites ? "allowed" : "frozen"}`);
    return;
  }

  if (command === "radar") {
    const flags = parseArgs(args.slice(1), RADAR_VALUES, RADAR_BOOLEANS);
    noPositionals(flags, "scout memory radar --scope <scope> [--fleet]");
    const query = {
      scope: required(flags, "--scope", "scout memory radar"),
      sinceCursor: one(flags, "--since"),
      maxHeaders: positiveInt(flags, "--max-headers"),
      maxBytes: positiveInt(flags, "--max-bytes"),
      fanoutTimeoutMs: positiveInt(flags, "--timeout"),
    };
    const fleet = flags.booleans.has("--fleet");
    if (!fleet) {
      if (!isMemoryScope(query.scope)) throw new ScoutCliError("Invalid memory scope. See scout memory --help.");
      if (query.fanoutTimeoutMs !== undefined) throw new ScoutCliError("--timeout requires --fleet");
      validateRadarOptions(query);
    }
    const page = fleet
      ? await fetchLocalFleetMemoryRadar(query, { env: context.env })
      : await withStore(context, store => localMemoryRadar(query, store), { autoMigrateLegacy: false, ephemeralIndex: true });
    context.output.writeValue({ mode: fleet ? "fleet" : "local", ...page }, renderMemoryRadar);
    return;
  }

  if (command === "history") {
    const flags = parseArgs(args.slice(1), new Set(["--id", "--scope", "--limit"]), new Set(["--json"]));
    noPositionals(flags, "scout memory history");
    const mutations = await withStore(context, store => store.history({
      scope: one(flags, "--scope"), entryId: one(flags, "--id"), limit: positiveInt(flags, "--limit"),
    }), { autoMigrateLegacy: false });
    context.output.writeValue({ mutations }, value => value.mutations.map(item =>
      `${item.mutationId}  ${new Date(item.timestamp).toISOString()}  ${item.action}  ${item.scope}  ${item.entryId}  `
      + (item.writer.kind === "flight" ? printable(item.writer.agentId + "/" + item.writer.flightId) : item.writer.kind)
      + (item.undoable ? "  undoable" : `  ${item.reason}`)).join("\n") || "No memory history.");
    return;
  }
  if (command === "undo" || command === "redact") {
    const flags = parseArgs(args.slice(1), new Set(command === "undo" ? ["--if-revision"] : []), new Set(["--json"]));
    const id = onePositional(flags, `scout memory ${command} <mutation-id>`);
    const options = { mutation: true, autoMigrateLegacy: false };
    if (command === "undo") {
      const entry = await withStore(context, store => store.undo(id, one(flags, "--if-revision")), options);
      context.output.writeValue(entry, value => `Undid ${id}\n${renderEntry(value)}`);
    } else {
      const record = await withStore(context, store => store.redact(id), options);
      context.output.writeValue(record, value => `Redacted snapshot for ${value.targetMutationId}. Markdown unchanged.`);
    }
    return;
  }

  const guarded = command === "supersede" || command === "forget";
  const parsed = parseArgs(args.slice(1), guarded ? new Set([...VALUE_FLAGS, "--if-revision"]) : VALUE_FLAGS,
    guarded || command === "put" ? new Set([...BOOLEAN_FLAGS, "--sensitive", "--no-undo"]) : BOOLEAN_FLAGS);
  const sensitive = parsed.booleans.has("--sensitive") || parsed.booleans.has("--no-undo");

  switch (command) {
    case "put": {
      const usage = "scout memory put";
      noPositionals(parsed, `${usage} --scope <scope> --title <t> --body <b>`);
      const ttlHours = positiveInt(parsed, "--ttl-hours");
      const entry = await withStore(context, (store) => store.put({
        scope: required(parsed, "--scope", usage),
        sensitive,
        title: required(parsed, "--title", usage),
        body: required(parsed, "--body", usage),
        tags: tagsOf(parsed),
        pinned: parsed.booleans.has("--pinned"),
        trust: one(parsed, "--trust") as MemoryTrust | undefined,
        sourceRef: one(parsed, "--source") ?? null,
        ttlAt: ttlHours === undefined ? null : Date.now() + ttlHours * 3_600_000,
      }), { mutation: true });
      context.output.writeValue(entry, (value) => `Saved ${value.id}\n${renderEntry(value)}`);
      return;
    }
    case "search": {
      if (parsed.positionals.length === 0) throw new ScoutCliError("usage: scout memory search <query>");
      const query = parsed.positionals.join(" ");
      const scopes = scopesOf(parsed);
      const hits = await withStore(context, (store) => store.search(query, {
        scopes,
        limit: positiveInt(parsed, "--limit"),
        includeSuperseded: parsed.booleans.has("--include-superseded"),
      }));
      context.output.writeValue({ query, hits }, (value) => renderList(value.hits, `No memory matches "${query}".`));
      return;
    }
    case "list": {
      noPositionals(parsed, "scout memory list [--scope <scope>]");
      const entries = await withStore(context, (store) => store.list({
        scopes: scopesOf(parsed),
        pinned: parsed.booleans.has("--pinned"),
        includeSuperseded: parsed.booleans.has("--include-superseded"),
        limit: positiveInt(parsed, "--limit"),
      }));
      context.output.writeValue({ entries }, (value) => renderList(value.entries, "No memory entries."));
      return;
    }
    case "get": {
      const id = onePositional(parsed, "scout memory get <id>");
      const entry = await withStore(context, (store) => store.get(id));
      if (!entry) throw new ScoutCliError(`no memory entry ${id}`);
      context.output.writeValue({ ...entry, revision: memoryEntryRevision(entry) }, renderFull);
      return;
    }
    case "supersede": {
      const usage = "scout memory supersede";
      const id = onePositional(parsed, `${usage} <oldId> --title <t> --body <b>`);
      const result = await withStore(context, (store) => store.supersede(id, {
        ifRevision: one(parsed, "--if-revision"),
        sensitive,
        title: required(parsed, "--title", usage),
        body: required(parsed, "--body", usage),
        tags: tagsOf(parsed),
        ...(parsed.booleans.has("--pinned") ? { pinned: true } : {}),
        trust: one(parsed, "--trust") as MemoryTrust | undefined,
        sourceRef: one(parsed, "--source") ?? null,
      }), { mutation: true });
      context.output.writeValue(result, (value) => `Superseded ${value.superseded.id} with ${value.entry.id}\n${renderEntry(value.entry)}`);
      return;
    }
    case "forget": {
      const id = onePositional(parsed, "scout memory forget <id>");
      const entry = await withStore(context, (store) => store.forget(id, one(parsed, "--if-revision"), sensitive), { mutation: true });
      context.output.writeValue(entry, (value) => `Forgot ${value.id}`);
      return;
    }
    case "hot-block": {
      noPositionals(parsed, "scout memory hot-block [--scope <scope>]");
      const scopes = scopesOf(parsed);
      const block = await withStore(context, (store) => store.buildHotBlock({
        scopes: scopes.length ? scopes : ["operator"],
        maxBytes: positiveInt(parsed, "--max-bytes"),
      }));
      context.output.writeValue(block, (value) => value.text || "No memory to load.");
      return;
    }
    case "sync": {
      noPositionals(parsed, "scout memory sync [--dir <path>]");
      const dir = one(parsed, "--dir");
      const result = await withStore(context, (store) => store.syncMarkdownMirror(dir ? resolve(context.cwd, dir) : undefined));
      context.output.writeValue(result, (value) => value.files.length
        ? `Wrote ${value.files.length} file(s) to ${value.dir}\n${value.files.map((file) => `  ${file}`).join("\n")}`
        : `No memory scopes to write to ${value.dir}.`);
      return;
    }
    default:
      throw new ScoutCliError(`unknown memory subcommand: ${command}\n\n${renderMemoryCommandHelp()}`);
  }
}
