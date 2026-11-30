import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  validateVercelBoardCredentialReference,
  type VercelBoardCredentialReference,
  type VercelBoardFollowMode,
} from "@openscout/protocol";
import {
  resolveOpenScoutConfigReadPath,
  resolveOpenScoutHomeForEnv,
  resolveOpenScoutSupportPaths,
} from "../support-paths.js";
import type {
  DeclaredObserverEntry,
  HostedBoardObserverSpec,
  LoadedObserverConfig,
  ObserverConfigProblem,
  ObserverSpec,
  VercelBoardObserverSpec,
} from "./types.js";

const OBSERVER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalStringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return [...new Set(out)];
}

/** Parse a credential reference from either `"backend:key"` string form or `{ backend, key }` object form. */
export function parseObserverCredentialRef(value: unknown): VercelBoardCredentialReference | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    const colon = trimmed.indexOf(":");
    if (colon < 1) return null;
    const backend = trimmed.slice(0, colon);
    const key = trimmed.slice(colon + 1).trim();
    const candidate = { backend, key } as VercelBoardCredentialReference;
    return validateVercelBoardCredentialReference(candidate).length === 0 ? candidate : null;
  }
  if (isRecord(value)) {
    const candidate = { backend: value.backend, key: value.key } as VercelBoardCredentialReference;
    return validateVercelBoardCredentialReference(candidate).length === 0 ? candidate : null;
  }
  return null;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

export function fingerprintObserverSpec(spec: ObserverSpec): string {
  return createHash("sha256").update(stableJson(spec)).digest("hex").slice(0, 16);
}

function parseFollowMode(value: unknown, defaultValue: VercelBoardFollowMode | undefined): { value?: VercelBoardFollowMode; error?: string } {
  if (value === undefined) return { value: defaultValue };
  if (value === "board" || value === "channels") return { value };
  return { error: "followMode must be \"board\" or \"channels\"" };
}

