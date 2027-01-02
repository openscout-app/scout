# Slow event log

Every Scout process on a machine appends what took too long to one file,
`<support directory>/logs/slow-events.jsonl`. At 20 MB it moves to
`slow-events.jsonl.1`. `OPENSCOUT_SLOW_LOG_PATH` names another file.

| `kind` | `source` | Recorded when |
| --- | --- | --- |
| `stall` | `runtime` | the runtime's main thread took no turn for a second or more; written when it resumes |
| `request` | `runtime`, `web` | a response took 500 ms or more to start, or the client gave up first |
| `query` | `runtime`, `web-control-plane` | a synchronous SQLite call took 100 ms or more (see [slow SQLite diagnostics](slow-sqlite-diagnostics.md)) |
| `load` | `browser` | a page took 2 s to load, or a route change took 300 ms to paint |
| `build` | `build` | a web client or desktop app build ran for a minute or more |

Each line holds `ts` (when it ended, epoch ms), `iso`, `source`, `kind`, `name`,
`ms`, `pid` and sometimes `detail`. Names are routes with ids replaced by `:id`,
code locations or build names. No query strings, bodies, SQL or tokens.

The slowest events of the last hour:

```sh
jq -c --argjson since "$(( ($(date +%s) - 3600) * 1000 ))" \
  'select(.ts > $since) | [.ms, .kind, .source, .name, .iso]' \
  ~/.openscout/state/logs/slow-events.jsonl | sort -t'[' -k2 -rn | head -20
```

Streams count until their first header, and a route that waits on purpose adds
its wait to the limit. `OPENSCOUT_SLOW_REQUEST_MS` changes the runtime's request
limit and `OPENSCOUT_SLOW_DB_MS` the query limit; `0` turns either off. A
process killed mid-stall or mid-build records nothing.
