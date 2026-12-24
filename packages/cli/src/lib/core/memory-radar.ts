import {
  MEMORY_RADAR_LIMITS as limits, MEMORY_RADAR_SCHEMA, isMemoryRadarScope,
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
type FleetResponse = Omit<MemoryRadarMergeResult, "dropped"> & {
  scope: MemoryRadarScope;
  nextCursor?: string;
};

export function isRadarCursor(value: string) {
  return typeof value === "string" && /^\d{1,64}$/.test(value) && Number.isSafeInteger(Number(value));
}

function validateRadarOptions(query: RadarQuery) {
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

function validHost(host: MemoryRadarHostReport) {
  return typeof host?.hostId === "string" && host.hostId.length > 0 && isCount(host.digestCount)
    && (host.status === "live" || host.status === "unreachable"
      || (host.status === "cloud_fallback" && host.ageMs !== undefined && isCount(host.ageMs)));
}

function validHeader(header: MemoryRadarHeader, scope: string) {
  return header?.scope === scope && !("body" in header) && typeof header.pointer === "string" && typeof header.hostId === "string"
    && typeof header.title === "string" && typeof header.trust === "string" && isCount(header.bytes)
    && isCount(header.writtenAt) && (header.expiresAt === undefined || isCount(header.expiresAt));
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
  const maxBytes = query.maxBytes ?? limits.defaultMaxBytes;
  if (response?.schema !== MEMORY_RADAR_SCHEMA || response.scope !== query.scope
    || !Array.isArray(response.hosts) || !response.hosts.length || !response.hosts.every(validHost)
    || !Array.isArray(response.headers) || response.headers.length > (query.maxHeaders ?? limits.defaultMaxHeaders)
    || !response.headers.every(header => validHeader(header, query.scope)
      && response.hosts.some(host => host.hostId === header.hostId && host.status !== "unreachable"))
    || !isCount(response.totalBytes) || response.totalBytes > maxBytes || typeof response.truncated !== "boolean"
    || (response.nextCursor !== undefined && !isRadarCursor(response.nextCursor))) {
    throw new ScoutCliError("Invalid fleet memory radar response. Check the local runtime version.");
  }
  const { scope, hosts, headers, totalBytes: bytes, truncated, nextCursor } = response;
  return { scope, headers, hosts, bytes, maxBytes, truncated, nextCursor };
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
  validateRadarOptions(query);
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
  return stripTerminalControls(value).replace(/[\n\u2028\u2029]/g, " ");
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
