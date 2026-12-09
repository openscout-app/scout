# OpenScout Sandbox Egress Sidecar Image

Minimal, zero-secret container image implementing the `OciSandboxProvider` egress sidecar contract.

## Build

From the `scout` repository root:

```sh
# Docker / OrbStack / Podman
docker build \
  -f packages/runtime/docker/egress-sidecar/Dockerfile \
  -t openscout/sandbox-egress-sidecar:local \
  .

# Apple container CLI (macOS)
container build \
  -f packages/runtime/docker/egress-sidecar/Dockerfile \
  -t openscout/sandbox-egress-sidecar:local \
  .
```

Both build and runtime stages pin `oven/bun:1.4.5-alpine` by multi-platform OCI index digest.

## Configure Scout

Set `sandbox.egressSidecarImage` in `~/.openscout/config.json` (a digest-pinned ref is recommended for production):

```json
{
  "sandbox": {
    "egressSidecarImage": "openscout/sandbox-egress-sidecar:local"
  }
}
```

## Modes

- **Host bridge relay (`OPENSCOUT_SIDECAR_BRIDGE_SOCKET` set):** attaches only to the per-lease `--internal` network (no shared outbound network attachment), probes Unix socket connectivity before listening, and relays raw TCP connections on `OPENSCOUT_EGRESS_PORT` directly to the host-side `SandboxEgressSidecar` Unix socket (`/run/scout-sidecar/bridge.sock`). Zero secrets, WAG signing keys, or allowlist credentials enter the container.
- **Standalone allowlist proxy (`OPENSCOUT_SIDECAR_BRIDGE_SOCKET` unset):** enforces `OPENSCOUT_EGRESS_ALLOW` with DNS SSRF pinning and zero secrets. When `OPENSCOUT_EGRESS_BIND_ALIAS` (e.g. `scout-egress`) is set, binds ingress strictly to the lease-network interface IP so peers on the shared outbound network cannot reach the proxy. Fails closed if neither a bridge socket nor a non-empty allowlist is provided.
