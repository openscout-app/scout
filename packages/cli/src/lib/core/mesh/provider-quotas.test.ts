import { describe, expect, test } from "bun:test";
import type { NodeDefinition, ProviderQuotaRead, TrustedPeerRecord } from "@openscout/protocol";

import type { ProviderUsageReport } from "../../../cli/commands/providers.ts";
import {
  MESH_PROVIDER_QUOTAS_PATH,
  readProviderUsageAllHosts,
  readProviderUsageOnMachine,
  renderFleetProviderUsageText,
} from "./provider-quotas.ts";

const NOW = 1_770_000_000_000;

const LOCAL_NODE: NodeDefinition = {
  id: "local-box-openscout",
  meshId: "openscout",
  name: "local-box",
  hostName: "local-box.local",
  advertiseScope: "mesh",
  brokerUrl: "http://127.0.0.1:43110",
  registeredAt: NOW - 10_000,
  lastSeenAt: NOW - 1_000,
};

const PEER_NODE: NodeDefinition = {
  id: "peer-box-openscout",
  meshId: "openscout",
  name: "peer-box",
  hostName: "peer-box.local",
  advertiseScope: "mesh",
  brokerUrl: "https://peer-box.mesh.example:43110",
  registeredAt: NOW - 10_000,
  lastSeenAt: NOW - 1_000,
};

const PEER_TRUST: TrustedPeerRecord = {
  keyId: "a".repeat(64),
  publicKey: "pub",
  fingerprint: "osc1:aaaa-bbbb",
  label: "peer-box",
  nodeId: PEER_NODE.id,
  tier: "control",
  grantedVia: "sas",
  grantedAt: NOW - 50_000,
};

function sampleLocalUsage(): ProviderUsageReport {
  return {
    schema: "scout.provider-usage/v1",
    origin: "runtime",
    availability: "available",
    refresh: "not_requested",
    coverage: { endpointsScanned: 1, truncated: false },
    generatedAt: NOW,
    generatedAtIso: new Date(NOW).toISOString(),
    generatedAtLocal: "now",
    providers: [
      {
        poolId: "local-claude",
        identity: {
          provider: "claude",
          accountId: "acct-1",
          userId: null,
          endpointId: "ep-1",
          sessionId: null,
          harness: "claude",
          transport: "claude_stream_json",
        },
        routingProviderId: "claude",
        id: "claude",
        label: "Claude",
        plan: "max",
        windows: [
          {
            facts: {
              id: "w-1",
              source: "provider_reported",
              provider: "claude",
              label: "5h",
              usedPercent: 25,
              percentRemaining: 75,
              capturedAt: NOW - 5_000,
              ageMs: 5_000,
              observationSource: "public_adapter.observeQuota",
            },
            label: "5h",
            usedPercent: 25,
            percentRemaining: 75,
            windowMs: 18_000_000,
            resetAt: NOW + 3_600_000,
            resetAtIso: new Date(NOW + 3_600_000).toISOString(),
            resetAtLocal: "later",
            resetIn: "in 1h",
            source: "public_adapter.observeQuota",
            freshness: {
              capturedAt: NOW - 5_000,
              capturedAtIso: new Date(NOW - 5_000).toISOString(),
              ageMs: 5_000,
              label: "5s ago",
              stale: false,
            },
          },
        ],
      },
    ],
  };
}

function samplePeerPayload(): ProviderQuotaRead & {
  nodeId: string;
  harnesses: Array<{ harness: string; total: number; online: number; working: number; lastSeenAt: number }>;
} {
  return {
    schema: "scout.provider-quotas/v1",
    nodeId: PEER_NODE.id,
    generatedAt: NOW,
    availability: "available",
    refresh: "not_requested",
    coverage: { endpointsScanned: 2, truncated: false },
    windows: [
      {
        id: "w-peer-1",
        source: "provider_reported",
        provider: "openai",
        label: "5h",
        usedPercent: 10,
        percentRemaining: 90,
        planType: "pro",
        capturedAt: NOW - 2_000,
        ageMs: 2_000,
        observationSource: "public_adapter.observeQuota",
        harness: "codex",
        endpointId: "ep-peer-1",
      },
    ],
    harnesses: [
      { harness: "codex", total: 2, online: 2, working: 1, lastSeenAt: NOW - 2_000 },
    ],
  };
}

