# Paired read trace

Opt-in timing for two reads a paired phone or tablet makes over the secure
relay: the tRPC queries `mobile.agents` and `mobile.commsConversations`. It
answers where a slow read spends its time on the bridge: decrypt, event-loop
backlog, handler, encode, or send.

It is off by default. Set `OPENSCOUT_BRIDGE_RPC_TRACE=1` in the bridge's
environment and each traced query appends one `rpc:trace` line to `bridge.log`
in the pairing home. No wire, protocol or client change is involved, and
responses are byte for byte the same with it on or off.

Only the encrypted relay path (`relay-client.ts`) is traced. The direct
WebSocket server and the legacy JSON-RPC methods are not.

## What a line holds

| Field | Meaning |
| --- | --- |
| `path` | `mobile.agents` or `mobile.commsConversations`, matched exactly |
| `seq` | The client's JSON-RPC id, only when it is an integer from 0 to 2^31-1. Anything else is dropped |
| `transport` | Always `relay` |
| `ok` | Whether the procedure answered. No error code or text |
| `ingressMs` | Time from receipt through decryption and parsing |
| `loopWaitMs` | Delay of an event-loop callback scheduled at dispatch. Omitted for replies that arrive first. It overlaps handler time |
| `handlerMs` | `callTRPCProcedure`, including any awaited reads |
| `encodeMs`, `sendMs` | Response `JSON.stringify`, then `send` (encrypt and socket write). On failure `sendMs` is 0 and the error path's work is in `totalMs` only |
| `totalMs` | Time through the local send call, before remote delivery |
| `requestBytes`, `responseBytes` | Sizes only. `responseBytes` is 0 on failure |
| `sentAtMs` | Epoch milliseconds at send complete, for rough clock alignment |

A line never holds input, query, result, error text, device or host
identifiers, or credentials.

Each query takes its own frame timestamp before decryption. Ignored frames
do not affect subsequent reads.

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
5. Match each line to the client's measured round trip by `seq`. Match the same connection and time window. The
   difference includes network, relay, scheduling and client decoding. It
   cannot tell you which one accounts for a delay.

Unset the variable and restart the bridge to stop tracing.