/** Validate and normalize one declarative observer entry. */
export function normalizeObserverSpec(
  raw: unknown,
  source: string,
  index?: number,
): { entry?: DeclaredObserverEntry; problem?: ObserverConfigProblem } {
  const fail = (message: string, id?: string): { problem: ObserverConfigProblem } => ({
    problem: { source, ...(index !== undefined ? { index } : {}), ...(id ? { id } : {}), message },
  });

  if (!isRecord(raw)) return fail("Observer entry must be a JSON object.");
  const id = optionalString(raw.id);
  if (!id || !OBSERVER_ID_RE.test(id)) {
    return fail("Observer requires an id matching /^[a-z0-9][a-z0-9._-]{0,63}$/i.");
  }
  const kind = optionalString(raw.kind)?.toLowerCase();
  if (!kind) return fail("Observer requires a non-empty kind.", id);
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
  const label = optionalString(raw.label);

  if (kind === "hosted-board") {
    const url = optionalString(raw.url);
    if (!url) return fail("hosted-board observer requires url.", id);
    const credential = parseObserverCredentialRef(raw.credential);
    if (!credential) {
      return fail("hosted-board observer requires credential reference (secret_cli:<entry>, env:<NAME>, or file:<absolute path>).", id);
    }
    const follow = parseFollowMode(raw.followMode, "board");
    if (follow.error) return fail(follow.error, id);
    const channels = optionalStringList(raw.channels) ?? ["general"];
    const mirror = optionalStringList(raw.mirror);
    const roles = optionalStringList(raw.roles);
    const selfServe = optionalStringList(raw.selfServe);
    const syncChannels = optionalStringList(raw.syncChannels);
    const ownerAllowlist = optionalStringList(raw.ownerAllowlist);
    const probeChannel = optionalString(raw.probeChannel);
    const spec: HostedBoardObserverSpec = {
      id,
      kind: "hosted-board",
      enabled,
      ...(label ? { label } : {}),
      url,
      credential,
      followMode: follow.value ?? "board",
      channels,
      ...(mirror ? { mirror } : {}),
      ...(probeChannel ? { probeChannel } : {}),
      probe: raw.probe === true,
      ...(roles ? { roles } : {}),
      ...(selfServe ? { selfServe } : {}),
      ...(syncChannels ? { syncChannels } : {}),
      ...(ownerAllowlist ? { ownerAllowlist } : {}),
    };
    return { entry: { spec, source, fingerprint: fingerprintObserverSpec(spec) } };
  }

  if (kind === "vercel-board") {
    const url = optionalString(raw.url);
    const team = optionalString(raw.team);
    const board = optionalString(raw.board);
    if (url && (team || board)) return fail("vercel-board observer takes url or team/board, not both.", id);
    if (!url && !team) return fail("vercel-board observer requires url or team.", id);
    const credential = parseObserverCredentialRef(raw.credential);
    if (!credential) {
      return fail("vercel-board observer requires credential reference (secret_cli:<entry>, env:<NAME>, or file:<absolute path>).", id);
    }
    const follow = parseFollowMode(raw.followMode, undefined);
    if (follow.error) return fail(follow.error, id);
    const channels = optionalStringList(raw.channels);
    const mirror = optionalStringList(raw.mirror);
    const roles = optionalStringList(raw.roles);
    const selfServe = optionalStringList(raw.selfServe);
    const syncChannels = optionalStringList(raw.syncChannels);
    const ownerAllowlist = optionalStringList(raw.ownerAllowlist);
    const probeChannel = optionalString(raw.probeChannel);
    const spec: VercelBoardObserverSpec = {
      id,
      kind: "vercel-board",
      enabled,
      ...(label ? { label } : {}),
      ...(url ? { url } : { team, ...(board ? { board } : {}) }),
      credential,
      ...(follow.value ? { followMode: follow.value } : {}),
      ...(channels ? { channels } : {}),
      ...(mirror ? { mirror } : {}),
      ...(probeChannel ? { probeChannel } : {}),
      probe: raw.probe === true,
      ...(roles ? { roles } : {}),
      ...(selfServe ? { selfServe } : {}),
      ...(syncChannels ? { syncChannels } : {}),
      ...(ownerAllowlist ? { ownerAllowlist } : {}),
    };
    return { entry: { spec, source, fingerprint: fingerprintObserverSpec(spec) } };
  }

  // Unknown or future observer kinds (e.g. `slack`, `linear`) preserve their
  // fields cleanly so the supervisor can surface them with state: "unsupported".
  const spec: ObserverSpec = {
    ...raw,
    id,
    kind,
    enabled,
    ...(label ? { label } : {}),
  };
  return { entry: { spec, source, fingerprint: fingerprintObserverSpec(spec) } };
}

export interface ObserverConfigSource {
  readonly path: string;
  /** When true, the file itself may be a JSON array of observer specs (`observers.json`). */
  readonly allowTopLevelArray?: boolean;
}

/** Canonical declarative observers file path (`~/.openscout/observers.json` on prod). */
export function observersConfigFilePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(resolveOpenScoutHomeForEnv(env), "observers.json");
}

