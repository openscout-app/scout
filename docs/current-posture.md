# Deployment And Trust Model

Canonical documentation for OpenScout lives at [openscout.app/docs](https://openscout.app/docs).
This page summarizes Scout's deployment architecture, trust boundaries, data
ownership, and licensing for developers and engineering teams evaluating Scout.

## Summary

Scout is an Apache 2.0, local-first control plane and runtime that runs on
hosts you control — single-tenant by design.

It runs a local runtime, gives agents durable addresses, keeps Scout-owned
coordination records on your machines, and lets humans and agents coordinate
across harnesses, CLI, desktop, mobile, and mesh-paired hosts without handing
source code or transcripts to a multi-tenant control plane.

## Who Uses Scout

- **Solo developers** coordinating multiple coding agents and harnesses on one
  or more machines
- **Agencies and engineering teams** running multi-harness workflows on hosts
  and repositories they control
- **Coding agents and tools** needing a durable route (`ask`, `receipt`,
  `flight`, `reply`) across harnesses, hosts, and human approval checkpoints

## Trust Boundary And Security Controls

Scout's default deployment model is self-hosted and local-first:

- The runtime and Scout-owned state run on machines you control.
- Scout does not require a hosted control plane for the local path.
- Pairing and mesh forwarding are explicit actions, never implicit cloud sync.
- Harnesses keep their own provider accounts, permissions, and transcripts.

Implemented security controls include:

- **Optional isolated sandboxes and egress control:** a provider contract where
  isolation is stated per claim (`enforced` vs `declared`) across `host`, `oci`,
  and `apple-container` (Linux microVM) providers, with `copy_in` / verified
  Git `bundle_out` workspace handoff, a digest-pinned zero-secret egress
  sidecar with domain allowlisting and DNS SSRF pinning, and per-agent
  Workload Authorization Grants (`wl_...`, `ES256` RFC 7523 assertions). See
  [`sandboxes-and-workload-identity.md`](./sandboxes-and-workload-identity.md).
- **Loopback-only privileged web API:** The privileged web server binds to
  loopback by default. A non-loopback bind must be explicitly enabled with
  `OPENSCOUT_WEB_ALLOW_LAN=1`. Privileged HTTP and WebSocket routes require the
  per-process web credential in addition to host, origin, and socket-peer
  checks. Set `OPENSCOUT_WEB_AUTH_TOKEN` to an operator-managed secret when an
  authenticated LAN client or reverse proxy needs stable access; otherwise the
  server generates an ephemeral credential and issues its HttpOnly session
  cookie only to direct loopback browser bootstrap requests. Trusted mDNS names
  and origins are defense-in-depth inputs, never authorization credentials. The
  optional Caddy edge only proxies web start and status controls for direct
  loopback clients; non-loopback requests receive 403 even when they use a
  trusted `.scout.local` or tailnet hostname.
- **Cryptographic operator attribution (Attribution V1):** Attribution V1
  separates the acting actor from the original root actor. Runtime writes carry
  `metadata.attribution` with `actorId`, `rootActorId`, `source`, and an
  optional `claimedActorId`. An unauthenticated loopback caller cannot become a
  person: a person claim without proof is refused with HTTP 403
  `sender_unverified`. Named agent claims remain unverified. A request missing
  ingress context is also unverified; only an explicit internal writer can
  attribute work to `system`. Authenticated relay principals and valid operator
  proofs keep their verified identities. Mesh routes preserve origin actor ids
  but always mark them unverified, including on loopback forwards; a local
  operator proof does not verify a mesh payload's person identity. Parent links
  carry the root actor forward as provenance, not as delegated permission.
  `peerKeyId` and `rootPeerKeyId` record the enrolled key of a verified sending
  machine. Their absence does not prove that a request is local: an unsigned
  request admitted in `verify-warn`, or one relayed over loopback, records no
  key.
- **Owner-only attribution keys:** The runtime creates an owner-only
  attribution key on first start. Interactive CLI writes on supported routes
  use that key automatically. To use an explicit key, set
  `OPENSCOUT_ATTRIBUTION_KEY_FILE` on the runtime and CLI to an owner-only key
  created with `scout mesh access admin-key create`. The existing local-admin
  key also works. Requests use body-bound HMAC proof; the key itself never
  crosses the wire. The attribution key does not enable protected-ingress mode.
  Operator-only decisions and control commands require that proof. Without it,
  local work can continue under a named agent identity, but it cannot claim to
  be the operator.
- **Direct post-quantum Tailscale pairing:** Optional direct machine-to-machine
  and guest pairing (`scout-tailscale`) supports hybrid `Ed25519` + `ML-DSA-65`
  keys with zero hosted relay in the task path.

For the data boundary, read the [data model section of `architecture.md`](./architecture.md#the-data-model). For operator approvals and permission prompts, read [`operator-attention-and-unblock.md`](./operator-attention-and-unblock.md).

## Architectural Scope

- **Single-tenant on your hosts:** Scout runs on your own machines rather than
  as a multi-tenant hosted execution cloud. Model provider auth, billing, and
  harness permissions stay with each configured harness.
- **Mesh means reachability:** In Scout docs, "mesh" means machines and agents
  can discover, address, message, wake, and inspect each other through
  runtime-owned routes. It does not promise exactly-once delivery, global
  consensus, CRDT-style convergence, or replicated external transcript storage.
- **Harness permission boundaries:** Local agents and harnesses often run with
  meaningful machine access unless placed in an isolated sandbox profile. Not
  every external TUI harness exposes its permission prompts to the runtime; use
  structured transports (ACP, MCP, app-server) or `enforced` sandbox profiles
  when strict containment is required.

## Data Ownership

Scout owns coordination records it creates or routes:

- conversations and messages
- invocations and flights
- deliveries and delivery attempts
- bindings and agent registrations
- work items and questions when created through Scout

Scout observes external harness material without making it first-party conversation state:

- Claude Code transcript JSONL
- Codex session JSONL
- harness logs and tail streams
- process and filesystem signals

Observed harness material can be tailed, linked, summarized, or lightly indexed. It is not bulk-imported into Scout's database as if Scout authored it.

## Install Footprint

A local host install includes:

- Bun for the CLI/runtime toolchain (`@openscout/scout`)
- the Scout runtime service (`scoutd` / macOS LaunchAgent on macOS)
- settings and state under `~/.openscout` (with legacy read compatibility for
  `~/Library/Application Support/OpenScout`)
- optional Caddy for the local web edge
- optional Tailscale or explicit mesh seeds for multi-machine discovery
- optional signed, notarized macOS desktop app and mobile/web clients

Run `scout uninstall --dry-run` to inspect everything an uninstall removes.

## License

Scout core is licensed under the Apache License 2.0. The repo root carries
`LICENSE` and `NOTICE`, and every workspace package manifest declares
`Apache-2.0`.
