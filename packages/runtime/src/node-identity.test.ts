import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { testTempDir } from "./test-support/temp-directory.js";
import {
  buildSignedNodeCard,
  canonicalJson,
  canonicalMeshNodeId,
  ensureNodeIdentityPqSigning,
  inspectNodeIdentity,
  inspectNodeIdentityStatus,
  loadOrCreateNodeIdentity,
  loadOrCreateStableNodeQualifier,
  nodeFingerprint,
  nodeIdentityPath,
  nodeKeyId,
  readStableLocalNodeId,
  readStableNodeQualifier,
  resolveNodeIdentityHome,
  resolveNodeIdentitySupportDirectory,
  resolveStableLocalNodeId,
  signNodePayload,
  stripBonjourCollisionSuffix,
  verifyNodeSignature,
  verifySignedNodeCard,
} from "./node-identity.js";
import { MESH_PQ_REQUESTS_CAPABILITY, nativeMlDsa65Available, nodeCardPostQuantumRefusal, signNodePayloadPq, verifyNodeSignaturePq } from "./node-identity-wire.js";
import { testNodeIdentity } from "./test-helpers/pq-node-identity.js";

function tempSupportDirectory(): string {
  return testTempDir("openscout-node-identity-test-");
}

describe("node identity", () => {
  test("creates and persists an Ed25519 identity with restrictive permissions", () => {
    const dir = tempSupportDirectory();
    const identity = loadOrCreateNodeIdentity(dir);
    expect(identity.version).toBe(1);
    expect(identity.publicKey.length).toBeGreaterThan(0);
    expect(identity.privateKey.length).toBeGreaterThan(0);

    const mode = statSync(join(dir, "node-identity.json")).mode & 0o777;
    expect(mode).toBe(0o600);

    const reloaded = loadOrCreateNodeIdentity(dir);
    expect(reloaded.publicKey).toBe(identity.publicKey);
    expect(reloaded.privateKey).toBe(identity.privateKey);
  });

  test("fingerprint is stable, prefixed, and derived from the public key", () => {
    const dir = tempSupportDirectory();
    const identity = loadOrCreateNodeIdentity(dir);
    const fingerprint = nodeFingerprint(identity.publicKey);
    expect(fingerprint).toMatch(/^osc1:[a-z2-7]{4}-[a-z2-7]{4}$/);
    expect(nodeFingerprint(identity.publicKey)).toBe(fingerprint);

    const other = loadOrCreateNodeIdentity(tempSupportDirectory());
    expect(nodeFingerprint(other.publicKey)).not.toBe(fingerprint);
  });

  test("strips Bonjour collision suffixes and canonicalizes node IDs", () => {
    expect(stripBonjourCollisionSuffix("Arts-Mac-mini-372.local")).toBe("Arts-Mac-mini.local");
    expect(stripBonjourCollisionSuffix("Arachs-Mac-mini-292.local")).toBe("Arachs-Mac-mini.local");
    expect(stripBonjourCollisionSuffix("air-6.local")).toBe("air.local");
    expect(stripBonjourCollisionSuffix("arachs-mac-mini-292-local-openscout")).toBe("arachs-mac-mini-local-openscout");
    expect(stripBonjourCollisionSuffix("arts-mac-mini-57-local")).toBe("arts-mac-mini-local");
    expect(stripBonjourCollisionSuffix("ocean-iron")).toBe("ocean-iron");

    expect(canonicalMeshNodeId("arachs-mac-mini-292-local-openscout")).toBe("arachs-mac-mini-local-openscout");
    expect(canonicalMeshNodeId("arts-mac-mini-769-local-openscout")).toBe("arts-mac-mini-local-openscout");
    expect(canonicalMeshNodeId("air-6-local-openscout")).toBe("air-local-openscout");
    expect(canonicalMeshNodeId("ocean-iron-openscout")).toBe("ocean-iron-openscout");
  });

  test("persists routing authority across hostname collision suffix drift", () => {
    const dir = tempSupportDirectory();

    expect(loadOrCreateStableNodeQualifier("Arts-Mac-mini-372.local", dir))
      .toBe("arts-mac-mini-local");
    expect(loadOrCreateStableNodeQualifier("Arts-Mac-mini-419.local", dir))
      .toBe("arts-mac-mini-local");
    expect(readStableNodeQualifier(dir)).toBe("arts-mac-mini-local");

    expect(resolveStableLocalNodeId({
      nodeName: "Arts-Mac-mini-476.local",
      meshId: "openscout",
      supportDirectory: dir,
    })).toBe("arts-mac-mini-local-openscout");
  });

  test("migrates a persisted collision-suffixed routing authority", () => {
    const dir = tempSupportDirectory();
    const identity = loadOrCreateNodeIdentity(dir);
    const path = nodeIdentityPath(dir);
    writeFileSync(path, `${JSON.stringify({
      ...identity,
      nodeQualifier: "arts-mac-mini-372-local",
    }, null, 2)}\n`);

    expect(loadOrCreateStableNodeQualifier("Arts-Mac-mini-419.local", dir))
      .toBe("arts-mac-mini-local");
    const persisted = JSON.parse(readFileSync(path, "utf8")) as { nodeQualifier?: string };
    expect(persisted.nodeQualifier).toBe("arts-mac-mini-local");
  });

  test("an explicit node id still overrides persisted default authority", () => {
    const dir = tempSupportDirectory();
    expect(resolveStableLocalNodeId({
      configuredNodeId: "operator-pinned-node",
      nodeName: "Arts-Mac-mini-476.local",
      meshId: "openscout",
      supportDirectory: dir,
    })).toBe("operator-pinned-node");
    expect(readStableNodeQualifier(dir)).toBe("arts-mac-mini-local");
  });

  test("signs and verifies payloads; rejects wrong keys and tampering", () => {
    const identity = loadOrCreateNodeIdentity(tempSupportDirectory());
    const other = loadOrCreateNodeIdentity(tempSupportDirectory());

    const signature = signNodePayload(identity, "hello mesh");
    expect(verifyNodeSignature(identity.publicKey, "hello mesh", signature)).toBe(true);
    expect(verifyNodeSignature(identity.publicKey, "hello mesh!", signature)).toBe(false);
    expect(verifyNodeSignature(other.publicKey, "hello mesh", signature)).toBe(false);
    expect(verifyNodeSignature(identity.publicKey, "hello mesh", "not-base64!!")).toBe(false);
  });

  test("canonicalJson sorts keys recursively", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }))
      .toBe('{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
  });

  test("signed node cards verify and detect tampering", () => {
    const identity = loadOrCreateNodeIdentity(tempSupportDirectory());
    const card = buildSignedNodeCard(identity, {
      nodeId: "arts-mac-mini-local-openscout",
      label: "Art's Mac Mini",
      version: "0.9.0",
      capabilities: ["control", "observe"],
      endpoints: ["http://192.168.18.9:43110"],
    });

    expect(card.fingerprint).toBe(nodeFingerprint(identity.publicKey));
    expect(card.keyId).toBe(nodeKeyId(identity.publicKey));
    expect(card.keyId).toMatch(/^[0-9a-f]{64}$/);
    expect(card.capabilities).toEqual(identity.pqSigning ? ["control", MESH_PQ_REQUESTS_CAPABILITY, "observe"] : ["control", "observe"]);
    expect(card.expiresAt).toBeGreaterThan(card.issuedAt);
    expect(verifySignedNodeCard(card)).toBe(true);

    expect(verifySignedNodeCard({ ...card, label: "Evil Mini" })).toBe(false);
    expect(verifySignedNodeCard({ ...card, endpoints: ["http://10.0.0.99:43110"] })).toBe(false);
    expect(verifySignedNodeCard({ ...card, keyId: nodeKeyId(loadOrCreateNodeIdentity(tempSupportDirectory()).publicKey) })).toBe(false);

    const other = loadOrCreateNodeIdentity(tempSupportDirectory());
    expect(verifySignedNodeCard({ ...card, publicKey: other.publicKey })).toBe(false);
  });

  test("cards with a tls attestation round-trip; malformed tls is rejected (§11.2)", () => {
    const identity = loadOrCreateNodeIdentity(tempSupportDirectory());
    const pin = "a".repeat(64);
    const card = buildSignedNodeCard(identity, {
      nodeId: "tls-node",
      label: "TLS Node",
      version: "0.9.0",
      capabilities: ["observe"],
      endpoints: ["https://192.168.18.9:43111"],
      tls: { spkiFingerprint: pin },
    });
    expect(card.tls).toEqual({ spkiFingerprint: pin });
    expect(verifySignedNodeCard(card)).toBe(true);

    // The tls field is signed: tampering with the pin fails verification.
    expect(verifySignedNodeCard({ ...card, tls: { spkiFingerprint: "b".repeat(64) } })).toBe(false);

    // Runtime validation of the pin shape — a pin is only ever stored from a
    // well-formed, signature-valid card.
    expect(verifySignedNodeCard({ ...card, tls: { spkiFingerprint: "A".repeat(64) } })).toBe(false);
    expect(verifySignedNodeCard({ ...card, tls: { spkiFingerprint: "abc" } })).toBe(false);
    expect(verifySignedNodeCard({ ...card, tls: { spkiFingerprint: "g".repeat(64) } })).toBe(false);
    expect(verifySignedNodeCard({ ...card, tls: {} as never })).toBe(false);
    expect(verifySignedNodeCard({ ...card, tls: null as never })).toBe(false);
  });

  test("cross-version cards verify both directions (§11.2)", () => {
    const identity = loadOrCreateNodeIdentity(tempSupportDirectory());
    const fields = {
      nodeId: "versioned-node",
      label: "Versioned",
      version: "0.9.0",
      capabilities: ["observe"],
      endpoints: ["http://192.168.18.9:43110"],
    };

    // P1.5 code verifies a P1 (tls-absent) card.
    const p1Card = buildSignedNodeCard(identity, fields);
    expect(p1Card.tls).toBeUndefined();
    expect(verifySignedNodeCard(p1Card)).toBe(true);

    // A P1 verifier — which recomputes canonicalJson over ALL present fields —
    // accepts a P1.5 (tls-present) card: the extra field is simply hashed.
    const p15Card = buildSignedNodeCard(identity, { ...fields, tls: { spkiFingerprint: "c".repeat(64) } });
    const { signature, ...unsigned } = p15Card;
    expect(verifyNodeSignature(p15Card.publicKey, canonicalJson(unsigned), signature)).toBe(true);
    expect(verifySignedNodeCard(p15Card)).toBe(true);
  });

  test("expired cards are rejected", () => {
    const identity = loadOrCreateNodeIdentity(tempSupportDirectory());
    const issuedAt = Date.now() - 48 * 60 * 60 * 1_000;
    const card = buildSignedNodeCard(identity, {
      nodeId: "old-node",
      label: "Old",
      version: "0.9.0",
      capabilities: ["observe"],
      endpoints: [],
    }, issuedAt);
    expect(verifySignedNodeCard(card)).toBe(false);
    expect(verifySignedNodeCard(card, issuedAt + 1_000)).toBe(true);
  });

  test("refuses a corrupt identity file", () => {
    const dir = tempSupportDirectory();
    writeFileSync(join(dir, "node-identity.json"), '{"version":2}\n', "utf8");
    expect(() => loadOrCreateNodeIdentity(dir)).toThrow(/Corrupt node identity/);
  });

  test("stored file is JSON with no plaintext key material beyond the identity", () => {
    const dir = tempSupportDirectory();
    const identity = loadOrCreateNodeIdentity(dir);
    const stored = JSON.parse(readFileSync(join(dir, "node-identity.json"), "utf8"));
    expect(stored.publicKey).toBe(identity.publicKey);
    expect(Object.keys(stored).sort()).toEqual(["createdAt", "origin", "pqSigning", "privateKey", "publicKey", "version"]);
    expect(stored.origin).toEqual({ reason: "new", at: stored.createdAt });
    expect(stored.pqSigning.algorithm).toBe("ml-dsa-65");
  });

  test("hybrid Ed25519 + ML-DSA-65 node cards detect PQ tampering and upgrade legacy identities in place", () => {
    const dir = tempSupportDirectory();
    const identity = loadOrCreateNodeIdentity(dir);
    expect(identity.pqSigning?.algorithm).toBe("ml-dsa-65");

    const card = buildSignedNodeCard(identity, {
      nodeId: "node-pq",
      label: "Studio",
      version: "0.2.0",
      capabilities: ["mesh"],
      endpoints: ["https://100.64.0.1:43110"],
    });
    expect(card.pqSigning?.algorithm).toBe("ml-dsa-65");
    expect(card.pqSignature?.algorithm).toBe("ml-dsa-65");
    expect(verifySignedNodeCard(card)).toBe(true);

    // Tampering with pqSignature fails verification
    const badPqSig = {
      ...card,
      pqSignature: { algorithm: "ml-dsa-65" as const, signature: Buffer.alloc(3309, 7).toString("base64") },
    };
    expect(verifySignedNodeCard(badPqSig)).toBe(false);

    // Legacy Ed25519-only identity file loads cleanly and upgrades in place without rotating Ed25519
    const legacyDir = tempSupportDirectory();
    const { pqSigning: _omit, ...legacyOnly } = identity;
    writeFileSync(join(legacyDir, "node-identity.json"), JSON.stringify(legacyOnly, null, 2), { mode: 0o600 });
    const loadedLegacy = loadOrCreateNodeIdentity(legacyDir);
    expect(loadedLegacy.pqSigning).toBeUndefined();
    const upgraded = ensureNodeIdentityPqSigning(legacyDir);
    expect(upgraded.publicKey).toBe(legacyOnly.publicKey);
    expect(upgraded.pqSigning?.algorithm).toBe("ml-dsa-65");
  });

  test("prefers the live macOS Application Support identity when scoutd runs there without env override", () => {
    const fakeHome = tempSupportDirectory();
    const stateDir = join(fakeHome, ".openscout", "state");
    const appSupportDir = join(fakeHome, "Library", "Application Support", "OpenScout");

    // 1. Both directories have node-identity.json, but the live broker wrote .host-info to Application Support.
    loadOrCreateNodeIdentity(stateDir);
    loadOrCreateNodeIdentity(appSupportDir);
    writeFileSync(join(appSupportDir, ".host-info"), JSON.stringify({ updatedAtMs: 2_000 }), "utf8");

    expect(
      resolveNodeIdentitySupportDirectory({ env: {}, platform: "darwin", home: fakeHome }),
    ).toBe(appSupportDir);

    // 2. Once ~/.openscout/state has a newer .host-info, it wins automatically.
    writeFileSync(join(stateDir, ".host-info"), JSON.stringify({ updatedAtMs: 3_000 }), "utf8");
    expect(
      resolveNodeIdentitySupportDirectory({ env: {}, platform: "darwin", home: fakeHome }),
    ).toBe(stateDir);

    // 3. Explicit env overrides and non-darwin platforms always honor the standard state path.
    expect(
      resolveNodeIdentitySupportDirectory({
        env: { OPENSCOUT_SUPPORT_DIRECTORY: stateDir },
        platform: "darwin",
        home: fakeHome,
      }),
    ).toBe(stateDir);
    expect(
      resolveNodeIdentitySupportDirectory({ env: {}, platform: "linux", home: fakeHome }),
    ).toBe(stateDir);
  });
});

