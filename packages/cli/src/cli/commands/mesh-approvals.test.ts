import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TrustedPeerRecord } from "@openscout/protocol";
import { readMeshApprovalsConfig } from "@openscout/runtime";

import type { ScoutCommandContext } from "../context.ts";
import { resolveTrustedPeer, runMeshApprovalsCommand } from "./mesh-approvals.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function peer(keyId: string, label: string, nodeId?: string, patch: Partial<TrustedPeerRecord> = {}): TrustedPeerRecord {
  return {
    keyId,
    publicKey: "",
    fingerprint: `osc1:${keyId.slice(0, 4)}-${keyId.slice(4, 8)}`,
    label,
    ...(nodeId ? { nodeId } : {}),
    tier: "control",
    grantedVia: "sas",
    grantedAt: 1,
    ...patch,
  };
}

const PEERS = [
  peer("3be4111db2778fd5aaaa", "arts-mini", "arts-mini-openscout"),
  peer("9c01aa22bb33cc44dddd", "air", "air-openscout"),
  peer("ffff000011112222eeee", "old", "old-openscout", { revokedAt: 5 }),
  peer("1111222233334444aaaa", "observer-only", "obs-openscout", { tier: "observe" }),
  peer("2222333344445555bbbb", "expired-box", "exp-openscout", { expiresAt: 50 }),
];

function makeContext() {
  const values: unknown[] = [];
  const context = {
    output: {
      writeText: () => {},
      writeValue: (value: unknown) => { values.push(value); },
    },
  } as unknown as ScoutCommandContext;
  return { context, values };
}

describe("mesh approvals peer reference", () => {
  test("label, node id, short node name and key prefix all resolve", () => {
    expect(resolveTrustedPeer(PEERS, "arts-mini").keyId).toBe("3be4111db2778fd5aaaa");
    expect(resolveTrustedPeer(PEERS, "air-openscout").label).toBe("air");
    expect(resolveTrustedPeer(PEERS, "3be4111d").label).toBe("arts-mini");
  });

  test("revoked or unknown peers are refused", () => {
    expect(() => resolveTrustedPeer(PEERS, "old")).toThrow("no trusted peer");
    expect(() => resolveTrustedPeer(PEERS, "3be4")).toThrow("no trusted peer");
  });

  test("share --all-trusted and --all enable all active control-tier trusted peers, and unshare --all clears them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mesh-approvals-cli-"));
    tempDirs.push(dir);
    const configPath = join(dir, "mesh-approvals.json");
    const { context } = makeContext();

    await runMeshApprovalsCommand(context, ["share", "--all-trusted"], {
      configPath,
      listPeers: async () => PEERS,
      now: () => 100,
    });
    expect(readMeshApprovalsConfig(configPath).share).toEqual([
      "3be4111db2778fd5aaaa",
      "9c01aa22bb33cc44dddd",
    ]);

    await runMeshApprovalsCommand(context, ["unshare", "--all"], {
      configPath,
      listPeers: async () => PEERS,
      now: () => 100,
    });
    expect(readMeshApprovalsConfig(configPath).share).toEqual([]);

    await runMeshApprovalsCommand(context, ["share", "--all"], {
      configPath,
      listPeers: async () => PEERS,
      now: () => 100,
    });
    expect(readMeshApprovalsConfig(configPath).share).toEqual([
      "3be4111db2778fd5aaaa",
      "9c01aa22bb33cc44dddd",
    ]);
  });
});
