import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { NodeDefinition } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import { createMeshPeerFetch } from "@openscout/runtime/mesh-peer-client";
import {
  normalizeObserverSpec,
  observersConfigFilePath,
  type ObserverSpec,
  type ObserverStatus,
  type ObserverSupervisorSnapshot,
} from "@openscout/runtime/observers";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveScoutMachines } from "../../lib/core/mesh/machine-selector.ts";
import {
  isTimeoutError,
  loadScoutMachineInventory,
  readMeshPeerJson,
  withinDeadline,
  type ScoutRecentDeps,
} from "../../lib/core/mesh/recent.ts";

export const MESH_OBSERVERS_PATH = "/v1/mesh/observers";
export const MESH_OBSERVERS_TIMEOUT_MS = 10_000;

export const OBSERVER_HELP = `scout observer — manage declarative board and channel observers

Usage:
  scout observer [status] [--on <machine>] [--json]
  scout observer add <id> [--kind hosted-board|vercel-board] --credential <ref> [options]
  scout observer enable <id> [--no-reconcile] [--json]
  scout observer disable <id> [--no-reconcile] [--json]
  scout observer remove <id> [--no-reconcile] [--json]
  scout observer reconcile [--json]

Add options:
  --kind <hosted-board|vercel-board>  Adapter kind (inferred from --team or --url if omitted)
  --url <url>                         Board URL (required for hosted-board; optional for vercel-board)
  --team <team>                       Vercel team slug (for vercel-board)
  --board <board>                     Vercel board name (for vercel-board)
  --credential <ref>                  secret_cli:<entry>, env:<NAME>, or file:<path> (never a raw token)
  --channels <a,b>                    Channels to follow/mirror (repeatable or comma-separated)
  --mirror <a,b>                      Channels to mirror locally
  --follow-mode <board|channels>      Long-poll mode
  --roles <a,b>                       Board roles to advertise (e.g. scout,builder,reviewer)
  --self-serve <a,b>                  Self-serve channels
  --sync-channels <a,b>               Channels to sync
  --owner-allowlist <a,b>             Allowed owner handles
  --label <text>                      Human-readable label
  --probe                             Run a write probe on connect
  --disabled                          Write observer paused (enabled: false)
  --replace                           Replace an existing observer with the same id
  --no-reconcile                      Write observers.json without asking the broker to reconcile

Status options:
  --on <machine>                      Read observers on another mesh machine (aliases: --host, --machine)
  --json                              Emit raw ObserverSupervisorSnapshot JSON

Config file:
  ~/.openscout/observers.json (reconciled live by the broker; never stores raw tokens).

Examples:
  scout observer
  scout observer --on archie
  scout observer add general --team acme --board General --credential secret_cli:SCOUT_VERCEL_BOARD_TOKEN --channels scout/work,scout/decisions
  scout observer add team-board --kind hosted-board --url https://board.openscout.app/t/space123 --credential secret_cli:SCOUT_HOSTED_BOARD_TOKEN
  scout observer disable general
  scout observer remove general`;

export type ObserverStatusSnapshot = ObserverSupervisorSnapshot & {
  nodeId?: string;
};

