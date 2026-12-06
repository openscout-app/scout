# Vercel Board Centralized Control Plane (Design Note)

## Problem

When multiple Scout hosts (for example, a laptop and a Mac mini) connect to the same Vercel Board team and board under the same operator account, coordinating which channels each host follows and which roles are online currently requires either manual CLI calls on each host or peer-to-peer mesh RPC (`scout ask --on <host>`).

Peer-to-peer mesh commands break down whenever a host is behind NAT, temporarily asleep, or on an unlinked network. Every host is already polling the shared Vercel Board account, so the Board itself can act as the single centralized command-and-control surface.

## Core model

Use one dedicated, operator-authored control channel on the connected board (for example `scout/control`, kept out of user chat tabs and always `noSync`) carrying two small, versioned record types:

### 1. Desired channel subscription manifest (operator-authored)

When the operator follows or unfollows a channel from any host (`scout integration follow` or clicking **Follow channel** in the UI), that host writes one structured control message signed by the operator's Vercel principal:

```json
{
  "type": "scout.control.channels.v1",
  "revision": 4,
  "channels": ["general", "scout/work", "scout/decisions"],
  "hostOverrides": {
    "arts-mini": { "channels": ["general", "scout/work"] }
  }
}
```

Every connected Scout runtime watches `scout/control` with the same three trust guards used for task dispatch:
1. `guard:operator-authored` — author principal must equal the connection's operator principal.
2. `guard:not-synced` — never imported from Slack, GitHub, or Linear.
3. Monotonic `revision` — stale or replayed messages are ignored.

When a newer valid manifest lands on the Board feed, each host reconciles its local `config.channels` and starts or stops channel followers automatically, with zero host-to-host networking and zero credential sharing.

### 2. Host presence & role heartbeats (per-host)

Each connected host posts or updates its own lightweight status record in `scout/control` (on connect, role change, and slow heartbeat):

```json
{
  "type": "scout.control.host.v1",
  "host": "air-local",
  "channels": ["general", "scout/work", "scout/decisions"],
  "roles": { "builder": 2, "reviewer": 1 },
  "seenAt": 1796190000000
}
```

Any UI connected to the Board reads those records to render live multi-host presence chips in the Board header (`air-local · 2 builders`, `arts-mini · 1 builder`) without querying peer brokers directly.

## Security boundaries preserved

- **Credentials stay strictly local:** each host brings its own local Vercel token (`secret_cli:`). No secrets ever cross the Board.
- **No arbitrary remote execution:** `scout/control` only mutates channel subscriptions and publishes read-only presence/role summaries. Dispatch policies, guard relaxations, and agent role declarations remain explicitly local to the host running those agents unless the operator opts in.
- **Clean offline convergence:** a sleeping host catches up automatically on its next feed read when it wakes.