describe("node identity home", () => {
  // A fake prod host: the user's home is a temp dir, so the standard stores
  // (~/.openscout/state, ~/Library/Application Support/OpenScout) and the
  // identity home (~/.openscout/identity) all live under it.
  function fakeHost(platform: NodeJS.Platform = "darwin") {
    const home = tempSupportDirectory();
    const location = { env: { HOME: home, OPENSCOUT_INSTANCE: "prod" }, platform, home };
    return {
      home,
      location,
      stateDir: join(home, ".openscout", "state"),
      appSupportDir: join(home, "Library", "Application Support", "OpenScout"),
      identityDir: join(home, ".openscout", "identity"),
      identityFile: join(home, ".openscout", "identity", "node-identity.json"),
    };
  }

  // Writes a legacy identity straight into a store, the way older builds did.
  function seedLegacy(dir: string) {
    return loadOrCreateNodeIdentity(dir);
  }

  test("identity status exposes only a bounded finding and never creates a key", () => {
    const host = fakeHost();
    expect(inspectNodeIdentityStatus(host.location)).toBe("unknown");
    expect(existsSync(host.identityFile)).toBe(false);
    loadOrCreateNodeIdentity(undefined, host.location);
    expect(inspectNodeIdentityStatus(host.location)).toBe("consistent");
    seedLegacy(host.appSupportDir);
    expect(inspectNodeIdentityStatus(host.location)).toBe("legacy-conflict");
  });

  test("resolves the identity home beside the stores, not inside them", () => {
    const host = fakeHost();
    const resolved = resolveNodeIdentityHome(host.location);
    expect(resolved.canonical).toBe(true);
    expect(resolved.directory).toBe(host.identityDir);
    expect(resolved.legacyDirectories).toEqual([host.stateDir, host.appSupportDir]);

    // The service's store (launchd points at Application Support) resolves to the same home.
    expect(resolveNodeIdentityHome({ ...host.location, supportDirectory: host.appSupportDir }).directory)
      .toBe(host.identityDir);
    // A relocated Scout home keeps its own identity home and never reaches into the user's stores.
    const relocated = join(host.home, "sandbox");
    const sandboxed = resolveNodeIdentityHome({ ...host.location, env: { ...host.location.env, OPENSCOUT_HOME: relocated } });
    expect(sandboxed.directory).toBe(join(relocated, "identity"));
    expect(sandboxed.legacyDirectories).toEqual([join(relocated, "state")]);
    // A custom store and a non-prod instance keep the identity in the store, as before.
    const custom = join(host.home, "custom-store");
    expect(resolveNodeIdentityHome({ ...host.location, supportDirectory: custom }))
      .toEqual({ directory: custom, canonical: false, legacyDirectories: [] });
    const dev = resolveNodeIdentityHome({ ...host.location, env: { HOME: host.home, OPENSCOUT_INSTANCE: "dev" } });
    expect(dev.canonical).toBe(false);
  });

  test("uses the identity in the identity home when present, ignoring legacy stores", () => {
    const host = fakeHost();
    const canonical = loadOrCreateNodeIdentity(undefined, host.location);
    seedLegacy(host.stateDir);
    seedLegacy(host.appSupportDir);

    expect(loadOrCreateNodeIdentity(undefined, host.location).publicKey).toBe(canonical.publicKey);
    expect(loadOrCreateNodeIdentity(host.appSupportDir, host.location).publicKey).toBe(canonical.publicKey);
    expect(nodeIdentityPath(undefined, host.location)).toBe(host.identityFile);
  });

  test("adopts a legacy identity from Application Support", () => {
    const host = fakeHost();
    const legacy = seedLegacy(host.appSupportDir);

    const loaded = loadOrCreateNodeIdentity(undefined, host.location);
    expect(loaded.publicKey).toBe(legacy.publicKey);
    expect(loaded.privateKey).toBe(legacy.privateKey);
    const stored = JSON.parse(readFileSync(host.identityFile, "utf8"));
    expect(stored.origin).toMatchObject({ reason: "adopted", from: join(host.appSupportDir, "node-identity.json") });
    expect(statSync(host.identityFile).mode & 0o777).toBe(0o600);
    expect(statSync(host.identityDir).mode & 0o777).toBe(0o700);
    // Legacy files stay where they were.
    expect(existsSync(join(host.appSupportDir, "node-identity.json"))).toBe(true);
  });

  test("adopts a legacy identity from ~/.openscout/state", () => {
    const host = fakeHost();
    const legacy = seedLegacy(host.stateDir);

    // A read finds the legacy file without writing anything.
    expect(nodeIdentityPath(undefined, host.location)).toBe(join(host.stateDir, "node-identity.json"));
    expect(existsSync(host.identityFile)).toBe(false);

    expect(loadOrCreateNodeIdentity(undefined, host.location).publicKey).toBe(legacy.publicKey);
    expect(nodeIdentityPath(undefined, host.location)).toBe(host.identityFile);
    expect(JSON.parse(readFileSync(host.identityFile, "utf8")).origin.reason).toBe("adopted");
  });

  test("with both legacy stores present, adopts the one the old resolver chose", () => {
    // Plain shell, no live-broker evidence: ~/.openscout/state wins.
    const plain = fakeHost();
    const plainState = seedLegacy(plain.stateDir);
    seedLegacy(plain.appSupportDir);
    expect(loadOrCreateNodeIdentity(undefined, plain.location).publicKey).toBe(plainState.publicKey);

    // The live broker wrote .host-info to Application Support last: it wins.
    const live = fakeHost();
    seedLegacy(live.stateDir);
    const liveAppSupport = seedLegacy(live.appSupportDir);
    writeFileSync(join(live.appSupportDir, ".host-info"), JSON.stringify({ updatedAtMs: 2_000 }), "utf8");
    expect(loadOrCreateNodeIdentity(undefined, live.location).publicKey).toBe(liveAppSupport.publicKey);

    // The service, launched with OPENSCOUT_SUPPORT_DIRECTORY at Application Support, adopts that store's key.
    const service = fakeHost();
    seedLegacy(service.stateDir);
    const serviceAppSupport = seedLegacy(service.appSupportDir);
    const serviceLocation = {
      ...service.location,
      env: { ...service.location.env, OPENSCOUT_SUPPORT_DIRECTORY: service.appSupportDir },
    };
    expect(loadOrCreateNodeIdentity(undefined, serviceLocation).publicKey).toBe(serviceAppSupport.publicKey);
    // Every later process on the host, whatever store it opens, now gets that one key.
    expect(loadOrCreateNodeIdentity(undefined, service.location).publicKey).toBe(serviceAppSupport.publicKey);
    expect(inspectNodeIdentity(service.location).conflictingLegacyFiles)
      .toEqual([join(service.stateDir, "node-identity.json")]);
  });

  test("mints a new identity only when no identity exists anywhere, and marks it", () => {
    const host = fakeHost();
    const created = loadOrCreateNodeIdentity(undefined, host.location);
    const stored = JSON.parse(readFileSync(host.identityFile, "utf8"));
    expect(stored.publicKey).toBe(created.publicKey);
    expect(stored.origin).toEqual({ reason: "new", at: stored.createdAt });
    expect(statSync(host.identityDir).mode & 0o777).toBe(0o700);
    expect(existsSync(join(host.stateDir, "node-identity.json"))).toBe(false);

    const report = inspectNodeIdentity(host.location);
    expect(report.path).toBe(host.identityFile);
    expect(report.origin?.reason).toBe("new");
    expect(report.keyId).toBe(nodeKeyId(created.publicKey));
  });

  test("refuses to mint a new key while an unreadable legacy identity exists", () => {
    const host = fakeHost();
    mkdirSync(host.stateDir, { recursive: true });
    writeFileSync(join(host.stateDir, "node-identity.json"), '{"version":2}\n', "utf8");
    expect(() => loadOrCreateNodeIdentity(undefined, host.location)).toThrow(/Refusing to create a new node identity/);
    expect(existsSync(host.identityFile)).toBe(false);
  });

  test("the identity survives deleting the store it was adopted from", () => {
    const host = fakeHost();
    const original = seedLegacy(host.stateDir);
    expect(loadOrCreateNodeIdentity(undefined, host.location).publicKey).toBe(original.publicKey);

    // A reinstall recreates ~/.openscout/state; another store still holds a different key.
    rmSync(host.stateDir, { recursive: true, force: true });
    seedLegacy(host.appSupportDir);

    expect(loadOrCreateNodeIdentity(undefined, host.location).publicKey).toBe(original.publicKey);
    expect(readNodeIdentityKey(host)).toBe(original.publicKey);
    expect(inspectNodeIdentity(host.location).conflictingLegacyFiles)
      .toEqual([join(host.appSupportDir, "node-identity.json")]);
  });

  test("the stable qualifier is written to the identity home, not the legacy store", () => {
    const host = fakeHost();
    seedLegacy(host.stateDir);
    expect(loadOrCreateStableNodeQualifier("Host-12.local", host.stateDir, host.location)).toBe("host-local");
    expect(JSON.parse(readFileSync(host.identityFile, "utf8")).nodeQualifier).toBe("host-local");
    expect(JSON.parse(readFileSync(join(host.stateDir, "node-identity.json"), "utf8")).nodeQualifier).toBeUndefined();
  });

  test("reads the node id a runtime on this host starts with, without creating an identity", () => {
    const host = fakeHost();
    expect(readStableLocalNodeId("openscout", host.location)).toBeNull();
    expect(existsSync(host.identityFile)).toBe(false);
    loadOrCreateStableNodeQualifier("Studio-Mac-372.local", undefined, host.location);
    // The runtime's own derivation, over the same file.
    for (const meshId of ["openscout", "Lab Mesh", ""]) {
      expect(readStableLocalNodeId(meshId, host.location)).toBe(resolveStableLocalNodeId({
        nodeName: "renamed-host", meshId, supportDirectory: host.identityDir,
      }));
    }
    expect(readStableLocalNodeId("openscout", host.location)).toBe("studio-mac-local-openscout");
  });

  test("non-darwin prod adopts from ~/.openscout/state and the old XDG store", () => {
    const host = fakeHost("linux");
    const xdgDir = join(host.home, ".local", "share", "openscout");
    const legacy = seedLegacy(xdgDir);
    expect(loadOrCreateNodeIdentity(undefined, host.location).publicKey).toBe(legacy.publicKey);
    expect(existsSync(host.identityFile)).toBe(true);
  });

  function readNodeIdentityKey(host: ReturnType<typeof fakeHost>): string {
    return JSON.parse(readFileSync(host.identityFile, "utf8")).publicKey;
  }
});

