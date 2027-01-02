# Broker Agent Notes

Source: `packages/runtime/**`, `packages/protocol/**`, `docs/architecture.md` (data model section).

Status: canonical writer semantics for local runtime. Complements `scout-comms.agent.md` (workflows).

Verified: 2026-12-26

## Role

The runtime is the local daemon that **owns, persists, routes, and streams** Scout coordination state. One broker per local instance. Surfaces and agents are readers/writers through HTTP/SSE/MCP/CLI — not parallel sources of truth.

`broker-daemon.ts` is the process composition root. Write workflows live in
`broker-*` service modules; HTTP dispatch lives in `broker-http-router.ts` and routes in `broker-*-http-routes.ts`. Full module map:
[`docs/architecture.md`](../architecture.md) (Broker → module map).

## Model

| Noun | Type / package | Meaning |
|---|---|---|
| `node` | protocol | machine authority; hosts broker |
| `actor` | protocol | registered participant surface |
| `agent` | protocol | durable addressable identity |
| `endpoint` | protocol | routable attachment: agent + session + transport + node |
| `session` | runtime metadata | harness conversation/process reference |
| `conversation` | `ConversationDefinition` | DM, channel, or thread boundary |
| `message` | `MessageRecord` | durable communicative turn |
| `invocation` | `InvocationRequest` | explicit work request |
| `flight` | `FlightRecord` | invocation lifecycle |
| `delivery` | `DeliveryIntent` / receipts | transport fan-out plan + result |
| `dispatch` | `ScoutDispatchRecord` | routing diagnostic (ambiguous/unknown/unavailable) |
| `binding` | `ConversationBinding` | external thread/channel map |
| `question` | collaboration | lightweight info-seeking record |
| `work_item` | collaboration | owned execution with progress states |
| `usage` | metadata | token/cost telemetry linked to records |

## Ownership Split

| Scout owns (persist) | Scout observes (do not bulk-import) |
|---|---|
| messages, invocations, flights, deliveries | Claude/Codex JSONL transcripts |
| agent registrations, endpoints, bindings | harness logs, native thread ids |
| questions, work_items created via Scout | harness-owned `.claude` ecosystem writes |
| dispatch, forward, reply records | raw provider turn streams |

Rule: `message` = Scout conversation record. Observed harness events ≠ messages unless explicitly created through Scout APIs.

## Relations

```plaintext
node 1—1 broker process
broker 1—* agent registration
agent 1—* endpoint (over time / harness / worktree)
endpoint *—1 session (when attached)
conversation 1—* message
invocation 1—1 flight
message/invocation → delivery → endpoint/harness transport
mesh peer broker → forwards to authority node for remote agents
```

## Routing Outcomes

Target resolution returns one of:

| Outcome | Caller gets |
|---|---|
| accepted | durable ids + endpoint/session context |
| accepted + wake | receipt + attach/start progress |
| ambiguous | `ScoutDispatchRecord` + candidates + recommended FQN |
| unknown | diagnostic + remediation commands |
| unavailable | reason (`harness_mismatch`, `no_session`, etc.) |

Broker should coach remediation in the error, not force `who`/`latest` preflight loops.

Route aliases are runtime-owned current rows plus immutable revisions in
`route_alias_bindings` / `route_alias_revisions`; they are not
`runtime_session_aliases`. Resolution precedence is exact typed target,
explicit route alias, native agent identity, scoped bare route alias, then
legacy target/session-handle fallback. Acceptance pins the alias proof and
canonical target; repoint/unset never rewrites prior records.

## Endpoint vs Flight State

Keep separate:

| Layer | States (subset) | Meaning |
|---|---|---|
| endpoint | `registered`, `attaching`, `waking`, `idle`, `working`, `unreachable`, `failed`, `superseded`, `stopped` | routable attachment health |
| flight | invocation lifecycle (pending, ack, waiting, done, failed, …) | one ask's execution |

Endpoint `idle` + flight `waiting` is valid. Endpoint `superseded` is diagnostic only.

## Session Attachment Rules

1. Project/capability targets (`projectPath` + optional `harness`) → broker chooses or creates a compatible fresh worker.
2. Card/label/agent-id targets → **fresh** harness session for new work.
3. `session:<id>` / `targetSessionId` → continue exact prior harness context.
4. Harness mismatch (Codex target, Claude session) → fail loud; no silent bind.
5. Session metadata may survive restart; reachability must be reconfirmed (`reachability_unknown` until attach/wake).

## Transport Surfaces

| Surface | Write path | Read path |
|---|---|---|
| CLI | `scout ask`, `scout reply`, … | `scout who`, `scout latest`, `scout inbox` |
| MCP | `ask`, `reply`, `work_update` | `message_inbox`, `flight_get`, `broker_feed` |
| HTTP | `/v1/*` broker API | `/v1/snapshot`, SSE watch |
| Mesh | forward to authority broker | peer snapshot merge |

Prefer broker snapshots (health, who, runtime) over surface subprocess/filesystem probes.

## Health Snapshot

`BrokerHealthSnapshot` (runtime):

| Field | Use |
|---|---|
| `reachable`, `ok` | can CLI/MCP proceed? |
| `nodeId`, `meshId` | authority identity |
| `counts.*` | agents, messages, flights, registrations |
| `transport` | `http`, `unix_socket`, `in_process` |

TTL-cached; surfaces stale-while-revalidate. Expensive probes coalesce in broker.

## Mesh (reachability only)

