---
title: Sandboxes and workload identity
description: Route Scout asks into isolated containers or Linux microVMs, keep secrets outside the sandbox with a zero-secret egress sidecar, and mint per-agent Workload Authorization Grants.
---

# Sandboxes and workload identity

Scout is not a sandbox. Scout routes work to sandbox providers you run on your
hosts, states what each provider enforces versus declares, brings changes back
through Git bundles, and issues short-lived per-agent workload assertions so
upstream secrets can stay outside the sandbox when using proxied credentials.

## Sandbox providers

Each provider reports its isolation boundary and enforcement trust level
(`enforced` or `declared`). Requirement matching (`require`) checks
`enforcement.trust === "enforced"` for isolation claims (`boundary`,
`filesystem`, `network`, and `credentials`), and compares `sharedKernelWithHost`,
`gui`, and `ports` directly.

| Provider | Reported boundary | Shared kernel with host | Network modes | Workspace handoff |
| --- | --- | --- | --- | --- |
| `host` | `none` | Yes | `open` (host network) | Direct host checkout |
| `apple-container` | `vm` (Linux microVM via Apple `container` CLI) | No | `none` (`enforced` via `--network none --no-dns`); `open` (`declared`) | `copy_in` + `bundle_out` |
| `oci` | `container` (both Linux and macOS) | Yes on Linux, no on macOS (engine runs a Linux VM) | `none` (`enforced`), `egress_allowlist` (`enforced` with sidecar), `open` (`enforced` default bridge, not isolated) | `copy_in` + `bundle_out` |

On macOS, `apple-container` runs each sandbox inside its own lightweight Linux
microVM without a Docker daemon and reports `boundary: "vm"` with
`sharedKernelWithHost: false`. Because `container network create --internal` in
Apple `container` v0.12.1 creates a `hostOnly` `vmnet` bridge, Scout fails
closed on `egress_allowlist` and `proxied` profiles for `apple-container` and
marks only `network: "none"` as `enforced`.

On Docker or OrbStack (`oci`), the provider reports `boundary: "container"` on
both Linux and macOS (and `sharedKernelWithHost: false` on macOS where the
container engine itself runs inside a Linux VM). A requirement specifying
`boundary: ["vm"]` therefore matches `apple-container`, not `oci`.

## Workspace handoff (`copy_in` and `bundle_out`)

Isolated providers do not bind-mount your live repository checkout or host
`.git` directory.

1. Before a turn starts, the runtime creates a standalone Git copy of the target
   revision without host remotes, reflogs, or ignored files such as `.env` by
   default. This is not a secret filter: an explicit `workspaceInclude` entry in
   the profile can copy an ignored path into the archive and records that path
   in `SandboxReceipt.exposures`.
2. The provider streams that archive into `/workspace` inside the sandbox.
3. After the turn finishes, the provider exports a Git bundle of new commits and
   verifies the bundle on the host before admitting commits onto a host branch
   `refs/heads/scout/<agent>-sbx-<leaseId>` (with sanitized agent and lease
   segments).
4. Your host working tree and `.git/config` remain untouched. The resulting
   `SandboxReceipt` records the provider, declared capabilities, base commit,
   result commit, branch, exposures, and any modified sensitive paths (such as
   `.github/workflows/`, `.husky/`, or `package.json`).

If bundle capture or admission fails, the runtime preserves dirty sandbox state
as `orphaned_with_changes` while revoking host-side credential bridges
immediately on `stop()`.

## Zero-secret egress sidecar

When an `oci` profile uses `network: "egress_allowlist"`, Scout attaches the
harness container only to a per-lease `--internal` network
(`scout-net-<lease>-g<gen>`) and starts a zero-secret sidecar container reachable
at the network alias `scout-egress`. Using `credentialMode: "proxied"` is not an
independent trigger: `oci` requires `network: "egress_allowlist"`, at least one
`proxiedRoutes` entry, and a configured host auth bridge, failing closed if any
part is missing.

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

- **Host bridge mode (`proxied` routes or container talk-back):** The sidecar
  attaches only to the per-lease `--internal` network (never to Docker's shared
  `bridge` network) and mounts a private `0600` Unix domain socket from the host
  runtime. The sidecar relays raw TCP to the host `SandboxEgressSidecar`, which
  enforces the domain allowlist, pins DNS resolutions to validated public IPs,
  injects upstream headers or exchanges Workload Authorization Grants, and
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

Two issuer modes share the same `wl_...` agent identities:

- **Local issuer (no account required):** The local Scout runtime publishes its
  ES256 JWKS at `http://127.0.0.1:43110/.well-known/jwks.json` and mints local
  assertions for local or tailnet MCP servers.
- **Hosted issuer (`id.openscout.app`):** For public third-party MCP servers or
  OAuth Authorization Servers that must fetch a public HTTPS JWKS, a mesh can
  enable its hosted issuer at `https://id.openscout.app/m/<meshPublicId>`.
  `id.openscout.app` serves OIDC/OAuth discovery metadata and JWKS and mints
  assertions on behalf of authorized mesh hosts; `oscout.net` remains the mesh
  transport layer underneath.

Inspect and mint assertions from the CLI:

```bash
scout wag status
scout wag jwks
WORKLOAD_ID="$(scout wag workload-id reviewer --create --json | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).workloadId)')"
scout wag mint --sub "$WORKLOAD_ID" --aud https://mcp.example.com --scope tools:read
```

To enable the hosted issuer, set `wag.hostedIssuer` to
`https://id.openscout.app/m/<meshPublicId>` in `~/.openscout/config.json` (or
set `OPENSCOUT_WAG_HOSTED_ISSUER`). To return to local-only mode, remove
`wag.hostedIssuer` and unset `OPENSCOUT_WAG_HOSTED_ISSUER` if set. Store the
hosted delegation token in an environment variable
(`OPENSCOUT_WAG_DELEGATION_TOKEN` by default). Scout refuses inline secrets in
`~/.openscout/config.json`.

## Sandbox CLI commands

Check provider availability on the current host:

```bash
scout sandbox doctor
```

Inspect the exact `enforced` versus `declared` capabilities for a configured
profile under `sandbox.profiles`:

```bash
scout sandbox describe offline-vm
```

List recorded leases:

```bash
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

- Scout runs on hosts you control rather than as a hosted multi-tenant sandbox
  service; isolation guarantees come from the selected host sandbox provider
  (`apple-container` or `oci`) and its verified receipt claims.
- On Linux, `oci` containers share the host kernel (`sharedKernelWithHost: true`).
  Use `apple-container` on macOS, a macOS VM-backed OCI engine
  (`sharedKernelWithHost: false`), or a dedicated Linux VM host when kernel
  isolation is required.
- Host-side Unix socket bind mounts for `oci` bridge mode work natively on Linux
  engines (rootful and rootless Docker; rootful `userns-remap` fails closed).
- Use `scout sandbox describe <profile>` before running and check each
  `SandboxReceipt` afterward to verify which isolation claims were `enforced`
  versus `declared`.

## Related

- [Current posture](./current-posture.md)
- [Overview](./overview.md)
- [Egress sidecar image README](../packages/runtime/docker/egress-sidecar/README.md)
