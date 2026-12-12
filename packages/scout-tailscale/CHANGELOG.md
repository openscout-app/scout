# Changelog

## 0.4.0

Published release [`scout-tailscale-v0.4.0`](https://github.com/openscout-app/scout/releases/tag/scout-tailscale-v0.4.0).

- Sign every guest request with Ed25519 and ML-DSA-65 together
  (`x-openscout-signature-alg: ed25519+ml-dsa-65`). Scout 0.7.2+ refuses a guest
  request that is signed with Ed25519 only.
- Keep the ML-DSA-65 key as a 32-byte seed in `pq.key` (0600) next to
  `key.pem`; it never leaves the machine.
- Send `pq_public_key` with the pairing request, and show `pqPublicKey` in
  `scout-tailscale key`, so the owner's grant holds the ML-DSA-65 key. A
  guest paired with 0.3.x must pair again.
- Raise the hosted directory response limit to 4 MiB (with explicit
  `hosted_response_too_large` handling) so accounts with 9+ active hybrid PQ
  machines do not truncate.
- Require `cryptography>=48,<51`: 48 is the first release with ML-DSA.

## 0.3.2 (source baseline)

- Document existing out-of-band bootstrap enrollment without a hosted service.
- Make CLI bootstrap help describe manual enrollment, not only fixtures.
- Replace assumed release URLs with explicit candidate status and verified
  local-wheel installation until a release is approved.
- Use SPDX MIT metadata and include the unchanged LICENSE with setuptools 77+.
- Add a release checklist and metadata consistency tests.

Protocol remains `scout-guest/1`. Python remains 3.11 or newer, with
`cryptography>=42,<51`. Client signing, TLS pinning, state, and ask routing are
unchanged. The owner-side guest CLI, ingress hardening, and Linux admission
instructions are separate Scout changes, not code bundled into this wheel.

## 0.3.1 source baseline

Standalone MIT-licensed client source was added with version 0.3.1. This entry
records source history, not proof of a published artifact or registry release.