describe("Scout 0.7.2 node-card policy", () => {
  const fields = { nodeId: "n", label: "Mac", version: "0.7.2", capabilities: ["broker"], endpoints: [] };

  test("a hybrid card says it signs mesh requests with ML-DSA-65, and passes", () => {
    const card = buildSignedNodeCard(testNodeIdentity(), fields);
    expect(card.capabilities).toContain(MESH_PQ_REQUESTS_CAPABILITY);
    expect(verifySignedNodeCard(card)).toBe(true);
    expect(nodeCardPostQuantumRefusal(card)).toBeNull();
  });

  test("an Ed25519-only card is refused by default and accepted under the emergency switch", () => {
    const card = buildSignedNodeCard(testNodeIdentity({ classical: true }), { ...fields, version: "0.7.0" });
    expect(card.capabilities).not.toContain(MESH_PQ_REQUESTS_CAPABILITY);
    expect(verifySignedNodeCard(card)).toBe(false);
    expect(verifySignedNodeCard(card, Date.now(), { requirePostQuantum: false })).toBe(true);
    expect(nodeCardPostQuantumRefusal(card)?.message)
      .toBe("peer_not_post_quantum: Scout 0.7.0 on Mac (n) is not post-quantum (its node card has no ML-DSA-65 key); it must upgrade to a post-quantum Scout release: run `scout update` on that machine.");
    const previous = process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO;
    process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO = "1";
    try {
      expect(verifySignedNodeCard(card)).toBe(true);
      expect(nodeCardPostQuantumRefusal(card)).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO;
      else process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO = previous;
    }
  });

  test("a 0.7.1 card (hybrid keys, no mesh-pq-requests capability) is refused: 0.7.1 signs requests with Ed25519 only", () => {
    const card = { ...buildSignedNodeCard(testNodeIdentity(), { ...fields, version: "0.7.1" }), capabilities: ["broker"] };
    expect(nodeCardPostQuantumRefusal(card)?.message).toContain("Scout 0.7.1 on Mac (n) is not post-quantum (it signs mesh requests with Ed25519 only)");
  });
});


