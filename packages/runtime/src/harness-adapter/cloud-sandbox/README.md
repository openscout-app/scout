# Cloud sandbox adapter

This is a fake-fetch tested foundation for Cursor Cloud Agents v1, **not
live-verified**. No broker, Hub, CLI or MCP path loads it. It neither writes
Scout records nor imports provider output as messages.

An integrating runtime can call `cloudSandboxConnections(process.env)`.
With no `OPENSCOUT_CLOUD_SANDBOX_CONNECTIONS` it returns an empty array.
The operator can supply a JSON array like:

```json
[{"id":"work","provider":"cursor","tokenEnv":"CURSOR_API_KEY"}]
```

Select by exact connection id and pass the connection to
`cursorCloudSandbox(connection)`. Never take connection settings from a
caller. The adapter reads the named secret for each request. A malformed
list fails with `cloud_sandbox_config_invalid`.

- `CloudReply` needs only `followUp`. The full `CloudSandbox` adds launch,
  agent and run inventory, observation and cancellation. Lists default to
  one page of 20. Check `truncated` and pass `nextCursor` as `cursor` to
  continue, or set `maxPages` (1–100).
- No mutation is retried automatically. Passing `idempotencyKey` on
  `CloudLaunch` pins a deterministic `agentId`, sends `Idempotency-Key`, shares
  an in-flight or settled launch within the client, and checks `getAgent`
  before reposting when a caller retries after an `uncertain` failure or
  `agent_id_conflict` (reusing a key with different parameters fails with
  `idempotency_key_conflict`). For an unkeyed `CloudSandboxError` with
  `uncertain`, check `getAgent(error.agentId)` after launch, inspect run
  history after a follow-up, or read the run after cancellation. A busy agent
  rejected the follow-up. On HTTP 429, respect `retryAfterSeconds` before
  trying again.
- Pass an abort signal to `streamRun`. After a disconnect it attempts one
  resume if an event id is available. HTTP 410, 5xx or a lost stream
  without further resume attempts switches to run snapshots every three
  seconds. Snapshots do not reconstruct missed events. Polling stops on
  terminal or unknown status; only FINISHED means success. JSON responses
  are bounded to 4 MiB, SSE frames to 256 KiB. Requests time out at 30
  seconds; streams have a 60-second event inactivity deadline.