function oneLine(value: string | null | undefined, maxChars: number): string {
  const collapsed = (value ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return "-";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function splitCsvFlags(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  return out;
}

function takeFlagValue(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const current = args[index] ?? "";
  const eq = current.indexOf("=");
  if (eq >= 0) {
    const value = current.slice(eq + 1);
    if (!value.trim()) throw new ScoutCliError(`${flag} requires a value`);
    return { value, nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new ScoutCliError(`${flag} requires a value`);
  }
  return { value: next, nextIndex: index + 1 };
}

function formatObserverTarget(observer: ObserverStatus): string {
  const url = typeof observer.metadata?.url === "string" ? observer.metadata.url : null;
  if (!url) return "-";
  try {
    const parsed = new URL(url);
    return oneLine(`${parsed.host}${parsed.pathname}${parsed.search}`, 44);
  } catch {
    return oneLine(url, 44);
  }
}

function formatObserverChannels(observer: ObserverStatus): string {
  const channels = observer.metadata?.channels;
  if (!Array.isArray(channels) || channels.length === 0) return "-";
  return oneLine(channels.map((entry) => String(entry)).join(", "), 28);
}

function formatObserverThreads(observer: ObserverStatus): string {
  const threads = observer.metadata?.subscribedThreads;
  return typeof threads === "number" && Number.isFinite(threads) ? String(threads) : "-";
}

export function renderObserverSnapshot(
  snapshot: ObserverStatusSnapshot,
  options: { configPath?: string } = {},
): string {
  const lines: string[] = [];
  const hostSuffix = snapshot.nodeId ? ` on ${snapshot.nodeId}` : "";

  if (snapshot.observers.length === 0) {
    const adapters = snapshot.adapters.length > 0 ? snapshot.adapters.join(", ") : "none";
    const fileNote = options.configPath ? ` (${options.configPath})` : "";
    lines.push(`No observers configured${hostSuffix}${fileNote}.`);
    lines.push(`Adapters: ${adapters}`);
  } else {
    const rows = snapshot.observers.map((observer) => ({
      id: observer.label ? `${observer.id} (${oneLine(observer.label, 20)})` : observer.id,
      kind: observer.kind,
      state: observer.enabled ? observer.state : "paused",
      target: formatObserverTarget(observer),
      channels: formatObserverChannels(observer),
      threads: formatObserverThreads(observer),
      detail: oneLine(observer.detail ?? observer.fix, 44),
    }));

    const idW = Math.max("ID".length, ...rows.map((r) => r.id.length));
    const kindW = Math.max("KIND".length, ...rows.map((r) => r.kind.length));
    const stateW = Math.max("STATE".length, ...rows.map((r) => r.state.length));
    const targetW = Math.max("TARGET".length, ...rows.map((r) => r.target.length));
    const channelsW = Math.max("CHANNELS".length, ...rows.map((r) => r.channels.length));
    const threadsW = Math.max("THREADS".length, ...rows.map((r) => r.threads.length));

    lines.push(
      [
        "ID".padEnd(idW),
        "KIND".padEnd(kindW),
        "STATE".padEnd(stateW),
        "TARGET".padEnd(targetW),
        "CHANNELS".padEnd(channelsW),
        "THREADS".padEnd(threadsW),
        "DETAIL",
      ].join("  "),
    );

    for (const row of rows) {
      lines.push(
        [
          row.id.padEnd(idW),
          row.kind.padEnd(kindW),
          row.state.padEnd(stateW),
          row.target.padEnd(targetW),
          row.channels.padEnd(channelsW),
          row.threads.padEnd(threadsW),
          row.detail,
        ].join("  "),
      );
    }

    const adapters = snapshot.adapters.length > 0 ? ` · adapters: ${snapshot.adapters.join(", ")}` : "";
    lines.push(
      `${snapshot.observers.length} observer${snapshot.observers.length === 1 ? "" : "s"}${hostSuffix}${adapters}`,
    );
  }

  if (snapshot.problems.length > 0) {
    lines.push("");
    lines.push(`Config problems (${snapshot.problems.length}):`);
    for (const problem of snapshot.problems) {
      const idPrefix = problem.id ? `[${problem.id}] ` : "";
      lines.push(`  ! ${idPrefix}${problem.message} (${problem.source})`);
    }
  }

  return lines.join("\n");
}

type StoredObserversFile = {
  format: "array" | "object";
  rootObject?: Record<string, unknown>;
  observers: Record<string, unknown>[];
};

export function readStoredObserversFile(filePath: string): StoredObserversFile {
  if (!existsSync(filePath)) {
    return { format: "object", rootObject: {}, observers: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new ScoutCliError(
      `Cannot parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (Array.isArray(parsed)) {
    if (!parsed.every((item) => Boolean(item) && typeof item === "object" && !Array.isArray(item))) {
      throw new ScoutCliError(`${filePath} must contain an array of observer objects`);
    }
    return { format: "array", observers: parsed as Record<string, unknown>[] };
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (obj.observers === undefined) {
      return { format: "object", rootObject: obj, observers: [] };
    }
    if (
      !Array.isArray(obj.observers)
      || !obj.observers.every((item) => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    ) {
      throw new ScoutCliError(`${filePath}: "observers" must be an array of observer objects`);
    }
    return { format: "object", rootObject: obj, observers: obj.observers as Record<string, unknown>[] };
  }
  throw new ScoutCliError(`${filePath} must be a JSON object or array`);
}

export function writeStoredObserversFile(filePath: string, data: StoredObserversFile): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = data.format === "array"
    ? data.observers
    : { ...(data.rootObject ?? {}), observers: data.observers };
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort restrictive mode on platforms that ignore chmod.
  }
  renameSync(tmpPath, filePath);
}

function serializeCredentialRef(spec: ObserverSpec): Record<string, unknown> {
  const out: Record<string, unknown> = { ...spec };
  const cred = (spec as { credential?: { backend?: string; key?: string } }).credential;
  if (cred && typeof cred.backend === "string" && typeof cred.key === "string") {
    out.credential = `${cred.backend}:${cred.key}`;
  }
  return out;
}

function requireObserverSnapshot(value: unknown, expectedNodeId?: string): ObserverStatusSnapshot {
  const snapshot = value as ObserverStatusSnapshot | undefined;
  if (
    !snapshot
    || !Array.isArray(snapshot.observers)
    || !Array.isArray(snapshot.problems)
    || !Array.isArray(snapshot.adapters)
  ) {
    throw new Error("invalid or unsupported observer status response");
  }
  if (expectedNodeId && snapshot.nodeId !== expectedNodeId) {
    throw new Error(`observer status identity mismatch: expected ${expectedNodeId}, received ${String(snapshot.nodeId)}`);
  }
  return snapshot;
}

function resolveSingleMachine(nodes: readonly NodeDefinition[], reference: string): NodeDefinition {
  const matches = resolveScoutMachines(nodes, reference);
  if (matches.length === 1) return matches[0]!;
  throw new Error(
    `Machine "${reference}" matches ${matches.length} nodes; use an exact node id: ${matches.map((n) => n.id).join(", ")}.`,
  );
}

export async function readObserversOnMachine(
  machine: string,
  deps: ScoutRecentDeps & {
    readLocalObservers: () => Promise<ObserverStatusSnapshot>;
  },
): Promise<ObserverStatusSnapshot> {
  const timeoutMs = deps.timeoutMs ?? MESH_OBSERVERS_TIMEOUT_MS;
  const { readLocalObservers, ...inventoryDeps } = deps;
  const { localNode, knownNodes } = await loadScoutMachineInventory({
    ...inventoryDeps,
    timeoutMs: Math.min(timeoutMs, 3_000),
  });
  const node = resolveSingleMachine(Object.values({ ...knownNodes, [localNode.id]: localNode }), machine);
  if (node.id === localNode.id) {
    return readLocalObservers();
  }
  const peerFetch = deps.peerFetch ?? createMeshPeerFetch({ log: () => {} });
  try {
    return await withinDeadline(timeoutMs, (signal) =>
      readMeshPeerJson(node, MESH_OBSERVERS_PATH, {
        peerFetch,
        signal,
        timeoutMs,
        label: "observers",
        errorDetail: true,
        parse: (value) => requireObserverSnapshot(value, node.id),
      }));
  } catch (error) {
    const reported = isTimeoutError(error) ? new Error(`no answer in ${timeoutMs / 1_000}s`) : error;
    const message = (reported instanceof Error ? reported.message : String(reported)).replace(/\s+/g, " ").slice(0, 240);
    const hint = /HTTP 404|local-only/.test(message)
      ? " That host's runtime predates cross-host observer status; update Scout there."
      : /HTTP 403/.test(message)
        ? " This host needs a control grant there: scout mesh trust."
        : "";
    throw new Error(`${node.name ?? node.id} (${node.id}): ${message}.${hint}`);
  }
}

export type ObserverCommandDeps = {
  readLocal?: (context: Pick<ScoutCommandContext, "env">) => Promise<ObserverStatusSnapshot>;
  reconcileLocal?: (context: Pick<ScoutCommandContext, "env">) => Promise<ObserverStatusSnapshot>;
  readRemote?: (
    machine: string,
    context: Pick<ScoutCommandContext, "env">,
    readLocal: () => Promise<ObserverStatusSnapshot>,
  ) => Promise<ObserverStatusSnapshot>;
};

async function requestLocalObservers(
  context: Pick<ScoutCommandContext, "env">,
  path: "/v1/observers" | "/v1/observers/reconcile",
  method: "GET" | "POST",
): Promise<ObserverStatusSnapshot> {
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  try {
    const result = await requestScoutBrokerJson<ObserverStatusSnapshot>(baseUrl, path, {
      method,
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal: AbortSignal.timeout(15_000),
    });
    return requireObserverSnapshot(result);
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      let code: unknown;
      try { code = JSON.parse(/returned \d+: (.*)$/s.exec(error.message)?.[1] ?? "").error; } catch {}
      throw new ScoutCliError(`Scout observer API request failed: HTTP ${error.status}${typeof code === "string" ? ` ${code}` : ""}`);
    }
    throw new ScoutCliError(error instanceof Error ? error.message : String(error));
  }
}

function parseAddArgs(args: string[], filePath: string): {
  spec: ObserverSpec;
  replace: boolean;
  reconcile: boolean;
  json: boolean;
} {
  let id: string | undefined;
  let kind: string | undefined;
  let url: string | undefined;
  let team: string | undefined;
  let board: string | undefined;
  let credential: string | undefined;
  let followMode: string | undefined;
  let label: string | undefined;
  let probeChannel: string | undefined;
  let probe = false;
  let enabled = true;
  let replace = false;
  let reconcile = true;
  let json = false;
  const channels: string[] = [];
  const mirror: string[] = [];
  const roles: string[] = [];
  const selfServe: string[] = [];
  const syncChannels: string[] = [];
  const ownerAllowlist: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const current = args[i] ?? "";
    if (current === "--json") { json = true; continue; }
    if (current === "--probe") { probe = true; continue; }
    if (current === "--disabled") { enabled = false; continue; }
    if (current === "--replace") { replace = true; continue; }
    if (current === "--no-reconcile") { reconcile = false; continue; }

    if (current === "--kind" || current.startsWith("--kind=")) {
      const taken = takeFlagValue(args, i, "--kind"); kind = taken.value.trim(); i = taken.nextIndex; continue;
    }
    if (current === "--url" || current.startsWith("--url=")) {
      const taken = takeFlagValue(args, i, "--url"); url = taken.value.trim(); i = taken.nextIndex; continue;
    }
    if (current === "--team" || current.startsWith("--team=")) {
      const taken = takeFlagValue(args, i, "--team"); team = taken.value.trim(); i = taken.nextIndex; continue;
    }
    if (current === "--board" || current.startsWith("--board=")) {
      const taken = takeFlagValue(args, i, "--board"); board = taken.value.trim(); i = taken.nextIndex; continue;
    }
    if (current === "--credential" || current.startsWith("--credential=")) {
      const taken = takeFlagValue(args, i, "--credential"); credential = taken.value.trim(); i = taken.nextIndex; continue;
    }
    if (current === "--follow-mode" || current.startsWith("--follow-mode=")) {
      const taken = takeFlagValue(args, i, "--follow-mode"); followMode = taken.value.trim(); i = taken.nextIndex; continue;
    }
    if (current === "--label" || current.startsWith("--label=")) {
      const taken = takeFlagValue(args, i, "--label"); label = taken.value.trim(); i = taken.nextIndex; continue;
    }
    if (current === "--probe-channel" || current.startsWith("--probe-channel=")) {
      const taken = takeFlagValue(args, i, "--probe-channel"); probeChannel = taken.value.trim(); i = taken.nextIndex; continue;
    }
    if (current === "--channels" || current.startsWith("--channels=") || current === "--channel" || current.startsWith("--channel=")) {
      const flag = current.startsWith("--channel=") || current === "--channel" ? "--channel" : "--channels";
      const taken = takeFlagValue(args, i, flag); channels.push(taken.value); i = taken.nextIndex; continue;
    }
    if (current === "--mirror" || current.startsWith("--mirror=")) {
      const taken = takeFlagValue(args, i, "--mirror"); mirror.push(taken.value); i = taken.nextIndex; continue;
    }
    if (current === "--roles" || current.startsWith("--roles=")) {
      const taken = takeFlagValue(args, i, "--roles"); roles.push(taken.value); i = taken.nextIndex; continue;
    }
    if (current === "--self-serve" || current.startsWith("--self-serve=")) {
      const taken = takeFlagValue(args, i, "--self-serve"); selfServe.push(taken.value); i = taken.nextIndex; continue;
    }
    if (current === "--sync-channels" || current.startsWith("--sync-channels=")) {
      const taken = takeFlagValue(args, i, "--sync-channels"); syncChannels.push(taken.value); i = taken.nextIndex; continue;
    }
    if (current === "--owner-allowlist" || current.startsWith("--owner-allowlist=")) {
      const taken = takeFlagValue(args, i, "--owner-allowlist"); ownerAllowlist.push(taken.value); i = taken.nextIndex; continue;
    }
    if (current.startsWith("-")) {
      throw new ScoutCliError(`Unknown observer add option: ${current}`);
    }
    if (id !== undefined) {
      throw new ScoutCliError(`Unexpected extra argument for observer add: ${current}`);
    }
    id = current.trim();
  }

  if (!id) {
    throw new ScoutCliError("scout observer add requires an <id>");
  }

  const inferredKind = kind ?? (team || board ? "vercel-board" : url ? "hosted-board" : undefined);
  if (!inferredKind) {
    throw new ScoutCliError("scout observer add requires --kind <hosted-board|vercel-board> (or --team / --url)");
  }

  const rawSpec: Record<string, unknown> = {
    id,
    kind: inferredKind,
    enabled,
    ...(label ? { label } : {}),
    ...(url ? { url } : {}),
    ...(team ? { team } : {}),
    ...(board ? { board } : {}),
    ...(credential ? { credential } : {}),
    ...(followMode ? { followMode } : {}),
    ...(channels.length > 0 ? { channels: splitCsvFlags(channels) } : {}),
    ...(mirror.length > 0 ? { mirror: splitCsvFlags(mirror) } : {}),
    ...(roles.length > 0 ? { roles: splitCsvFlags(roles) } : {}),
    ...(selfServe.length > 0 ? { selfServe: splitCsvFlags(selfServe) } : {}),
    ...(syncChannels.length > 0 ? { syncChannels: splitCsvFlags(syncChannels) } : {}),
    ...(ownerAllowlist.length > 0 ? { ownerAllowlist: splitCsvFlags(ownerAllowlist) } : {}),
    ...(probeChannel ? { probeChannel } : {}),
    ...(probe ? { probe: true } : {}),
  };

  const normalized = normalizeObserverSpec(rawSpec, filePath);
  if (normalized.problem || !normalized.entry) {
    throw new ScoutCliError(normalized.problem?.message ?? "Invalid observer specification");
  }

  return {
    spec: normalized.entry.spec,
    replace,
    reconcile,
    json,
  };
}

function parseTargetMutationArgs(verb: string, args: string[]): {
  id: string;
  reconcile: boolean;
  json: boolean;
} {
  let id: string | undefined;
  let reconcile = true;
  let json = false;
  for (const current of args) {
    if (current === "--json") { json = true; continue; }
    if (current === "--no-reconcile") { reconcile = false; continue; }
    if (current.startsWith("-")) throw new ScoutCliError(`Unknown observer ${verb} option: ${current}`);
    if (id !== undefined) throw new ScoutCliError(`Unexpected extra argument for observer ${verb}: ${current}`);
    id = current.trim();
  }
  if (!id) throw new ScoutCliError(`scout observer ${verb} requires an <id>`);
  return { id, reconcile, json };
}

export async function runObserverCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: ObserverCommandDeps = {},
): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(OBSERVER_HELP);
    return;
  }

  const readLocal = deps.readLocal ?? ((ctx) => requestLocalObservers(ctx, "/v1/observers", "GET"));
  const reconcileLocal = deps.reconcileLocal ?? ((ctx) => requestLocalObservers(ctx, "/v1/observers/reconcile", "POST"));
  const readRemote = deps.readRemote ?? ((machine, ctx, localFn) =>
    readObserversOnMachine(machine, {
      brokerUrl: ctx.env.OPENSCOUT_BROKER_URL?.trim() || undefined,
      readLocalObservers: localFn,
    }));

  const first = args[0];
  const subcommand = !first || first.startsWith("-") ? "status" : first;
  const rest = !first || first.startsWith("-") ? args : args.slice(1);
  const filePath = observersConfigFilePath(context.env);

  const emitSnapshot = (
    snapshot: ObserverStatusSnapshot,
    explicitJson: boolean,
    options: { showConfigPath?: boolean } = {},
  ) => {
    if (explicitJson && context.output.mode !== "json") {
      context.output.writeText(JSON.stringify(snapshot, null, 2));
      return;
    }
    const configPath = options.showConfigPath === false ? undefined : filePath;
    context.output.writeValue(snapshot, (value) => renderObserverSnapshot(value, { configPath }));
  };

  if (subcommand === "status" || subcommand === "list" || subcommand === "ls") {
    let on: string | undefined;
    let json = false;
    for (let i = 0; i < rest.length; i += 1) {
      const current = rest[i] ?? "";
      if (current === "--json") { json = true; continue; }
      if (
        current === "--on"
        || current.startsWith("--on=")
        || current === "--host"
        || current.startsWith("--host=")
        || current === "--machine"
        || current.startsWith("--machine=")
      ) {
        const flag = current.startsWith("--host") ? "--host" : current.startsWith("--machine") ? "--machine" : "--on";
        if (on !== undefined) throw new ScoutCliError(`${flag} may appear only once`);
        const taken = takeFlagValue(rest, i, flag);
        on = taken.value.trim();
        i = taken.nextIndex;
        continue;
      }
      throw new ScoutCliError(`Unknown observer status option: ${current}`);
    }

    let snapshot: ObserverStatusSnapshot;
    if (on) {
      try {
        snapshot = await readRemote(on, context, () => readLocal(context));
      } catch (error) {
        if (error instanceof ScoutCliError) throw error;
        throw new ScoutCliError(error instanceof Error ? error.message : String(error));
      }
    } else {
      snapshot = await readLocal(context);
    }
    emitSnapshot(snapshot, json, { showConfigPath: !on });
    return;
  }

  if (subcommand === "reconcile") {
    let json = false;
    for (const current of rest) {
      if (current === "--json") { json = true; continue; }
      throw new ScoutCliError(`Unknown observer reconcile option: ${current}`);
    }
    const snapshot = await reconcileLocal(context);
    emitSnapshot(snapshot, json);
    return;
  }

  if (subcommand === "add") {
    const parsed = parseAddArgs(rest, filePath);
    const stored = readStoredObserversFile(filePath);
    const existingIndex = stored.observers.findIndex((entry) => entry.id === parsed.spec.id);
    if (existingIndex >= 0 && !parsed.replace) {
      throw new ScoutCliError(
        `Observer "${parsed.spec.id}" already exists in ${filePath} (pass --replace to overwrite).`,
      );
    }
    const serialized = serializeCredentialRef(parsed.spec);
    if (existingIndex >= 0) {
      stored.observers[existingIndex] = serialized;
    } else {
      stored.observers.push(serialized);
    }
    writeStoredObserversFile(filePath, stored);

    if (!parsed.reconcile) {
      const payload = { ok: true, id: parsed.spec.id, filePath, reconciled: false };
      if (parsed.json && context.output.mode !== "json") {
        context.output.writeText(JSON.stringify(payload, null, 2));
      } else {
        context.output.writeValue(payload, () => `Saved observer "${parsed.spec.id}" to ${filePath}.`);
      }
      return;
    }
    const snapshot = await reconcileLocal(context);
    emitSnapshot(snapshot, parsed.json);
    return;
  }

  if (subcommand === "enable" || subcommand === "disable") {
    const parsed = parseTargetMutationArgs(subcommand, rest);
    const stored = readStoredObserversFile(filePath);
    const entry = stored.observers.find((item) => item.id === parsed.id);
    if (!entry) {
      throw new ScoutCliError(`Observer "${parsed.id}" not found in ${filePath}.`);
    }
    entry.enabled = subcommand === "enable";
    writeStoredObserversFile(filePath, stored);

    if (!parsed.reconcile) {
      const payload = { ok: true, id: parsed.id, enabled: subcommand === "enable", filePath, reconciled: false };
      if (parsed.json && context.output.mode !== "json") {
        context.output.writeText(JSON.stringify(payload, null, 2));
      } else {
        context.output.writeValue(
          payload,
          () => `${subcommand === "enable" ? "Enabled" : "Disabled"} observer "${parsed.id}" in ${filePath}.`,
        );
      }
      return;
    }
    const snapshot = await reconcileLocal(context);
    emitSnapshot(snapshot, parsed.json);
    return;
  }

  if (subcommand === "remove" || subcommand === "rm" || subcommand === "delete") {
    const parsed = parseTargetMutationArgs("remove", rest);
    const stored = readStoredObserversFile(filePath);
    const next = stored.observers.filter((item) => item.id !== parsed.id);
    if (next.length === stored.observers.length) {
      throw new ScoutCliError(`Observer "${parsed.id}" not found in ${filePath}.`);
    }
    stored.observers = next;
    writeStoredObserversFile(filePath, stored);

    if (!parsed.reconcile) {
      const payload = { ok: true, id: parsed.id, removed: true, filePath, reconciled: false };
      if (parsed.json && context.output.mode !== "json") {
        context.output.writeText(JSON.stringify(payload, null, 2));
      } else {
        context.output.writeValue(payload, () => `Removed observer "${parsed.id}" from ${filePath}.`);
      }
      return;
    }
    const snapshot = await reconcileLocal(context);
    emitSnapshot(snapshot, parsed.json);
    return;
  }

  throw new ScoutCliError(`Unknown observer subcommand: ${subcommand} (try: scout observer --help)`);
}
