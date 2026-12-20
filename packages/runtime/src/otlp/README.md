# Receive fleet telemetry on each host

Scout's OTLP/HTTP receiver binds to loopback. Deploy one receiver per trusted
host; do not expose its unauthenticated port to the fleet. By default it only
keeps a bounded local SQLite inspection history. No vendor setting is changed
automatically.

## Enable Session Hub summaries

Join the intended Hub and space on **the same Scout instance** and accept
sharing session events. Give the receiver process an ingest-scoped
`OPENSCOUT_HUB_TOKEN` for that enrollment, and set
`OPENSCOUT_OTLP_HUB_ENABLED=1`. No mesh credential fallback. The broker starts
the loopback OTLP receiver by default unless `OPENSCOUT_OTLP_DISABLED=1`. A broker with
local-admin-key isolation does not start the optional listener; use standalone
serve with a private database and an unused loopback port instead:

```sh
OPENSCOUT_OTLP_HUB_ENABLED=1 OPENSCOUT_RUNTIME_ENTRYPOINT=source \
  bun packages/runtime/bin/openscout-runtime.mjs otel serve \
  --database "$HOME/.local/state/scout-collector/observations.sqlite" --port 43160
```

Set the process environment for each harness **before** starting it. Replace
43160 in every example if the receiver uses another port. For
[Claude Code](https://code.claude.com/docs/en/monitoring-usage):

```sh
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_METRICS_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:43160
# On versions supporting beta traces:
export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1 OTEL_TRACES_EXPORTER=otlp
```

For [Codex](https://developers.openai.com/codex/config-reference/), merge the
following into the existing configuration (do not add a second `[otel]`):

```toml
[otel]
log_user_prompt = false
exporter = { otlp-http = { endpoint = "http://127.0.0.1:43160/v1/logs", protocol = "binary" } }
trace_exporter = { otlp-http = { endpoint = "http://127.0.0.1:43160/v1/traces", protocol = "binary" } }
metrics_exporter = { otlp-http = { endpoint = "http://127.0.0.1:43160/v1/metrics", protocol = "binary" } }
```

### What crosses the network

After a local SQLite append, Scout coalesces recognized observations into
10-second windows per harness and native session. One Hub `session.upsert`
contains `payload.telemetry.schema = "scout.otlp.summary/1"`: signal counts,
error-span count, observed request-log token buckets (decimal strings), and
allowlisted delta counters. Missing token buckets are absent; cache and
reasoning semantics are vendor-specific. Never sum counts across signals to
infer spend. Cumulative metric exports are not repeatedly added. A missing
session ID goes into an explicitly host-scoped telemetry session; conflicting
IDs or unknown emitters are skipped. The host stream key uses the enrolled
host ID, not telemetry-supplied identity. A summary does not declare a runner
connected, a turn completed, or any operator authority. No prompts, log bodies,
paths, raw attributes, or user identities are sent.

`GET /health` distinguishes local admission/persistence from Hub acknowledgements,
failed windows and overflow. A successful OTLP export is **not** a Hub receipt.
In forwarding mode a single resource can queue 1024 records to accommodate
native Codex exit bursts. The global byte and item caps are unchanged.
No retry or disk replay: at most 128 pending groups and four outbound calls,
with a five-second deadline per window. Changed or revoked enrollment prevents
queued windows from being sent to a new destination. Restart with the new
enrollment to resume forwarding. Use `otel status --port 43160` for health
and `otel tail --port 43160` for local observations.

## Optional customer organization rollups

The separate `readVendorAnalyticsDay` hook from
`@openscout/runtime/session-hub` performs no work until a caller supplies a
customer credential and a UTC reporting day. It only issues bounded, paginated
GETs to fixed vendor endpoints; raw rows, keys and member IDs are not
returned or written to Scout. No Compliance, audit, membership or vault APIs.
The caller owns scheduling, secret custody, customer association and storage.
Do not put analytics credentials in harness telemetry or in the cloud emitter.

```ts
const day = "2026-12-01";
await readVendorAnalyticsDay({ vendor: "anthropic", apiKey: customerKey }, day);
await readVendorAnalyticsDay({ vendor: "openai", workspaceId, apiKey: workspaceKey }, day);
```

- [Anthropic Usage and Cost Analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api):
  use an authorized organization key (Enterprise: `read:analytics`). Reads
  requests, total tokens and **USD cents** at the organization level.
- [OpenAI Workspace Analytics](https://learn.chatgpt.com/docs/enterprise/analytics-api):
  the workspace's unified daily usage endpoint must be enabled. Use a
  workspace-scoped Admin key with `enterprise.analytics.usage.read`. Sums
  reported credits and actual USD separately; never substitutes estimated cost.
  These are workspace totals, not a per-Codex-session bill.

A failed page rejects the read rather than returning a partial day's totals.
Absent measurements mean “not reported”, not zero. Neither vendor report is
added to OTLP summaries.
