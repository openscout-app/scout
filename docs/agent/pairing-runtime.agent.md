# Pairing runtime agent notes

Source: `packages/pairing` (`@openscout/pairing`), the core host-pairing package.
Verified: 2026-12-26. Phone apps are separate clients.

## Ownership

- `scout-base` reconciles durable pairing start/stop/restart intent.
- `packages/pairing/src/pairing-runtime-controller.ts` bootstraps instance isolation and invokes
  `packages/pairing/src/core/pairing/pairing-runtime-controller.ts`.
- `startPairingRuntime` owns the bridge, file server and relay connections.
- The bridge has one implementation. It retains the existing phone procedures,
  the `tail.events` subscription and the guarded legacy Herdr answer adapter.
- Runtime owns cryptography and canonical pairing trust. Pairing re-exports
  that owner; it has no independent trust writer.

The CLI bundles this published Apache-2.0 package. Its 11 exports are
`.`, `./runtime`, `./controller`, `./terminal`, `./host`, `./http`,
`./pair-requests`, `./lan-beacon`, `./web-handoff`, `./artifacts` and
`./answerer-claim`.

## Wake and drain (#1008)

Under `packages/runtime/src`, `pairing-supervisor.ts` resolves policy and
`base-daemon.ts` reconciles it. `always-on` keeps the child running;
`disabled` stops it and rejects wake requests. The default `automatic`
policy permits State 0: no pairing process (0 MB for the child, not the
supervisor). `pairing-obligations.ts` checks first-device discovery, unexpired
pending or approved requests, trusted peers and Live Activity push tokens.
These duties keep pairing available even without a connected phone.

Option C: with a live automatic supervisor and no running bridge,
`packages/pairing/src/pairing.ts` reports `Standby`. Opening a window calls
`ensurePairingRunning`, which places a temporary lease in `wake-leases/`.
The caller releases it in `finally`. After 105 seconds idle by default,
the controller announces draining and rechecks leases before exiting.
A racing opener must not be stranded. Waking alone never grants consent.

## Resource bounds

Relative to `packages/pairing/src/core`:

- `pairing/runtime/runtime.ts` dynamically imports only the selected adapter
  from 12 factories, including `devin-acp` (#1007).
- `pairing/runtime/bridge/live-activity.ts` skips reads without tokens,
  coalesces event bursts and suppresses unchanged content (#1006). One read
  serves every phone; `live-activity-read.ts` opens at most 8 tracked harness
  sessions that no run or ask accounts for, and holds each answer for 15 s.
- `mobile/service.ts` reuses the relay ranking index when hydrating the
  selected agent page (#1010).
- `pairing/runtime/bridge/socket-pressure.ts` sets a 4 MiB WebSocket limit.
  Pace producers at the 2 MiB high watermark and resume at or below 1 MiB.
  Never resend a frame Bun already queued (#1023).

## Live Activity scope

A Live Activity shows the work its phone tracks, not everything on the host.

- `mobile.liveActivitySync` takes `tracked`: up to 32 items, each with any of
  `flightId`, `conversationId`, `sessionId` and `harness`. The host counts and
  pushes only matching runs and asks. An empty list matches nothing.
- An app that sends no list keeps the whole-host summary on an activity it
  already shows. The host never starts one for it: a push-to-start token is
  used only when it carries tracked items.
- When tracked work is done, the last push shows it as finished and ends the
  activity after 5 minutes. With `shared: true` another host pushes to the same
  activity, so this host updates it and never ends it.
- `mobile.liveActivityState` returns the same summary for an open app, and
  which tracked items are live. `complete: false` means a session could not be
  read; do not treat it as finished.

## Consent and ingress

Daemon startup/restart permits trusted reconnects. It does not open a QR
opportunity. `scout pair` explicitly requests a fresh local opportunity; closing
that view cancels it. LAN owner approval uses a private, one-use opportunity
bound to its request and optional full Noise key. Discovery never publishes a
QR invitation. Reading an approved request is not successful delivery: the
shared store must win conditional fulfillment.

The existing bridge listener also mounts `/pair` and operator `/api/*` routes.
A remote `/pair` knock requests approval; it does not grant trust. Operator
routes require same-Mac peer identity and the runtime bearer token. Missing or
forwarded peer identity fails closed. There is no plaintext HTTP tRPC adapter,
browser entry or static client; `/` is 404.

Default production ports are bridge 43130, relay 43131 and file server 43132.
Instance bootstrap selects isolated dev roots and ports for source execution.
The controller writes its runtime snapshot/PID under the resolved pairing home,
not an app checkout. It owns LAN discovery even when using a remote relay.

## Verification

The package test script runs Bun tests with `--isolate` before Node tests:

```sh
bun run --cwd packages/pairing check
bun run --cwd packages/pairing test
bun run test:pairing
```

The controller and CLI use the same host implementation. Other processes must
consume this core owner instead of restoring desktop or web source copies.
Physical phone/app integration requires its own artifact evidence; these source
and process fixtures do not certify a separately built app.