| Term | Meaning |
|---|---|
| `authorityNodeId` | broker that owns an agent record |
| `mesh peer` | remote broker discovered via Tailscale or `OPENSCOUT_MESH_SEEDS` |
| forward | HTTP proxy of deliver/ask to authority |

Mesh ≠ exactly-once, consensus, or transcript replication.

## Invariants

1. One canonical writer per coordination record class.
2. Routing uses explicit target fields; body text is payload.
3. One explicit target → DM; groups need explicit `channel`.
4. `scout ask` creates invocation + flight; `scout ask --fyi` does not.
5. Receipt ids (`conversationId`, `messageId`, `flightId`, `workId`) always returned on success paths.
6. Remote agents resolve via `authorityNodeId` forward, not local guess.
7. `spine-broker-store.ts` persists broker records in `spine.sqlite`. Eviction
   changes residency, never history or routability.

## Residency and service boundaries

- `BrokerResidency` in `broker-residency.ts` biases RAM residency toward
  recency using two tunable constants in `broker-cold-registry.ts`:
  `BROKER_HOT_RECENCY_HOURS = 24` (`OPENSCOUT_BROKER_HOT_RECENCY_HOURS`)
  and `BROKER_WARM_RECENCY_HOURS = 72` (`OPENSCOUT_BROKER_WARM_RECENCY_HOURS`).
  Terminal flights, terminal invocations (aged by completion time),
  terminal questions, unpinned messages and conversations (aged by latest
  message/update activity) cool out of RAM past the hot window while
  staying within count caps (512 invocations / 8 MiB, 200 flights, 500
  terminal collaboration records, 2,000 messages, 128 conversations).
  Live work, non-terminal collaboration records, recent terminal work
  items (within the 500-record cap so 7-day boards and swarm plans remain
  authoritative), and parent/swarm/`needs` prerequisite chains of retained
  records stay protected (#1001).
- `broker-cold-registry.ts` keeps compact routing indexes complete, pins
  active-field agents/endpoints within the hot window (and active
  collaboration participants within the warm window), and faults cold
  payloads fresh from Spine on demand without promoting them back into hot
  RAM. See [Spine and memory](spine-and-memory.agent.md) (#1013).
- `broker-operator-http-routes.ts` accepts signed local-admin `POST /v1/memory/trim`
  over UDS, not browser or forwarded requests (`x-openscout-trim-mode: gentle`
  preserves hot-window terminal caches for host-pressure trims; soft/hard
  tripwire trims clear terminal caches). Both 200 and cooldown 429
  include readiness. `safeToDrain` requires zero `activeInvocations`,
  `activeFlights`, `activeTasks`, `liveChildProcesses`, `pendingDispatches`
  and `pendingWrites`, and false `managedWebServer` (#1022).
- `VercelBoardWorkerPool` in `vercel-board/worker.ts` shares workers by
  credential and retires idle processes (#1004). ACP turns and Claude
  transcript discovery load tail on demand, not at broker startup (#1017).
- `GET /v1/worktrees` lists every linked worktree of every known repository, and
  `POST /v1/worktrees/retire` `{ paths, dryRun? }` removes exact ones. Both are
  `local` tier (`worktree-inventory.ts`). The list never waits for a scan:
  `git`, `size` and `reclaim` are null or `scanning` until one reports. Retire
  reads Git state and live use again before each removal. The hourly sweep
  (`/v1/worktrees/retirement`) touches only `origin: "scout"` worktrees.
- `GET /v1/host/inventory` serves a common host inventory (#1011).
  Unfiltered `GET /v1/messages` reads the global creation-time index
  instead of scanning each conversation (#1028).

## Forbidden

- Bulk-import harness JSONL turns into `message` table.
- Mutate harness-owned config (`.claude` agents/teams) from adapters.
- Surface-level filesystem scan when broker snapshot exists.
- Use `channel.shared` as implicit default for unnamed multi-target sends.
- Treat pairing-bridge sessions as broker endpoints without registration.

## Types

Primary: `@openscout/protocol` — `MessageRecord`, `FlightRecord`, `ScoutDispatchRecord`, `ScoutRouteTarget`, thread event envelopes.

## Code map

| Concern | Module(s) |
|---|---|
| composition root | `broker-daemon.ts` |
| HTTP routes | `broker-http-router.ts`, `broker-*-http-routes.ts`, `broker-http-entity-write-routes.ts` |
| read facade | `broker-core-service.ts`, `broker-api.ts` |
| durable writes | `spine-broker-store.ts`, `broker-durable-record-store.ts` |
| `/v1/deliver` | `broker-delivery-acceptance-service.ts`, `broker-delivery-routing.ts` |
| invocations | `broker-invocation-dispatch-service.ts` |
| endpoint pick + local exec | `broker-local-endpoint-resolver.ts`, `broker-local-invocation-service.ts`, `broker-local-invocation-helpers.ts` |
| flights | `broker-flight-lifecycle-service.ts` |
| conversations/messages | `broker-conversation-service.ts`, `broker-message-service.ts` |
| mesh | `broker-mesh-*-service.ts` |
| managed sessions | `broker-managed-session-service.ts` |
| label resolution | `scout-dispatcher.ts` |
| in-memory registry | `broker.ts` |
| harness transports | `local-agents.ts`, `local-agent-transports.ts` |

## Verification

From `packages/runtime/src`:

```sh
bun test ./broker-residency.test.ts ./broker-cold-registry.test.ts ./spine-broker-store.test.ts
```

For a live check, use `scout --instance dev doctor --json` against a running
dev instance. Substitute the linked worktree's instance name when applicable.
