import {
  buildProvidersStatus,
  scoutSessionHostForNode,
  type NodeDefinition,
  type ProviderExecutionIdentity,
  type ProviderQuotaRead,
  type ProvidersStatusSnapshot,
  type TrustedPeerRecord,
} from "@openscout/protocol";
import type { MeshHarnessReadinessSummary } from "@openscout/runtime";
import { visibleMeshNodes } from "@openscout/runtime/mesh";
import { redactDiagnosticText } from "@openscout/runtime/diagnostic-report";
import { createMeshPeerFetch, trustedMeshPeerForBrokerUrl } from "@openscout/runtime/mesh-peer-client";

import {
  buildProviderUsageReport,
  type ProviderUsageFormatOptions,
  type ProviderUsageReport,
} from "../../../cli/commands/providers.ts";
import { providerPoolsFromUsageReport } from "../../../mcp/providers-service.ts";
import { stripTerminalControls } from "../../ui/terminal/plain.ts";
import { diagnoseLocalTrust, diagnoseRefusal } from "./access.ts";
import { resolveScoutMachines } from "./machine-selector.ts";
import { loadTrustedPeers, renderMeshFix } from "./overview.ts";
import {
  MeshPeerHttpError,
  isTimeoutError,
  loadScoutMachineInventory,
  readMeshPeerJson,
  withinDeadline,
  type ScoutRecentDeps,
} from "./recent.ts";

export const MESH_PROVIDER_QUOTAS_PATH = "/v1/mesh/provider-quotas";
export const MESH_PROVIDER_QUOTAS_TIMEOUT_MS = 8_000;
export const ALL_HOSTS_PROVIDER_QUOTAS_TIMEOUT_MS = 5_000;

export type RemoteProviderQuotaRead = ProviderQuotaRead & {
  nodeId?: string;
  harnesses?: MeshHarnessReadinessSummary[];
};

export type MachineProviderUsageResult = {
  host: string;
  nodeId: string;
  local: boolean;
  usage: ProviderUsageReport;
  harnesses: MeshHarnessReadinessSummary[];
};

export type FleetHostProviderUsage =
  | {
      host: string;
      nodeId: string;
      local: boolean;
      status: "ok";
      usage: ProviderUsageReport;
      providerStatus: ProvidersStatusSnapshot;
      harnesses: MeshHarnessReadinessSummary[];
    }
  | {
      host: string;
      nodeId: string;
      local: boolean;
      status: "error";
      error: string;
      fix?: string;
      fixOn?: "this machine" | "that machine";
    };

export type FleetProviderUsageReport = {
  schema: "scout.fleet-provider-usage/v1";
  generatedAt: number;
  hosts: FleetHostProviderUsage[];
};

const EMPTY_IDENTITY: ProviderExecutionIdentity = {
  sessionId: null,
  harness: null,
  providerId: null,
  model: null,
  accountId: null,
  endpointId: null,
};

function resolveSingleMachine(nodes: readonly NodeDefinition[], reference: string): NodeDefinition {
  const matches = resolveScoutMachines(nodes, reference);
  if (matches.length === 1) return matches[0]!;
  throw new Error(
    `Machine "${reference}" matches ${matches.length} nodes; use an exact node id: ${matches.map((node) => node.id).join(", ")}.`,
  );
}

function peerErrorText(error: unknown): string {
  const text = stripTerminalControls(error instanceof Error ? error.message : String(error));
  return redactDiagnosticText(text).replace(/\s+/g, " ").trim().slice(0, 240);
}

function formatPeerError(node: NodeDefinition, timeoutMs: number, error: unknown): Error {
  if (error instanceof MeshPeerHttpError) {
    const refusal = diagnoseRefusal(error);
    if (refusal) {
      return new Error(`${node.name ?? node.id} (${node.id}): ${refusal.cause}. Next: ${renderMeshFix(refusal)}.`);
    }
  }
  const reported = isTimeoutError(error) ? new Error(`no answer in ${timeoutMs / 1_000}s`) : error;
  const message = peerErrorText(reported);
  return new Error(`${node.name ?? node.id} (${node.id}): ${message}.`);
}

function parseRemoteProviderQuotasPayload(value: unknown, expectedNodeId: string): RemoteProviderQuotaRead {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid or unsupported provider quotas response");
  }
  const payload = value as RemoteProviderQuotaRead;
  if (payload.schema !== "scout.provider-quotas/v1" || !Array.isArray(payload.windows)) {
    throw new Error("invalid or unsupported provider quotas response");
  }
  if (payload.nodeId !== undefined && payload.nodeId !== expectedNodeId) {
    throw new Error(`provider quotas identity mismatch: expected ${expectedNodeId}, received ${String(payload.nodeId)}`);
  }
  return payload;
}

