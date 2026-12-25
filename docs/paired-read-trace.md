# Paired read trace

Opt-in timing for two paired reads, `mobile/agents` and
`mobile/comms/conversations`. It answers where a slow phone read spends its
time on the bridge: decode, event-loop backlog, handler, encode, or send.

It is off by default. Set `OPENSCOUT_BRIDGE_RPC_TRACE=1` in the bridge's
environment and each traced read appends one `rpc:trace` line to `bridge.log`
in the pairing home. No wire, protocol or client change is involved.

## What a line holds

| Field | Meaning |
| --- | --- |
| `method` | `mobile/agents` or `mobile/comms/conversations` |
| `rpcId` | The client's own JSON-RPC request id, only if it is a short token (`A-Za-z0-9_.:-`, 64 characters at most) |
| `transport` | `direct`, `relay` or `plaintext` |
| `ok`, `errorCode` | Outcome. `errorCode` is the JSON-RPC code, or `throw` if the handler rejected. No error text |
| `ingressMs` | Frame arrival to dispatch: decrypt and parse |
| `loopWaitMs` | How long a macrotask queued at dispatch waited. A high value means the event loop was busy |
| `handlerMs` | The handler, including any awaited reads |
| `encodeMs`, `sendMs` | Response `JSON.stringify`, then `transport.send` (encrypt and socket write) |
| `totalMs` | Frame arrival to send complete |
| `requestBytes`, `responseBytes` | Sizes only |
| `sentAtMs` | Epoch milliseconds at send complete, for rough clock alignment |

A line never holds params, query, result, device or host identifiers, or
credentials.

## Collect timings in an isolated paired run

1. Start your own instance with tracing on:
   `OPENSCOUT_BRIDGE_RPC_TRACE=1 bun run runtime:broker`. Do not touch the
   installed runtime.
2. Pair the client against that instance's pairing port (24420–24422 for
   `dev`; `scout instance list` shows the claimed block).
3. Open the screens that issue the reads, or pull to refresh.
4. Read the lines from the instance's `bridge.log`:
   `grep 'rpc:trace' <pairing home>/bridge.log`. Set `OPENSCOUT_PAIRING_HOME`
   to a scratch directory before step 1 to keep the log isolated.
5. Match each line to the client's measured round trip by `rpcId`. The
   difference between the client time and `totalMs` is network, relay, and
   client-side decode.

Unset the variable and restart the bridge to stop tracing.
