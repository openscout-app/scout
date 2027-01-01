/**
 * Antigravity daemon hub discovery (`~/.gemini/antigravity/daemon/hub_<port>.json`)
 * and live model picker inspection (`LanguageServerService/GetAvailableModels`).
 *
 * When Scout runs outside an Antigravity-spawned sidecar (for example from
 * `scoutd`, `scout` CLI, or web routes), `ANTIGRAVITY_LS_ADDRESS` and
 * `ANTIGRAVITY_CSRF_TOKEN` are absent from `process.env`. Reading the newest
 * live `hub_*.json` file supplies both without scraping processes, while
 * checking PID liveness (`process.kill(pid, 0)`) so stale hub files with
 * dead or recycled system PIDs are ignored.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HUB_FILE_RE = /^hub_\d+\.json$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const DEFAULT_MODELS_TIMEOUT_MS = 5_000;
const MAX_MODELS = 100;

export interface AntigravityHubConnection {
  readonly pid: number;
  readonly httpPort: number;
  readonly httpsPort?: number;
  readonly csrfToken: string;
  readonly lsAddress: string;
  readonly hubFilePath: string;
  readonly mtimeMs: number;
}

export interface AntigravityModelOption {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly effort?: string;
}

export const DEFAULT_ANTIGRAVITY_FALLBACK_MODELS: readonly AntigravityModelOption[] = Object.freeze([
  { id: "flash_lite", label: "Flash Lite", model: "Flash Lite" },
  { id: "flash", label: "Flash", model: "Flash" },
  { id: "pro", label: "Pro", model: "Pro" },
]);

const EFFORT_WORDS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  "extra-high": "XHigh",
  extra_high: "XHigh",
  max: "Max",
};

/**
 * Splits a display label like `"Gemini 4 Carbon (High)"` into `{ model, effort }`.
 */
export function splitAntigravityModelLabel(label: string): { model: string; effort?: string } {
  const trimmed = label.trim();
  const match = /^(.+?)\s*\(([^()]{1,24})\)$/.exec(trimmed);
  if (match) {
    const normalized = EFFORT_WORDS[match[2]!.trim().toLowerCase()];
    if (normalized) {
      return { model: match[1]!.trim(), effort: normalized };
    }
  }
  return { model: trimmed };
}

export function defaultIsUserPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // ESRCH (gone) or EPERM (recycled PID owned by another OS user): never ours.
    return false;
  }
}

export interface DiscoverAntigravityHubOptions {
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly isPidAlive?: (pid: number) => boolean;
}

/**
 * Returns all live `hub_*.json` entries ordered newest-first by `mtimeMs` so a
 * stale file never shadows the running Antigravity instance.
 */
