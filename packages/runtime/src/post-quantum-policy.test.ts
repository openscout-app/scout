import { afterEach, describe, expect, test } from "bun:test";

import {
  ALLOW_CLASSICAL_CRYPTO_ENV,
  ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV,
  MAX_CLASSICAL_OVERRIDE_WINDOW_MS,
  PeerNotPostQuantumError,
  allowClassical,
  isPeerNotPostQuantum,
  listPostQuantumRefusals,
  meshTlsEcdhCurve,
  meshTlsMinVersion,
  peerNotPostQuantumMessage,
  postQuantumStatus,
  recordPostQuantumRefusal,
  resetPostQuantumState,
} from "./post-quantum-policy.js";

afterEach(() => resetPostQuantumState());

describe("post-quantum policy", () => {
  test("strict by default: hybrid TLS group only, TLS 1.3 only, no classical channel", () => {
    expect(meshTlsEcdhCurve({})).toBe("X25519MLKEM768");
    expect(meshTlsMinVersion({ OPENSCOUT_MESH_TLS_ALLOW_TLS12: "1" })).toBe("TLSv1.3");
    expect(allowClassical("pairing", {})).toBe(false);
    expect(postQuantumStatus({})).toMatchObject({ strict: true, meshTlsGroups: "X25519MLKEM768" });
    expect(postQuantumStatus({}).classicalAllowedBy).toBeUndefined();
  });

  test("the emergency switch is loud: one warning per channel, and the status says so", () => {
    const env = { [ALLOW_CLASSICAL_CRYPTO_ENV]: "1" };
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    expect(allowClassical("push", env, warn)).toBe(true);
    expect(allowClassical("push", env, warn)).toBe(true);
    expect(allowClassical("hub", env, warn)).toBe(true);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("WARNING: OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1 — push accepts classical");
    expect(meshTlsEcdhCurve(env)).toContain("X25519:P-256");
    expect(meshTlsMinVersion({ ...env, OPENSCOUT_MESH_TLS_ALLOW_TLS12: "1" })).toBe("TLSv1.2");
    expect(postQuantumStatus(env)).toMatchObject({ strict: false, classicalAllowedBy: "OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1" });
    expect(allowClassical("push", { [ALLOW_CLASSICAL_CRYPTO_ENV]: "true" })).toBe(false);
  });

  test("the refusal names the peer, its version and the upgrade command", () => {
    const error = new PeerNotPostQuantumError({ channel: "mesh-signature", peer: "build-host", peerVersion: "0.7.1", reason: "no ML-DSA-65 signature" });
    expect(error.message).toBe("peer_not_post_quantum: Scout 0.7.1 on build-host is not post-quantum (no ML-DSA-65 signature); it must upgrade to a post-quantum Scout release: run `scout update` on that machine.");
    expect(error.code).toBe("peer_not_post_quantum");
    expect(isPeerNotPostQuantum(error)).toBe(true);
    expect(isPeerNotPostQuantum(`401: ${error.message}`)).toBe(true);
    expect(isPeerNotPostQuantum(new Error("timeout"))).toBe(false);
    expect(peerNotPostQuantumMessage({ channel: "pairing", peer: "phone", reason: "classical Noise", requirement: "a hybrid app", upgrade: "update the app" }))
      .toBe("peer_not_post_quantum: phone is not post-quantum (classical Noise); it must upgrade to a hybrid app: update the app.");
    expect(peerNotPostQuantumMessage({ channel: "node-card", peer: "build-host", peerVersion: "0.12.2", reason: "its node card has no ML-DSA-65 key" }))
      .toBe("peer_not_post_quantum: Scout 0.12.2 on build-host has not published a post-quantum key yet (its node card has no ML-DSA-65 key); run `scout restart` on that machine so its runtime attaches one, then retry.");
    expect(peerNotPostQuantumMessage({ channel: "node-card", peer: "build-host", postQuantumCapable: true, reason: "its node card has no ML-DSA-65 key" }))
      .toBe("peer_not_post_quantum: build-host has not published a post-quantum key yet (its node card has no ML-DSA-65 key); run `scout restart` on that machine so its runtime attaches one, then retry.");
  });

  test("refusals are kept per channel and peer, newest first, and counted", () => {
    recordPostQuantumRefusal({ channel: "mesh-tls", peer: "a", reason: "x" }, 1);
    recordPostQuantumRefusal({ channel: "mesh-signature", peer: "b", peerVersion: "0.7.0", reason: "y" }, 2);
    recordPostQuantumRefusal({ channel: "mesh-tls", peer: "a", reason: "x" }, 3);
    const list = listPostQuantumRefusals();
    expect(list.map((entry) => [entry.channel, entry.peer, entry.count])).toEqual([["mesh-tls", "a", 2], ["mesh-signature", "b", 1]]);
    expect(list[0]).toMatchObject({ firstAt: 1, lastAt: 3 });
    expect(postQuantumStatus({}).refusals).toHaveLength(2);
    for (let index = 0; index < 100; index += 1) recordPostQuantumRefusal({ channel: "hub", peer: `r${index}`, reason: "v1" });
    expect(listPostQuantumRefusals().length).toBe(64);
  });

  test("time-bounded override auto-expires, caps at 24h, and strict status attests exact primitives", () => {
    const now = 1_750_000_000_000;
    const strict = postQuantumStatus({}, now);
    expect(strict.strict).toBe(true);
    expect(strict.primitives.meshTls).toContain("X25519MLKEM768");
    expect(strict.primitives.accessCertificates).toContain("ML-DSA-65");
    expect(strict.primitives.hub).toContain("ML-KEM-768");

    // Expired timestamp is ignored.
    const expired = postQuantumStatus({ [ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV]: String(now - 1) }, now);
    expect(expired.strict).toBe(true);

    // Active timestamp within 24h enables override and reports expiry.
    const soon = now + 60_000;
    const active = postQuantumStatus({ [ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV]: String(soon) }, now);
    expect(active.strict).toBe(false);
    expect(active.classicalAllowedUntil).toBe(soon);
    expect(active.classicalAllowedBy).toContain(ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV);

    // Far-future timestamp is capped at 24h from now.
    const capped = postQuantumStatus({ [ALLOW_CLASSICAL_CRYPTO_UNTIL_ENV]: String(now + 30 * 24 * 60 * 60 * 1_000) }, now);
    expect(capped.strict).toBe(false);
    expect(capped.classicalAllowedUntil).toBe(now + MAX_CLASSICAL_OVERRIDE_WINDOW_MS);
  });
});
