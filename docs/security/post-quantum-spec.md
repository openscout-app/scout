# OpenScout Post-Quantum Cryptographic Specification

This document specifies the post-quantum hybrid cryptography enforced across OpenScout from Scout 0.7.2 onward. Every primitive below is active and fail-closed by default.

## 1. Threat Model & Design Goals

- **Harvest-Now, Decrypt-Later (HNDL) confidentiality:** Every long-lived confidentiality channel (mesh TLS, iroh QUIC mesh, phone pairing, sealed push notifications, Scout Hub transcript sealing) uses a **hybrid post-quantum key exchange or KEM** combining classical X25519 with **FIPS 203 ML-KEM-768**. Breaking either classical ECDH or ML-KEM-768 alone does not compromise session keys.
- **Post-quantum authentication:** Every node card, mesh HTTP request, iroh mesh proof, guest request, scoped device request, and `scout-access/1` certificate (`policy`, `grant`, `delegation`, `revocation`) carries a **hybrid signature** combining classical **Ed25519** with **FIPS 204 ML-DSA-65**.
- **Explicit, non-silent downgrade refusal:** Classical-only peers, phones, sidecars, and Hub reporters are refused with error code `peer_not_post_quantum` (and WebSocket/QUIC close code `4008`), recorded in process/pairing state, and surfaced in `scout doctor`, `scout mesh doctor`, `scout hosts`, and `/v1/trust/peers`.

### Honest Boundaries

- **Mesh TLS leaf certificates** use ECDSA P-256 (pinned by SPKI SHA-256 inside the hybrid Ed25519 + ML-DSA-65 signed node card) because BoringSSL/OpenSSL TLS stacks in Bun/Node do not yet serve ML-DSA leaf certificates. Transport confidentiality is `X25519MLKEM768` (TLS 1.3 only), and every peer identity and HTTP request is authenticated with hybrid Ed25519 + ML-DSA-65.
- **Noise pairing (`XXhfs`/`IKhfs`)** uses ephemeral FIPS 203 ML-KEM-768 (`e1`/`ekem1`) for post-quantum forward secrecy (HNDL protection) paired with static X25519 identity keys (`s`), matching the Noise HFS specification and Signal PQXDH/TLS `X25519MLKEM768`.

---

## 2. Channel-by-Channel Primitives

| Channel | Protocol / Wire Format | Primitives | Failure / Refusal |
| --- | --- | --- | --- |
| **Mesh HTTPS** | TLS 1.3 only, SPKI-pinned | `ecdhCurve = "X25519MLKEM768"` (server & client) | Handshake abort, `PeerNotPostQuantumError`, `served = 0` |
| **Signed Node Cards** | Canonical JSON (`SignedNodeCard`) | `pqSignature` (ML-DSA-65) over base card; `signature` (Ed25519) over `{ ...base, pqSignature }`; capability `mesh-pq-requests` | `peer_not_post_quantum` naming peer version and `scout update` |
| **Mesh / Guest / Scoped Requests** | `v1` / `v2-scoped` canonical payload | `x-openscout-signature` (Ed25519) + `x-openscout-signature-pq` (ML-DSA-65, 3309 B) + `x-openscout-signature-alg: ed25519+ml-dsa-65` | HTTP `401 peer_not_post_quantum` (or `401 peer_pq_key_unknown` with single `x-openscout-node-card` self-heal retry) |
| **`scout-access/1` Certificates** | `policy`, `grant`, `delegation`, `revocation` | Dual-signed `pqSignature` (ML-DSA-65) + `signature` (Ed25519); principals bind `pqPublicKey` (1952 B); delegations bind `devicePqPublicKey` | `MeshAccessError("peer_not_post_quantum")` |
| **Phone / Browser Pairing** | `Noise_{XXhfs,IKhfs}_25519+MLKEM768_AESGCM_SHA256` | Ephemeral X25519 + ephemeral ML-KEM-768 (`e1`/`ekem1`), AES-256-GCM, SHA-256, HKDF-SHA256 | JSON `{ phase: "error", code: "peer_not_post_quantum" }` + WebSocket close `4008` |
| **Mobile Sealed Push** | Envelope v2 (`base64url`) | `0x02 \|\| macPub(32) \|\| pushSalt(16) \|\| nonce(12) \|\| ct \|\| tag(16)` (see §3) | Generic lock-screen text only; v1 refused |
| **Scout Hub Transcripts** | Envelope v2 (binary) | `0x02 \|\| ephPub(32) \|\| mlKemCt(1088) \|\| nonce(12) \|\| ct \|\| tag(16)` (see §4) | Reporter refuses on Node < 24.7; collector rejects & deletes v1 |
| **iroh QUIC Mesh** | ALPN `openscout/mesh/1` | Post-handshake check `negotiated_key_exchange_group == Some(X25519MLKEM768)` before any bi-stream; sidecar advertises `postQuantum: true` | QUIC close `4008` (`peer_not_post_quantum`); runtime refuses pre-PQ binaries at startup |