export function listLiveAntigravityHubs(
  options: DiscoverAntigravityHubOptions = {},
): AntigravityHubConnection[] {
  const env = options.env ?? process.env;
  const home = options.home ?? env.OPENSCOUT_APP_HOME?.trim() ?? env.HOME?.trim() ?? homedir();
  const daemonDir = join(home, ".gemini", "antigravity", "daemon");
  if (!existsSync(daemonDir)) return [];

  const isAlive = options.isPidAlive ?? defaultIsUserPidAlive;
  let names: string[];
  try {
    names = readdirSync(daemonDir).filter((name) => HUB_FILE_RE.test(name));
  } catch {
    return [];
  }

  const candidates = names
    .map((name) => {
      const fullPath = join(daemonDir, name);
      try {
        return { fullPath, name, mtimeMs: statSync(fullPath).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((entry): entry is { fullPath: string; name: string; mtimeMs: number } => entry !== null)
    .sort((left, right) => right.mtimeMs - left.mtimeMs || left.name.localeCompare(right.name));

  const out: AntigravityHubConnection[] = [];
  for (const entry of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(entry.fullPath, "utf8")) as Record<string, unknown>;
      const pid = Number(parsed.pid);
      const httpPort = Number(parsed.httpPort);
      const httpsPort = parsed.httpsPort !== undefined ? Number(parsed.httpsPort) : undefined;
      const csrfToken = typeof parsed.csrfToken === "string" ? parsed.csrfToken.trim() : "";
      if (!Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65_535 || !csrfToken) {
        continue;
      }
      if (!Number.isInteger(pid) || pid <= 1 || !isAlive(pid)) {
        continue;
      }
      out.push({
        pid,
        httpPort,
        ...(httpsPort && Number.isInteger(httpsPort) && httpsPort > 0 ? { httpsPort } : {}),
        csrfToken,
        lsAddress: `127.0.0.1:${httpPort}`,
        hubFilePath: entry.fullPath,
        mtimeMs: entry.mtimeMs,
      });
    } catch {
      // Ignore half-written or malformed hub JSON.
    }
  }
  return out;
}

export function discoverLiveAntigravityHub(
  options: DiscoverAntigravityHubOptions = {},
): AntigravityHubConnection | null {
  return listLiveAntigravityHubs(options)[0] ?? null;
}

/**
 * Resolves the `agentapi` CLI invocation (either a standalone `agentapi` binary
 * or `/Applications/Antigravity.app/Contents/Resources/bin/language_server agentapi`)
 * together with `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` populated
 * from `env` or the newest live `hub_*.json`.
 */
export function resolveAntigravityAgentApiInvocation(
  options: DiscoverAntigravityHubOptions = {},
): {
  command: string;
  prefixArgs: string[];
  env: Record<string, string>;
  hub: AntigravityHubConnection | null;
} | null {
  const env = options.env ?? process.env;
  const home = options.home ?? env.OPENSCOUT_APP_HOME?.trim() ?? env.HOME?.trim() ?? homedir();

  let command: string | null = null;
  let prefixArgs: string[] = [];

  const explicit = env.OPENSCOUT_ANTIGRAVITY_AGENTAPI?.trim() || env.AGENTAPI_BIN?.trim();
  if (explicit) {
    command = explicit;
  } else {
    const homeBin = join(home, ".gemini", "antigravity", "bin", "agentapi");
    const pathDirs = (env.PATH ?? "").split(":").filter(Boolean);
    for (const dir of pathDirs) {
      const candidate = join(dir, "agentapi");
      if (existsSync(candidate)) {
        command = candidate;
        break;
      }
    }
    if (!command && existsSync(homeBin)) {
      command = homeBin;
    }
    if (!command) {
      for (const appRoot of ["/Applications", join(home, "Applications")]) {
        const bundledLs = join(appRoot, "Antigravity.app", "Contents", "Resources", "bin", "language_server");
        if (existsSync(bundledLs)) {
          command = bundledLs;
          prefixArgs = ["agentapi"];
          break;
        }
      }
    }
  }

  if (!command) return null;

  const explicitLs = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const explicitCsrf = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  const hub = explicitLs && explicitCsrf ? null : discoverLiveAntigravityHub({ ...options, env, home });
  const lsAddress = explicitLs || hub?.lsAddress || "";
  const csrfToken = explicitCsrf || hub?.csrfToken || "";

  const childEnv: Record<string, string> = {};
  if (lsAddress) childEnv.ANTIGRAVITY_LS_ADDRESS = lsAddress;
  if (csrfToken) childEnv.ANTIGRAVITY_CSRF_TOKEN = csrfToken;

  return {
    command,
    prefixArgs,
    env: childEnv,
    hub,
  };
}

/**
 * Queries the running Antigravity LanguageServer (`GetAvailableModels`) in the
 * exact sort order of Antigravity's model picker, falling back to the standard
 * tiers (`flash_lite`, `flash`, `pro`) when offline or unreachable.
 */
export async function fetchAntigravityAvailableModels(
  options: DiscoverAntigravityHubOptions & {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<{ live: boolean; models: readonly AntigravityModelOption[] }> {
  const env = options.env ?? process.env;
  const hub = discoverLiveAntigravityHub(options);
  const lsAddress = (env.ANTIGRAVITY_LS_ADDRESS?.trim() || hub?.lsAddress || "")
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim() || hub?.csrfToken || "";

  if (!lsAddress || !csrfToken) {
    return { live: false, models: DEFAULT_ANTIGRAVITY_FALLBACK_MODELS };
  }

  // Enforce loopback-only target before sending CSRF header.
  let url: URL;
  try {
    url = new URL(`http://${lsAddress}/exa.language_server_pb.LanguageServerService/GetAvailableModels`);
  } catch {
    return { live: false, models: DEFAULT_ANTIGRAVITY_FALLBACK_MODELS };
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "::1") {
    return { live: false, models: DEFAULT_ANTIGRAVITY_FALLBACK_MODELS };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { live: false, models: DEFAULT_ANTIGRAVITY_FALLBACK_MODELS };
  }

  try {
    const res = await fetchImpl(url.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-codeium-csrf-token": csrfToken,
      },
      body: "{}",
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { live: false, models: DEFAULT_ANTIGRAVITY_FALLBACK_MODELS };
    }
    const payload = (await res.json()) as {
      response?: {
        agentModelSorts?: Array<{ groups?: Array<{ modelIds?: unknown[] }> }>;
        models?: Record<string, { displayName?: unknown }>;
      };
    };
    const sorts = payload?.response?.agentModelSorts;
    const modelsMap = payload?.response?.models ?? {};
    const seen = new Set<string>();
    const models: AntigravityModelOption[] = [];

    if (Array.isArray(sorts)) {
      for (const sort of sorts) {
        for (const group of sort?.groups ?? []) {
          for (const rawId of group?.modelIds ?? []) {
            if (typeof rawId !== "string" || !MODEL_ID_RE.test(rawId) || seen.has(rawId)) continue;
            seen.add(rawId);
            const rawLabel = modelsMap[rawId]?.displayName;
            const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : rawId;
            const split = splitAntigravityModelLabel(label);
            models.push({
              id: rawId,
              label,
              model: split.model,
              ...(split.effort ? { effort: split.effort } : {}),
            });
            if (models.length >= MAX_MODELS) break;
          }
          if (models.length >= MAX_MODELS) break;
        }
        if (models.length >= MAX_MODELS) break;
      }
    }

    if (models.length === 0) {
      return { live: false, models: DEFAULT_ANTIGRAVITY_FALLBACK_MODELS };
    }
    return { live: true, models };
  } catch {
    return { live: false, models: DEFAULT_ANTIGRAVITY_FALLBACK_MODELS };
  }
}
