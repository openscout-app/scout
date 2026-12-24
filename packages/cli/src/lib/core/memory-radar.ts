import { stripVTControlCharacters } from "node:util";
import {
  MEMORY_RADAR_LIMITS as limits, MEMORY_RADAR_SCHEMA,
  isMemoryRadarPointer, isMemoryRadarScope, memoryRadarHeaderByteLength,
  type MemoryRadarHeader, type MemoryRadarHostReport, type MemoryRadarMergeResult,
  type MemoryRadarQuery, type MemoryRadarScope,
} from "@openscout/protocol";
import { isLocalBrokerOrigin, requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import { ScoutCliError } from "../shared/errors.ts";
import { stripTerminalControls } from "../ui/terminal/plain.ts";

export const FLEET_SCOPE_ERROR = "Fleet memory radar requires a repo:*, workspace:*, role:* or room:* scope.";
type RadarQuery = Omit<MemoryRadarQuery, "scope"> & { scope: string };

// The fleet route returns a merge, not the single-host MemoryRadarResponse.
type FleetResponse = MemoryRadarMergeResult & {
  scope: MemoryRadarScope;
  nextCursor?: string;
};

export function isRadarCursor(value: string) {
  return typeof value === "string" && /^\d{1,64}$/.test(value) && Number.isSafeInteger(Number(value));
}

export function validateRadarOptions(query: RadarQuery) {
  if (query.sinceCursor !== undefined && !isRadarCursor(query.sinceCursor)) {
    throw new ScoutCliError("Invalid memory radar cursor. Use a numeric updatedAt watermark.");
  }
  for (const [flag, value, cap] of [
    ["--max-headers", query.maxHeaders, limits.maxHeadersCap],
    ["--max-bytes", query.maxBytes, limits.maxHeadersCap * limits.maxHeaderBytes],
    ["--timeout", query.fanoutTimeoutMs, 5000],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > cap)) {
      throw new ScoutCliError(`${flag} must be an integer from 1 to ${cap}.`);
    }
  }
}

function isCount(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

const RESPONSE_FIELDS = ["schema", "scope", "headers", "hosts", "totalBytes", "truncated", "dropped", "nextCursor"];
const HOST_FIELDS = ["hostId", "status", "lastSeenAt", "ageMs", "digestCount", "error"] as const;
const HEADER_FIELDS = [
  "id", "scope", "kind", "title", "summary", "hostId", "revision", "trust",
  "writtenAt", "expiresAt", "contentSha256", "bytes", "pointer",
] as const;

function onlyFields(value: unknown, fields: readonly string[]) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null)
    && Reflect.ownKeys(value).every(key => typeof key === "string" && fields.includes(key));
}

// Rebuild decoded JSON from the named fields, never spread a received object.
function pickFields<T extends object>(value: T, fields: readonly (keyof T)[]): T {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])) as T;
}

function isTime(value: number) {
  return isCount(value) && value <= 8_640_000_000_000_000;
}

function isText(value: string, limit: number) {
  return typeof value === "string" && value.length <= limit && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}

function validHost(host: MemoryRadarHostReport) {
  return onlyFields(host, HOST_FIELDS) && isMemoryRadarPointer(host.hostId)
    && ["live", "cloud_fallback", "unreachable"].includes(host.status) && isCount(host.digestCount)
    && (host.lastSeenAt === undefined || isTime(host.lastSeenAt))
    && (host.ageMs === undefined || isCount(host.ageMs))
    && (host.status !== "cloud_fallback" || host.ageMs !== undefined)
    && (host.error === undefined || isText(host.error, 512));
}

function validHeader(header: MemoryRadarHeader, scope: string) {
  return onlyFields(header, HEADER_FIELDS) && header.scope === scope
    && isMemoryRadarPointer(header.id) && isMemoryRadarPointer(header.hostId) && isMemoryRadarPointer(header.pointer)
    && ["concept", "clue", "decision", "summary"].includes(header.kind)
    && ["operator", "receipt", "agent"].includes(header.trust)
    && isText(header.title, 512) && header.title.trim().length > 0 && isText(header.summary, 2048)
    && (header.revision === undefined || isCount(header.revision))
    && isTime(header.writtenAt)
    && (header.expiresAt === undefined || (isTime(header.expiresAt) && header.expiresAt > header.writtenAt))
    && isCount(header.bytes) && header.bytes <= limits.maxFetchPayloadBytes
    && typeof header.contentSha256 === "string" && /^[0-9a-f]{64}$/.test(header.contentSha256)
    && memoryRadarHeaderByteLength(header) <= limits.maxHeaderBytes;
}

type FleetPage = Pick<FleetResponse, "scope" | "headers" | "hosts" | "truncated" | "nextCursor"> & {
  bytes: number;
  maxBytes: number;
};

