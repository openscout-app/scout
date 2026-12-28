# Core packages

These packages implement Scout's host core. Apps consume the core; the core
never imports app source. The web and native interfaces live with the Scout apps.

| Path | Purpose |
| --- | --- |
| [protocol](./protocol) | Contracts, identities, routing metadata, and durable record types |
| [runtime](./runtime) | Runtime, persistence, service custody, mesh, and delivery |
| [cli](./cli) | Public command and bundled distribution |
| [pairing](./pairing) | Encrypted phone bridge, controller, host ingress, and phone RPC projections |
| [agent-sessions](./agent-sessions) | Harness adapters and session extraction |
| [session-trace](./session-trace) | Headless live-session trace model |
| [core](./core) | V2 invocation pipeline, registry, guards and event store |
| [mesh](./mesh) | V2 peer resolution, signing and forwarding, not the MCP extension |
| [adapters](./adapters) | V2 harness invocation and runtime bridge, not transcript extraction. Local structured invocation requires `OPENSCOUT_V2_LOCAL_INVOCATION=1`. |
| [client](./client) | HTTP, Unix socket and cursor-stream client for Spine |
| [board-app](./board-app) | Host-served Vercel Board MCP App |
| [vercel-board-worker](./vercel-board-worker) | Supervised Node worker for Board operations |
| [scoutd-darwin-arm64](./scoutd-darwin-arm64) | Prebuilt Apple silicon supervisor |
| [mesh-extension](./mesh-extension) | HTTP adapter for the default MCP core tools |
| [scout-tailscale](./scout-tailscale) | Python client for owner-approved guest access over Tailscale |

Packages are distribution and dependency boundaries, not only libraries. A
package may expose an executable or bundled server. The rule is that
core package code must not import from app source; shared behavior moves down into
`packages/runtime`, `packages/protocol`, `packages/cli`, or another package-owned
boundary before a client consumes it. The Mac, iOS, Android, and web apps are
separate clients, not packages in this repository. The core ships no web app.
Host phone pairing lives in `pairing` (`@openscout/pairing`), an internal
workspace package bundled into `@openscout/scout`, not a separately published
npm dependency. Its closed export map supports Bun source and compiled
ESM/declaration loading.

From the repository root (run `bun run check:v2` for core, mesh and adapters):

```sh
bun run --cwd packages/protocol check
bun run --cwd packages/runtime check
bun run --cwd packages/pairing check
bun run --cwd packages/cli build
bun run check:core
```

See the [repository overview](../README.md) and
[source boundary](../docs/public-source-boundary.md) for ownership and release status.