describe("ML-DSA-65 verification", () => {
  test("the native and the JavaScript verifier give the same answer", () => {
    expect(nativeMlDsa65Available()).toBe(true);
    const signer = testNodeIdentity();
    const publicKey = signer.pqSigning!.publicKey;
    const signature = signNodePayloadPq(signer, "payload")!.signature;
    const edit = (base64: string, change: (bytes: Buffer) => Buffer | void) => {
      const bytes = Buffer.from(base64, "base64");
      return (change(bytes) ?? bytes).toString("base64");
    };
    const flip = (at: number) => (bytes: Buffer) => { bytes[at < 0 ? bytes.length + at : at]! ^= 1; };
    const cases: Array<[string, boolean, string, string, string]> = [
      ["genuine", true, publicKey, "payload", signature],
      ["another payload", false, publicKey, "payload2", signature],
      ["another key", false, testNodeIdentity().pqSigning!.publicKey, "payload", signature],
      ["changed challenge", false, publicKey, "payload", edit(signature, flip(0))],
      ["changed response", false, publicKey, "payload", edit(signature, flip(1_000))],
      ["changed hint", false, publicKey, "payload", edit(signature, flip(-1))],
      ["hint out of order", false, publicKey, "payload", edit(signature, (bytes) => { bytes.fill(0xff, bytes.length - 61); })],
      ["short signature", false, publicKey, "payload", edit(signature, (bytes) => bytes.subarray(1))],
      ["long signature", false, publicKey, "payload", edit(signature, (bytes) => Buffer.concat([bytes, Buffer.of(0)]))],
      ["short key", false, edit(publicKey, (bytes) => bytes.subarray(1)), "payload", signature],
      ["changed key", false, edit(publicKey, flip(40)), "payload", signature],
      ["no signature", false, publicKey, "payload", ""],
      ["no key", false, "", "payload", signature],
    ];
    for (const [name, valid, key, payload, candidate] of cases) {
      const answers = [true, false].map((native) => verifyNodeSignaturePq(key, payload, candidate, { native }));
      expect([name, ...answers]).toEqual([name, valid, valid]);
    }
  });
});