---

## 3. Mobile Sealed Push Envelope v2

Each hybrid Noise pairing session (`XXhfs` or `IKhfs`) derives a 32-byte session-bound push secret on both Mac and phone from the completed Noise `SymmetricState`:

```text
pqPushSecret = HKDF-SHA256(ikm = ck, salt = "openscout.push.v2", info = h, len = 32)
```

The Mac stores the latest `pqPushSecret` per trusted phone in `push-secrets.json` (`0600`, atomic rename) and deletes it on peer revocation. The iOS app stores the same 32-byte secret on `TrustedBridge.pqPushSecret` in the shared Keychain group read by `ScoutNotificationService`.

Per notification:

```text
Wire (base64url):
  0x02 ‖ macPublicKey (32) ‖ pushSalt (16) ‖ nonce (12) ‖ ciphertext ‖ tag (16)

Key derivation:
  ikm  = pqPushSecret (32) ‖ X25519(macStatic, phoneStatic) (32)
  salt = "openscout.push.v2" ‖ pushSalt (16)
  info = macPublicKey (32) ‖ phonePublicKey (32)
  key  = HKDF-SHA256(ikm, salt, info, 32)

AEAD:
  AES-256-GCM(key, nonce, plaintext = notification JSON, aad = UTF-8(itemId))
```

Bytes from offset 49 onward match Apple CryptoKit `AES.GCM.SealedBox(combined:)` layout directly. Cross-language interop between TypeScript (`mobile-push-seal.ts`) and Swift CryptoKit (`ScoutIOSCore` / `ScoutNotificationService`) is verified by checked-in golden vectors in both repositories.

---

## 4. Scout Hub Envelope v2 (Hybrid KEM Combiner)

Follows NIST SP 800-227 / CFRG hybrid KEM combiner guidance (binding both shared secrets, both classical keys, the ML-KEM-768 ciphertext, and the recipient ML-KEM-768 public key):

```text
Wire:
  0x02 ‖ ephemeralX25519Pub (32) ‖ mlKem768Ciphertext (1088) ‖ nonce (12) ‖ ciphertext ‖ tag (16)

Key derivation:
  ikm  = ss_mlkem768 (32) ‖ X25519(ephemeral, recipient) (32)
  info = ephemeralX25519Pub (32) ‖ recipientX25519Pub (32) ‖ SHA-256(mlKem768Ciphertext ‖ recipientMlKem768Pub) (32)
  key  = HKDF-SHA256(ikm, salt = "openscout.hub.v2", info, 32)

AEAD:
  AES-256-GCM(key, nonce, plaintext = u32be(headerLen) ‖ headerJSON ‖ data, aad = "openscout.hub.v2")
```

---

## 5. Key Lifecycle, Zeroization & Emergency Overrides

- **Ephemeral secret zeroization:** Ephemeral X25519 private keys, ML-KEM-768 decapsulation keys, intermediate DH/KEM shared secrets, HKDF IKM buffers, Noise chaining keys, and per-envelope AES-256-GCM keys are zeroized immediately after use (`finally` blocks in `noise.ts`, `hub/seal.ts`, `mobile-push-seal.ts`; ephemeral key handles cleared on `finalize()` in `NoiseProtocol.swift`).
- **Pre-0.7.2 peer ML-DSA-65 key learning:** An enrolled peer's first-seen ML-DSA-65 key is learned only from a verified hybrid `SignedNodeCard` bound to its already-enrolled Ed25519 key (either on outbound contact or on a single `401 peer_pq_key_unknown` retry via `x-openscout-node-card`). Once stored, a conflicting ML-DSA-65 key is never overwritten from the wire.
- **Emergency classical fallback:** Prefer `OPENSCOUT_ALLOW_CLASSICAL_CRYPTO_UNTIL=<epoch-ms-or-ISO>` (auto-expires and capped at 24 hours) over `OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1`. Any active override marks `postQuantum.strict = false`, logs once per channel, and reports `impaired` in `scout doctor`.