export async function fetchLocalFleetMemoryRadar(
  query: RadarQuery,
  { env = process.env, timeoutMs = 15_000 }: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<FleetPage> {
  if (!isMemoryRadarScope(query.scope)) throw new ScoutCliError(FLEET_SCOPE_ERROR);
  validateRadarOptions(query);
  const url = env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  if (!URL.canParse(url) || !isLocalBrokerOrigin(new URL(url))) {
    throw new ScoutCliError("Fleet memory radar requires a local runtime.");
  }
  const params = new URLSearchParams({ scope: query.scope });
  for (const key of ["sinceCursor", "maxHeaders", "maxBytes", "fanoutTimeoutMs"] as const) {
    if (query[key] !== undefined) params.set(key, String(query[key]));
  }
  let response: FleetResponse;
  try {
    response = await requestScoutBrokerJson<FleetResponse>(url, `/v1/memory/radar?${params}`, {
      env, socketPath: env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      method: "GET", signal: AbortSignal.timeout(timeoutMs), redirect: "error",
    });
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      switch (error.status) {
        case 401:
        case 403: throw new ScoutCliError("Fleet memory radar requires local operator access.");
        case 404: throw new ScoutCliError("The local runtime does not support fleet memory radar.");
        case 400: throw new ScoutCliError("Invalid fleet memory radar query or scope.");
        default: throw new ScoutCliError(`Fleet memory radar failed on the local runtime (HTTP ${error.status}).`);
      }
    }
    throw new ScoutCliError("Local runtime unreachable for fleet memory radar. Check it with scout doctor.");
  }
  return fleetPage(response, query);
}

function fleetPage(response: FleetResponse, query: RadarQuery): FleetPage {
  const invalid = "Invalid fleet memory radar response. Check the local runtime version.";
  const maxBytes = query.maxBytes ?? limits.defaultMaxBytes;
  if (!onlyFields(response, RESPONSE_FIELDS) || response.schema !== MEMORY_RADAR_SCHEMA || response.scope !== query.scope
    || !Array.isArray(response.hosts) || !response.hosts.length || response.hosts.length > 65
    || !response.hosts.every(validHost)
    || !Array.isArray(response.headers) || response.headers.length > (query.maxHeaders ?? limits.defaultMaxHeaders)
    || typeof response.truncated !== "boolean"
    || (response.nextCursor !== undefined && (response.truncated || !isRadarCursor(response.nextCursor)))) {
    throw new ScoutCliError(invalid);
  }
  const hosts = response.hosts.map(host => pickFields(host, HOST_FIELDS));
  const byHost = new Map(hosts.map(host => [host.hostId, host.status]));
  if (byHost.size !== hosts.length) throw new ScoutCliError(invalid);
  const headers = response.headers.map(header => {
    if (!validHeader(header, query.scope) || !byHost.has(header.hostId) || byHost.get(header.hostId) === "unreachable") {
      throw new ScoutCliError(invalid);
    }
    return pickFields(header, HEADER_FIELDS);
  });
  const bytes = headers.reduce((sum, header) => sum + memoryRadarHeaderByteLength(header), 0);
  if (bytes !== response.totalBytes || bytes > maxBytes) throw new ScoutCliError(invalid);
  return { scope: response.scope, headers, hosts, bytes, maxBytes, truncated: response.truncated, nextCursor: response.nextCursor };
}

type LocalHeader = {
  pointer: string; title: string; trust: string; updatedAt: number; bytes: number; expiresAt: number | null;
};

type LocalRadarStore = {
  activeRadarEntries(scope: string, since: number, now: number): Iterable<{
    id: string; title: string; trust: string; updatedAt: number; body: string; ttlAt: number | null;
  }>;
};

export function localMemoryRadar(query: RadarQuery, store: LocalRadarStore) {
  const { scope, maxHeaders = limits.defaultMaxHeaders, maxBytes = limits.defaultMaxBytes } = query;
  const headers: LocalHeader[] = [];
  let bytes = 0;
  let watermark = Number(query.sinceCursor ?? -1);
  for (const entry of store.activeRadarEntries(scope, watermark, Date.now())) {
    const header = {
      pointer: entry.id, title: entry.title, trust: entry.trust, updatedAt: entry.updatedAt,
      bytes: Buffer.byteLength(entry.body), expiresAt: entry.ttlAt,
    };
    const cost = Buffer.byteLength(JSON.stringify(header));
    // A trust-ranked prefix can omit older writes. Never advance past them.
    if (headers.length === maxHeaders || bytes + cost > maxBytes) {
      return { scope, headers, bytes, maxBytes, truncated: true };
    }
    bytes += cost;
    watermark = Math.max(watermark, entry.updatedAt);
    headers.push(header);
  }
  return { scope, headers, bytes, maxBytes, truncated: false, nextCursor: watermark >= 0 ? String(watermark) : undefined };
}

function printable(value: string) {
  return stripTerminalControls(stripVTControlCharacters(value))
    .replace(/[\n\u2028\u2029]/g, " ").replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function renderMemoryRadar(page: ReturnType<typeof localMemoryRadar> | FleetPage) {
  const lines = [
    `scope=${printable(page.scope)} headers=${page.headers.length} bytes=${page.bytes}/${page.maxBytes} truncated=${page.truncated}`
      + (page.nextCursor ? ` nextCursor=${printable(page.nextCursor)}` : ""),
  ];
  if ("hosts" in page) {
    for (const host of page.hosts) {
      lines.push(`host=${printable(host.hostId)} ${host.status}`
        + (host.status === "cloud_fallback" ? ` stale age=${host.ageMs}ms` : "")
        + ` digests=${host.digestCount}`);
    }
  }
  for (const header of page.headers) {
    const host = "hostId" in header ? ` hostId=${printable(header.hostId)}` : "";
    const updatedAt = "writtenAt" in header ? header.writtenAt : header.updatedAt;
    lines.push(`pointer=${printable(header.pointer)}${host}  ${printable(header.title)}`
      + `  trust=${printable(header.trust)} updatedAt=${updatedAt} bytes=${header.bytes} expiresAt=${header.expiresAt ?? "-"}`);
  }
  return lines.join("\n");
}