function normalizeHarnesses(raw: unknown): MeshHarnessReadinessSummary[] {
  if (!Array.isArray(raw)) return [];
  const items: MeshHarnessReadinessSummary[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Partial<MeshHarnessReadinessSummary>;
    if (typeof rec.harness !== "string" || !rec.harness) continue;
    items.push({
      harness: rec.harness,
      total: typeof rec.total === "number" && Number.isFinite(rec.total) ? rec.total : 0,
      online: typeof rec.online === "number" && Number.isFinite(rec.online) ? rec.online : 0,
      working: typeof rec.working === "number" && Number.isFinite(rec.working) ? rec.working : 0,
      lastSeenAt: typeof rec.lastSeenAt === "number" && Number.isFinite(rec.lastSeenAt) ? rec.lastSeenAt : null,
    });
  }
  return items;
}

export async function readProviderUsageOnMachine(
  machine: string,
  deps: ScoutRecentDeps & ProviderUsageFormatOptions & {
    readLocalUsage: () => Promise<ProviderUsageReport>;
    trustedPeers?: readonly TrustedPeerRecord[] | null;
  },
): Promise<MachineProviderUsageResult> {
  const timeoutMs = deps.timeoutMs ?? MESH_PROVIDER_QUOTAS_TIMEOUT_MS;
  const [{ localNode, knownNodes }, peers] = await Promise.all([
    loadScoutMachineInventory({ ...deps, timeoutMs: Math.min(timeoutMs, 3_000) }),
    deps.trustedPeers !== undefined
      ? Promise.resolve(deps.trustedPeers)
      : loadTrustedPeers(deps, Math.min(timeoutMs, 3_000)),
  ]);
  const allNodes = Object.values({ ...knownNodes, [localNode.id]: localNode });
  const node = resolveSingleMachine(allNodes, machine);
  const host = scoutSessionHostForNode(node);

  if (node.id === localNode.id) {
    const usage = await deps.readLocalUsage();
    return { host, nodeId: node.id, local: true, usage, harnesses: [] };
  }

  const trusted = (url: string) => peers ? trustedMeshPeerForBrokerUrl(url, allNodes, peers) : undefined;
  const peerFetch = deps.peerFetch ?? createMeshPeerFetch({
    log: () => {},
    expectedPeerKeyId: (url) => trusted(url)?.keyId,
    expectedPeerTlsPin: (url) => trusted(url)?.tlsSpkiFingerprint,
  });

  try {
    const payload = await withinDeadline(timeoutMs, (signal) =>
      readMeshPeerJson(node, `${MESH_PROVIDER_QUOTAS_PATH}?limit=200`, {
        peerFetch,
        signal,
        timeoutMs,
        label: "provider quotas",
        errorDetail: true,
        parse: (value) => parseRemoteProviderQuotasPayload(value, node.id),
      }));
    const usage: ProviderUsageReport = {
      ...buildProviderUsageReport(payload, deps),
      origin: "runtime",
    };
    return {
      host,
      nodeId: node.id,
      local: false,
      usage,
      harnesses: normalizeHarnesses(payload.harnesses),
    };
  } catch (error) {
    throw formatPeerError(node, timeoutMs, error);
  }
}

