import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudePlugin, createScoutRuntime } from "@openscout/adapters";
import { MeshForwarder, meshPlugin } from "@openscout/mesh";
import { createV2MeshBridge, loadOrCreateV2MeshIdentity, targetOnHost } from "./v2-mesh-bridge.js";

const MOCK_CLAUDE_BIN = join(import.meta.dir, "..", "..", "adapters", "src", "testing", "mock-claude-cli.ts");
chmodSync(MOCK_CLAUDE_BIN, 0o755);

describe("Seam 3: v2-mesh-bridge (two-node Ed25519 + real-stdio zero-LLM Claude mock)", () => {
  test("persists 0600 Ed25519 identity across restarts, dispatches alpha -> beta over signed HTTP, and awaits completion from alpha", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam3-mesh-"));
    const prevBin = process.env.OPENSCOUT_CLAUDE_BIN;
    const prevState = process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
    process.env.OPENSCOUT_CLAUDE_BIN = MOCK_CLAUDE_BIN;
    process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = join(dir, "mock-state");

    // 1. Verify persistent 0600 Ed25519 identity reloads identical keyId + publicKey across restart.
    const idPathA = join(dir, "alpha-mesh-id.json");
    const idPathB = join(dir, "beta-mesh-id.json");
    const idA1 = loadOrCreateV2MeshIdentity("alpha", idPathA);
    const idA2 = loadOrCreateV2MeshIdentity("alpha", idPathA);
    expect(idA2.keyId).toBe(idA1.keyId);
    expect(idA2.publicKey).toBe(idA1.publicKey);
    expect(statSync(idPathA).mode & 0o777).toBe(0o600);

    // 2. Boot Node Beta with real-stdio mock Claude plugin + isolated mesh listener.
    const runtimeB = createScoutRuntime({
      localNodeId: "beta",
      storePath: join(dir, "beta.sqlite"),
      plugins: [claudePlugin({ provider: { claudeDir: join(dir, "beta-claude") } })],
    });
    const bridgeB = createV2MeshBridge({
      nodeId: "beta",
      identityFilePath: idPathB,
      runtime: runtimeB,
      listenPort: 0,
    });
    bridgeB.syncTrustedPeer({
      nodeId: "alpha",
      label: "alpha",
      baseUrl: "http://127.0.0.1:1",
      keyId: idA1.keyId,
      publicKey: idA1.publicKey,
      trustState: "trusted",
    });

    // 3. Boot Node Alpha with MeshForwarder wired directly into its ScoutRuntime.
    const forwarderA = new MeshForwarder({ identity: idA1 });
    const runtimeA = createScoutRuntime({
      localNodeId: "alpha",
      storePath: join(dir, "alpha.sqlite"),
      forwarder: forwarderA,
      plugins: [],
    });
    runtimeA.registry.use(meshPlugin(runtimeA.store));
    const bridgeA = createV2MeshBridge({
      nodeId: "alpha",
      identityFilePath: idPathA,
      runtime: runtimeA,
    });
    if (!bridgeB.listenUrl) throw new Error("Missing Beta listener");
    bridgeA.syncTrustedPeer({
      nodeId: "beta",
      label: "beta",
      baseUrl: bridgeB.listenUrl,
      keyId: bridgeB.identity.keyId,
      publicKey: bridgeB.identity.publicKey,
      trustState: "trusted",
    });

    try {
      // Dispatch from Alpha to Beta over Ed25519 signed mesh and await completion directly from Alpha!
      const res = await bridgeA.dispatchRemote({
        target: targetOnHost({ kind: "project", dir, harness: "claude" }, "beta"),
        body: "REMEMBER:MESH_SEAM3",
        senderId: "art",
        requestId: "seam3-mesh-req-1",
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      const done = await bridgeA.waitForRemoteFlight(res.flight.id, 5_000);
      expect(done?.state).toBe("completed");
      expect(done?.output).toBe("ACK:MESH_SEAM3");
      // Sender on Beta MUST be qualified with verified peer nodeId!
      expect(done?.senderId).toBe("mesh:alpha:art");

      // Revoking trust on Beta immediately blocks subsequent dispatches from Alpha!
      bridgeB.syncTrustedPeer({
        nodeId: "alpha",
        label: "alpha",
        baseUrl: "http://127.0.0.1:1",
        keyId: idA1.keyId,
        publicKey: idA1.publicKey,
        trustState: "revoked",
      });
      const blocked = await bridgeA.dispatchRemote({
        target: targetOnHost({ kind: "project", dir, harness: "claude" }, "beta"),
        body: "should fail after revoke",
        senderId: "art",
        requestId: "seam3-mesh-req-2",
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.error.code).toBe("remote_rejected");
    } finally {
      await bridgeA.shutdown();
      await bridgeB.shutdown();
      await runtimeA.shutdown();
      await runtimeB.shutdown();
      if (prevBin === undefined) delete process.env.OPENSCOUT_CLAUDE_BIN;
      else process.env.OPENSCOUT_CLAUDE_BIN = prevBin;
      if (prevState === undefined) delete process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
      else process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = prevState;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