describe("mesh provider quotas", () => {
  test("reads a single remote host's quotas and harness readiness via /v1/mesh/provider-quotas", async () => {
    const requestedPaths: string[] = [];
    const result = await readProviderUsageOnMachine("peer-box", {
      now: NOW,
      readLocalUsage: async () => sampleLocalUsage(),
      trustedPeers: [PEER_TRUST],
      inventory: {
        localNode: LOCAL_NODE,
        knownNodes: { [LOCAL_NODE.id]: LOCAL_NODE, [PEER_NODE.id]: PEER_NODE },
      },
      peerFetch: async (_baseUrl, path) => {
        requestedPaths.push(path);
        return new Response(JSON.stringify(samplePeerPayload()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(requestedPaths).toEqual([`${MESH_PROVIDER_QUOTAS_PATH}?limit=200`]);
    expect(result.local).toBe(false);
    expect(result.nodeId).toBe(PEER_NODE.id);
    expect(result.usage.providers).toHaveLength(1);
    expect(result.usage.providers[0]?.windows[0]?.percentRemaining).toBe(90);
    expect(result.harnesses).toEqual([
      { harness: "codex", total: 2, online: 2, working: 1, lastSeenAt: NOW - 2_000 },
    ]);
  });

  test("fans out across all visible mesh hosts in parallel and renders fleet text", async () => {
    const offlinePeer: NodeDefinition = {
      id: "offline-box-openscout",
      meshId: "openscout",
      name: "offline-box",
      hostName: "offline-box.local",
      advertiseScope: "mesh",
      brokerUrl: "https://offline-box.mesh.example:43110",
      registeredAt: NOW - 10_000,
      lastSeenAt: NOW - 1_000,
    };
    const offlineTrust: TrustedPeerRecord = {
      ...PEER_TRUST,
      keyId: "b".repeat(64),
      label: "offline-box",
      nodeId: offlinePeer.id,
    };

    const fleet = await readProviderUsageAllHosts({
      now: NOW,
      readLocalUsage: async () => sampleLocalUsage(),
      trustedPeers: [PEER_TRUST, offlineTrust],
      inventory: {
        localNode: LOCAL_NODE,
        knownNodes: {
          [LOCAL_NODE.id]: LOCAL_NODE,
          [PEER_NODE.id]: PEER_NODE,
          [offlinePeer.id]: offlinePeer,
        },
      },
      peerFetch: async (baseUrl) => {
        if (baseUrl === PEER_NODE.brokerUrl) {
          return new Response(JSON.stringify(samplePeerPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("ECONNREFUSED");
      },
    });

    expect(fleet.schema).toBe("scout.fleet-provider-usage/v1");
    expect(fleet.hosts).toHaveLength(3);
    expect(fleet.hosts[0]).toMatchObject({ host: "local-box", local: true, status: "ok" });
    expect(fleet.hosts[1]).toMatchObject({ host: "peer-box", local: false, status: "ok" });
    expect(fleet.hosts[2]).toMatchObject({ host: "offline-box", local: false, status: "error" });

    const rendered = renderFleetProviderUsageText(fleet);
    expect(rendered).toContain("Fleet provider quotas (3 hosts):");
    expect(rendered).toContain("local-box (local)");
    expect(rendered).toContain("peer-box");
    expect(rendered).toContain("harnesses: codex (2/2 online, 1 working)");
    expect(rendered).toContain("offline-box — unavailable");
  });
});
