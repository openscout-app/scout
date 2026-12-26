// Seam 3 Bridge: Wires @openscout/mesh (Ed25519 asymmetric auth, replay floor, hop-loop guard,
// origin-side waitForFlight) onto the broker's shared v2 ScoutRuntime.
// Private Ed25519 keys stay strictly in a 0600 identity file — NEVER persisted in SQLite `peers`.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DeliveryRequest, DispatchResult, Flight, Peer, SessionTarget } from "@openscout/core";
import {
  exportPrivateKeyPem,
  generateMeshIdentity,
  importMeshIdentity,
  MeshForwarder,
  meshPlugin,
  startMeshServer,
  type MeshIdentity,
} from "@openscout/mesh";
import type { ScoutRuntime } from "@openscout/adapters";

interface PersistedMeshIdentity {
  readonly version: 1;
  readonly nodeId: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly publicKey: string;
}

export interface V2MeshBridgeOptions {
  readonly nodeId: string;
  readonly identityFilePath: string;
  readonly runtime: ScoutRuntime;
  /** Optional isolated port to serve inbound signed /v2/mesh/* requests (0 for ephemeral, omit to skip listener). */
  readonly listenPort?: number;
  readonly listenHost?: string;
}

export interface V2MeshBridge {
  readonly identity: MeshIdentity;
  readonly forwarder: MeshForwarder;
  readonly listenUrl: string | null;
  syncTrustedPeer(peer: {
    readonly nodeId: string;
    readonly label: string;
    readonly baseUrl: string;
    readonly keyId: string;
    readonly publicKey: string;
    readonly trustState?: Peer["trustState"];
  }): Peer;
  dispatchRemote(req: DeliveryRequest): Promise<DispatchResult>;
  waitForRemoteFlight(flightId: string, timeoutMs?: number): Promise<Flight | null>;
  shutdown(): Promise<void>;
}

export function loadOrCreateV2MeshIdentity(nodeId: string, filePath: string): MeshIdentity {
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedMeshIdentity>;
      if (
        parsed.version === 1
        && parsed.nodeId === nodeId
        && typeof parsed.keyId === "string"
        && typeof parsed.privateKeyPem === "string"
      ) {
        return importMeshIdentity(parsed.nodeId, parsed.keyId, parsed.privateKeyPem);
      }
    } catch {
      // Regenerate below if corrupt.
    }
  }

  mkdirSync(dirname(filePath), { recursive: true });
  const fresh = generateMeshIdentity(nodeId);
  const record: PersistedMeshIdentity = {
    version: 1,
    nodeId: fresh.nodeId,
    keyId: fresh.keyId,
    privateKeyPem: exportPrivateKeyPem(fresh.privateKey),
    publicKey: fresh.publicKey,
  };
  writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Non-fatal on filesystems without POSIX chmod.
  }
  return fresh;
}

export function createV2MeshBridge(options: V2MeshBridgeOptions): V2MeshBridge {
  const identity = loadOrCreateV2MeshIdentity(options.nodeId, options.identityFilePath);
  const forwarder = new MeshForwarder({ identity });

  // Register MeshSessionResolver on the shared runtime's Registry if not already mounted.
  if (!options.runtime.registry.getResolvers().some((r) => r.id === "mesh.remote")) {
    options.runtime.registry.use(meshPlugin(options.runtime.store));
  }

  const meshServer =
    typeof options.listenPort === "number"
      ? startMeshServer({
          pipeline: options.runtime.pipeline,
          identity,
          port: options.listenPort,
          hostname: options.listenHost ?? "127.0.0.1",
        })
      : null;

  return {
    identity,
    forwarder,
    listenUrl: meshServer?.url ?? null,

    syncTrustedPeer(peer) {
      return options.runtime.store.upsertPeer({
        nodeId: peer.nodeId,
        label: peer.label,
        baseUrl: peer.baseUrl,
        keyId: peer.keyId,
        publicKey: peer.publicKey,
        trustState: peer.trustState ?? "trusted",
        lastSeenAt: Date.now(),
      });
    },

    dispatchRemote(req) {
      return options.runtime.pipeline.dispatch(req);
    },

    waitForRemoteFlight(flightId, timeoutMs = 30_000) {
      return options.runtime.pipeline.waitForFlight(flightId, timeoutMs);
    },

    async shutdown() {
      await meshServer?.stop();
    },
  };
}

/** Build a host-qualified target cleanly for cross-host v2 mesh dispatch. */
export function targetOnHost(target: SessionTarget, host: string): SessionTarget {
  return { ...target, host };
}