export async function readProviderUsageAllHosts(
  deps: ScoutRecentDeps & ProviderUsageFormatOptions & {
    readLocalUsage: () => Promise<ProviderUsageReport>;
    trustedPeers?: readonly TrustedPeerRecord[] | null;
  },
): Promise<FleetProviderUsageReport> {
  const timeoutMs = deps.timeoutMs ?? ALL_HOSTS_PROVIDER_QUOTAS_TIMEOUT_MS;
  const now = deps.now ?? Date.now();
  const [{ localNode, knownNodes }, peers] = await Promise.all([
    loadScoutMachineInventory({ ...deps, timeoutMs: Math.min(timeoutMs, 3_000) }),
    deps.trustedPeers !== undefined
      ? Promise.resolve(deps.trustedPeers)
      : loadTrustedPeers(deps, Math.min(timeoutMs, 3_000)),
  ]);

  const allNodes = Object.values({ ...knownNodes, [localNode.id]: localNode });
  const selected = Object.values(visibleMeshNodes(
    Object.fromEntries(allNodes.map((node) => [node.id, node])),
    { localNodeId: localNode.id, now },
  ));

  const hosts = await Promise.all(selected.map(async (node): Promise<FleetHostProviderUsage> => {
    const host = scoutSessionHostForNode(node);
    const local = node.id === localNode.id;

    if (local) {
      try {
        const usage = await withinDeadline(timeoutMs, () => deps.readLocalUsage());
        const pools = providerPoolsFromUsageReport(usage);
        const providerStatus = buildProvidersStatus({ pools, identity: EMPTY_IDENTITY, watches: [], now });
        return { host, nodeId: node.id, local, status: "ok", usage, providerStatus, harnesses: [] };
      } catch (error) {
        return {
          host,
          nodeId: node.id,
          local,
          status: "error",
          error: peerErrorText(error),
          fix: "scout doctor",
          fixOn: "this machine",
        };
      }
    }

    const localTrust = peers ? diagnoseLocalTrust(node, allNodes, peers) : null;
    if (localTrust) {
      return {
        host,
        nodeId: node.id,
        local,
        status: "error",
        error: localTrust.cause,
        fix: localTrust.next,
        fixOn: localTrust.fixOn,
      };
    }

    const trusted = (url: string) => peers ? trustedMeshPeerForBrokerUrl(url, allNodes, peers) : undefined;
    const peerFetch = deps.peerFetch ?? createMeshPeerFetch({
      log: () => {},
      expectedPeerKeyId: (url) => trusted(url)?.keyId,
      expectedPeerTlsPin: (url) => trusted(url)?.tlsSpkiFingerprint,
    });

    try {
      const payload = await withinDeadline(timeoutMs, (signal) =>
        readMeshPeerJson(node, `${MESH_PROVIDER_QUOTAS_PATH}?limit=200`, {
          peerFetch,
          signal,
          timeoutMs,
          label: "provider quotas",
          errorDetail: true,
          parse: (value) => parseRemoteProviderQuotasPayload(value, node.id),
        }));
      const usage: ProviderUsageReport = {
        ...buildProviderUsageReport(payload, { ...deps, now }),
        origin: "runtime",
      };
      const pools = providerPoolsFromUsageReport(usage);
      const providerStatus = buildProvidersStatus({ pools, identity: EMPTY_IDENTITY, watches: [], now });
      return {
        host,
        nodeId: node.id,
        local,
        status: "ok",
        usage,
        providerStatus,
        harnesses: normalizeHarnesses(payload.harnesses),
      };
    } catch (error) {
      if (error instanceof MeshPeerHttpError) {
        const refusal = diagnoseRefusal(error);
        if (refusal) {
          return {
            host,
            nodeId: node.id,
            local,
            status: "error",
            error: refusal.cause,
            fix: refusal.next,
            fixOn: refusal.fixOn,
          };
        }
      }
      const reported = isTimeoutError(error) ? new Error(`no answer in ${timeoutMs / 1_000}s`) : error;
      return {
        host,
        nodeId: node.id,
        local,
        status: "error",
        error: peerErrorText(reported),
        fix: "scout mesh doctor",
        fixOn: "this machine",
      };
    }
  }));

  hosts.sort((a, b) =>
    Number(b.local) - Number(a.local)
    || Number(b.status === "ok") - Number(a.status === "ok")
    || a.host.localeCompare(b.host));

  return {
    schema: "scout.fleet-provider-usage/v1",
    generatedAt: now,
    hosts,
  };
}

export function renderFleetProviderUsageText(report: FleetProviderUsageReport): string {
  const lines: string[] = [`Fleet provider quotas (${report.hosts.length} ${report.hosts.length === 1 ? "host" : "hosts"}):`];
  for (const entry of report.hosts) {
    const tag = entry.local ? `${entry.host} (local)` : entry.host;
    if (entry.status === "error") {
      lines.push("", `${tag} — unavailable: ${entry.error}${entry.fix ? ` (fix: ${entry.fix})` : ""}`);
      continue;
    }
    const harnessNote = entry.harnesses.length > 0
      ? ` · harnesses: ${entry.harnesses.map((h) => `${h.harness} (${h.online}/${h.total} online${h.working ? `, ${h.working} working` : ""})`).join(", ")}`
      : "";
    lines.push("", `${tag} · ${entry.usage.availability}${harnessNote}`);
    if (entry.usage.providers.length === 0) {
      lines.push("  No observed provider quota windows (unknown is not zero).");
      continue;
    }
    for (const pool of entry.usage.providers) {
      const windowSummary = pool.windows.map((w) =>
        `${w.label} ${Math.round(w.percentRemaining)}% rem${w.resetIn ? ` (resets ${w.resetIn})` : ""}${w.freshness.stale ? " STALE" : ""}`,
      ).join(" · ");
      lines.push(`  ${pool.label}${pool.plan ? ` (${pool.plan})` : ""}: ${windowSummary}`);
    }
  }
  return lines.join("\n");
}
