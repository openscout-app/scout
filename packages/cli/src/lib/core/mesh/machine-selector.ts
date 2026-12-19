import {
  normalizeMachineHostName,
  scoutNodeMatchesSessionHost,
  scoutSessionHostForNode,
  type NodeDefinition,
} from "@openscout/protocol";
import { isDormantMeshNode } from "@openscout/runtime/mesh";

function rawHost(value?: string): string {
  return value?.trim().toLowerCase().replace(/\.+$/, "") ?? "";
}

function normalizedBrokerUrl(node: NodeDefinition): string | null {
  const trimmed = node.brokerUrl?.trim().replace(/\/+$/, "");
  return trimmed ? trimmed.toLowerCase() : null;
}

function nodeRecency(node: NodeDefinition): number | null {
  const seen = node.lastSeenAt ?? node.registeredAt;
  return typeof seen === "number" && Number.isFinite(seen) ? seen : null;
}

/**
 * When multiple nodes match at the same rank, prefer active (non-dormant) nodes
 * and collapse duplicate records sharing the exact same broker URL when one is
 * strictly newer. Never collapses distinct live peers or timestamp-less fixtures.
 */
function preferActiveMatches(matches: NodeDefinition[], now = Date.now()): NodeDefinition[] {
  if (matches.length <= 1) return matches;
  const active = matches.filter((node) => !isDormantMeshNode(node, now));
  const pool = active.length > 0 ? active : matches;
  if (pool.length <= 1) return pool;

  const bestByUrl = new Map<string, { node: NodeDefinition; seen: number }>();
  for (const node of pool) {
    const url = normalizedBrokerUrl(node);
    const seen = nodeRecency(node);
    if (!url || seen === null) continue;
    const prior = bestByUrl.get(url);
    if (!prior || seen > prior.seen) {
      bestByUrl.set(url, { node, seen });
    }
  }
  return pool.filter((node) => {
    const url = normalizedBrokerUrl(node);
    const seen = nodeRecency(node);
    if (!url || seen === null) return true;
    const best = bestByUrl.get(url);
    return !best || seen >= best.seen;
  });
}

/**
 * Rank machine matches consistently with `resolveMeshHost`:
 * 1. Exact node id
 * 2. Exact derived session host label (`scoutSessionHostForNode`)
 * 3. Exact display name, hostName, or normalized hostName
 * 4. Normalized session-host alias or alphanumeric token match
 */
export function resolveScoutMachines(
  nodes: readonly NodeDefinition[],
  reference: string,
  options: { now?: number } = {},
): NodeDefinition[] {
  const needle = reference.trim().toLowerCase();
  const wanted = rawHost(reference);
  const byId = nodes.find((node) => node.id.toLowerCase() === needle);
  if (byId) return [byId];

  const labelled = wanted.length > 0
    ? nodes.filter((node) => rawHost(scoutSessionHostForNode(node)) === wanted)
    : [];
  if (labelled.length) return preferActiveMatches(labelled, options.now);

  const names = (node: NodeDefinition): string[] => [node.name, node.hostName]
    .filter((value): value is string => Boolean(value))
    .flatMap((value) => [rawHost(value), normalizeMachineHostName(value)]);
  const exact = wanted.length > 0
    ? nodes.filter((node) => names(node).includes(wanted))
    : [];
  if (exact.length) return preferActiveMatches(exact, options.now);

  const fallback = nodes.filter((node) =>
    scoutNodeMatchesSessionHost(node, reference)
    || names(node).some((name) => name.split(/[^a-z0-9]+/).includes(needle)));
  if (fallback.length) return preferActiveMatches(fallback, options.now);

  throw new Error(`Unknown machine "${reference}". Known machines: ${nodes.map((node) => `${node.name} (${node.id})`).join(", ") || "none"}.`);
}
