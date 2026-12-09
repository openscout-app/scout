---
title: Sandboxes and workload identity
description: Route Scout asks into isolated containers or Linux microVMs, keep secrets outside the sandbox with a zero-secret egress sidecar, and mint per-agent Workload Authorization Grants.
---

# Sandboxes and workload identity

Scout is not a sandbox. Scout routes work to sandbox providers you run on your
hosts, states what each provider enforces versus declares, brings changes back
through Git bundles, and issues short-lived per-agent workload assertions so
upstream secrets can stay outside the sandbox.

## Sandbox providers

Each provider reports its own isolation boundary and enforcement trust level
(`enforced` or `declared`). Requirement matching (`require`) checks only claims
marked `enforced`.

| Provider | Boundary | Shared kernel with host | Enforced network modes | Workspace handoff |
| --- | --- | --- | --- | --- |
| `host` | `none` | Yes | None (host network) | Direct host checkout |
| `apple-container` | `vm` (Linux microVM via Apple `container` CLI) | No | `none` (`--network none --no-dns`) | `copy_in` + `bundle_out` |
| `oci` | `container` (Linux) or `vm` (macOS Docker/OrbStack) | Yes on Linux, no on macOS | `none`, `egress_allowlist` (with egress sidecar) | `copy_in` + `bundle_out` |

On macOS, `apple-container` runs each sandbox inside its own lightweight Linux
microVM without a Docker daemon. Because `container network create --internal`
in Apple `container` v0.12.1 creates a `hostOnly` `vmnet` bridge, Scout fails
closed on `egress_allowlist` and `proxied` profiles for `apple-container` and
marks only `network: "none"` as `enforced`.

On Linux or Docker-compatible engines (`oci`), Scout provisions a per-lease
`--internal` network and an egress sidecar container for `egress_allowlist` and
`proxied` profiles.

## Workspace handoff (`copy_in` and `bundle_out`)

Isolated providers do not bind-mount your live repository checkout or host
`.git` directory.

1. Before a turn starts, the runtime creates a standalone Git copy of the target
   revision without host remotes, reflogs, or ignored secret files such as
   `.env`.
2. The provider streams that archive into `/workspace` inside the sandbox.
3. After the turn finishes, the provider exports a Git bundle of new commits and
   verifies the bundle on the host before admitting commits into
   `refs/scout/sandboxes/<leaseId>`.
4. Your host working tree and `.git/config` remain untouched. The resulting
   `SandboxReceipt` records the provider, declared capabilities, base commit,
   result commit, branch, and any modified sensitive paths (such as
   `.github/workflows/`, `.husky/`, or `package.json`).

If bundle capture or admission fails, the runtime preserves dirty sandbox state
as `orphaned_with_changes` while revoking host-side credential bridges
immediately on `stop()`.

## Zero-secret egress sidecar

When an `oci` profile uses `network: "egress_allowlist"` or
`credentialMode: "proxied"`, Scout attaches the harness container only to a
per-lease `--internal` network (`scout-net-<lease>-g<gen>`) and starts a
zero-secret sidecar container (`scout-egress`) from the configured image.

Published multi-arch (`linux/amd64`, `linux/arm64`) image:

```text
ghcr.io/openscout-app/sandbox-egress-sidecar@sha256:ee3c8744dcf3d25000c15427c2f86a28498f6a6b41378bf459cdc79835c92280
```

Configure the digest-pinned ref in `~/.openscout/config.json`:

```json
{
  "sandbox": {
    "egressSidecarImage": "ghcr.io/openscout-app/sandbox-egress-sidecar@sha256:ee3c8744dcf3d25000c15427c2f86a28498f6a6b41378bf459cdc79835c92280"
  }
}
```

You can also build the image locally from
`packages/runtime/docker/egress-sidecar/Dockerfile` with `docker build` or
`container build`.

### Operating modes

- **Host bridge mode (`proxied` credentials or container talk-back):** The
  sidecar attaches only to the per-lease `--internal` network (never to Docker's
  shared `bridge` network) and mounts a private `0600` Unix domain socket from
  the host runtime. The sidecar relays raw TCP to the host `SandboxEgressSidecar`,
  which enforces the domain allowlist, pins DNS resolutions to validated public
  IPs, injects upstream headers or exchanges Workload Authorization Grants, and
  bridges `/talkback/*` without exposing host loopback to the harness. Stopping
  the sandbox closes the host socket immediately.
- **Standalone allowlist mode (`egress_allowlist` without host bridge):** The
  sidecar attaches to the per-lease `--internal` network and the outbound
  network, binds ingress strictly to the lease-facing `scout-egress` interface
  IP (never `0.0.0.0` or the shared `bridge` IP), and enforces the allowlist with
  DNS SSRF pinning and zero secrets.

## Workload Authorization Grants (WAG)

Workload Authorization Grants give each Scout agent a distinct `wl_...` subject
and short-lived signed `oauth-wag+jwt` assertions (`ES256`) for OAuth 2.0 RFC
7523 token exchange. Upstream API keys and OAuth tokens stay on the host
sidecar instead of entering the sandbox environment.

Two issuer modes work with the same `wl_...` agent identities:

- **Local issuer (no account required):** The local Scout runtime publishes its
  ES256 JWKS at `http://127.0.0.1:43110/.well-known/jwks.json` and mints local
  assertions for local or tailnet MCP servers.
- **Hosted issuer (`id.openscout.app`):** For public third-party MCP servers or
  OAuth Authorization Servers that must fetch a public HTTPS JWKS, a mesh can
  enable its hosted issuer at `https://id.openscout.app/m/<meshPublicId>`.
  `id.openscout.app` serves OIDC/OAuth discovery metadata and JWKS and mints
  assertions on behalf of authorized mesh hosts; `oscout.net` remains the
  mesh transport layer underneath.

Inspect and configure WAG from the CLI:

```bash
scout wag status
scout wag jwks
scout wag mint --agent reviewer --audience https://mcp.example.com --scope tools:read
scout wag hosted set https://id.openscout.app/m/<meshPublicId>
scout wag hosted clear
```

Store the hosted delegation token in an environment variable
(`OPENSCOUT_WAG_DELEGATION_TOKEN` by default). Scout refuses inline secrets in
`~/.openscout/config.json`.

## Sandbox CLI commands

Check available providers on the current host:

```bash
scout sandbox doctor
```

List configured sandbox profiles and active leases:

```bash
scout sandbox profiles
scout sandbox list
```

Route an ask into a configured sandbox profile:

```bash
scout ask --project . --harness codex --sandbox offline-vm \
  "Run the test suite and fix failing assertions."
```

Preview or reclaim expired leases and orphaned resources:

```bash
scout sandbox reclaim --dry-run
scout sandbox reclaim
```

## Boundaries and current limits

- Scout remains v0.x software for high-trust local developer environments, not
  an enterprise or multi-tenant isolation platform.
- On Linux, `oci` containers share the host kernel (`sharedKernelWithHost: true`).
  Use a VM boundary (`apple-container` on macOS, OrbStack/Docker VM on macOS, or
  a dedicated Linux VM host) when kernel isolation is required.
- Host-side Unix socket bind mounts for `oci` bridge mode work natively on Linux
  engines (rootful and rootless Docker; rootful `userns-remap` fails closed).
- `scout sandbox doctor` and each `SandboxReceipt` report exact enforcement
  status so callers never mistake declared defaults for enforced isolation.

## Related

- [Current posture](./current-posture.md)
- [Overview](./overview.md)
- [Egress sidecar image README](../packages/runtime/docker/egress-sidecar/README.md)
