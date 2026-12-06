# Ask & Receipt

## Entry points
- CLI (`scout ask`, `scout wait`)
- MCP (`ask`, `invocations_wait`)
- Web composer
- Mac app composer
- Cross-host mesh peer (`--on <host> --project <path>`)

## Preconditions
- Isolated `verify-env` runtime is healthy on its ephemeral port.
- Target agent or session is reachable locally or on a paired test peer.

## Steps
1. Submit a scoped ask with a clear expected reply.
2. Confirm a durable flight receipt is returned immediately with an invocation ID and flight ID.
3. Wait for completion or stream progress until the target replies.
4. Repeat the exact same request with the same request ID to verify idempotent replay.

## Expected proof
- Receipt returns immediately on every entry point without hanging.
- Replaying the same request ID returns the original receipt without duplicating work.
- Final reply arrives once and transitions the flight to completed.
- When `OTEL_EXPORTER_OTLP_ENDPOINT` is configured, inbound HTTP, dispatch, and outbound mesh spans share one W3C trace ID.