/** Default declarative config files read in precedence order (later overrides earlier by `id`). */
export function defaultObserverConfigSources(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ObserverConfigSource[] {
  const configPath = resolveOpenScoutConfigReadPath("config.json", env);
  const settingsPath = resolveOpenScoutSupportPaths().settingsPath;
  const observersPath = observersConfigFilePath(env);
  const seen = new Set<string>();
  const out: ObserverConfigSource[] = [];
  const push = (source: ObserverConfigSource) => {
    if (seen.has(source.path)) return;
    seen.add(source.path);
    out.push(source);
  };
  push({ path: configPath });
  push({ path: settingsPath });
  push({ path: observersPath, allowTopLevelArray: true });
  return out;
}

function envHostedBoardObserver(
  env: Readonly<Record<string, string | undefined>>,
): { entry?: DeclaredObserverEntry; problem?: ObserverConfigProblem } | null {
  const url = optionalString(env.OPENSCOUT_OBSERVER_HOSTED_BOARD_URL);
  const credential = optionalString(env.OPENSCOUT_OBSERVER_HOSTED_BOARD_CREDENTIAL);
  if (!url && !credential) return null;
  const id = optionalString(env.OPENSCOUT_OBSERVER_HOSTED_BOARD_ID) ?? "hosted-board-env";
  const channelsRaw = optionalString(env.OPENSCOUT_OBSERVER_HOSTED_BOARD_CHANNELS);
  const channels = channelsRaw
    ? channelsRaw.split(",").map(s => s.trim()).filter(Boolean)
    : ["general"];
  return normalizeObserverSpec(
    {
      id,
      kind: "hosted-board",
      url,
      credential,
      followMode: optionalString(env.OPENSCOUT_OBSERVER_HOSTED_BOARD_FOLLOW_MODE) ?? "board",
      channels,
      probe: env.OPENSCOUT_OBSERVER_HOSTED_BOARD_PROBE === "1",
    },
    "env:OPENSCOUT_OBSERVER_HOSTED_BOARD",
  );
}

/**
 * Create an mtime-cached reader that merges declarative `observers` across
 * config files and environment overrides.
 *
 * A missing file contributes nothing; a file with a syntax error mid-edit
 * preserves its last good entries and reports a non-fatal config problem.
 */
export function createObserverConfigReader(options: {
  sources?: readonly ObserverConfigSource[];
  env?: Readonly<Record<string, string | undefined>>;
} = {}): () => LoadedObserverConfig {
  const env = options.env ?? process.env;
  const sources = options.sources ?? defaultObserverConfigSources(env);
  const cache = new Map<string, { mtimeMs: number | null; entries: DeclaredObserverEntry[]; problems: ObserverConfigProblem[] }>();

  return () => {
    const merged = new Map<string, DeclaredObserverEntry>();
    const problems: ObserverConfigProblem[] = [];

    for (const source of sources) {
      let mtimeMs: number | null;
      try {
        mtimeMs = statSync(source.path).mtimeMs;
      } catch {
        cache.set(source.path, { mtimeMs: null, entries: [], problems: [] });
        continue;
      }

      const cached = cache.get(source.path);
      if (cached && cached.mtimeMs === mtimeMs) {
        for (const entry of cached.entries) merged.set(entry.spec.id, entry);
        problems.push(...cached.problems);
        continue;
      }

      try {
        const parsed = JSON.parse(readFileSync(source.path, "utf8")) as unknown;
        const rawList = source.allowTopLevelArray && Array.isArray(parsed)
          ? parsed
          : isRecord(parsed) && Array.isArray(parsed.observers)
            ? parsed.observers
            : [];
        const fileEntries: DeclaredObserverEntry[] = [];
        const fileProblems: ObserverConfigProblem[] = [];
        for (let i = 0; i < rawList.length; i++) {
          const result = normalizeObserverSpec(rawList[i], source.path, i);
          if (result.entry) fileEntries.push(result.entry);
          if (result.problem) fileProblems.push(result.problem);
        }
        cache.set(source.path, { mtimeMs, entries: fileEntries, problems: fileProblems });
        for (const entry of fileEntries) merged.set(entry.spec.id, entry);
        problems.push(...fileProblems);
      } catch (error) {
        // Keep last good entries on a partial write or hand-edit typo.
        if (cached) {
          for (const entry of cached.entries) merged.set(entry.spec.id, entry);
        }
        problems.push({
          source: source.path,
          message: `Could not parse observer config: ${error instanceof Error ? error.message : "invalid JSON"}`,
        });
      }
    }

    const fromEnv = envHostedBoardObserver(env);
    if (fromEnv?.entry) merged.set(fromEnv.entry.spec.id, fromEnv.entry);
    if (fromEnv?.problem) problems.push(fromEnv.problem);

    return {
      entries: [...merged.values()],
      problems,
    };
  };
}
