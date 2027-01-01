# scout file-stream

Follow a session on the owning Scout broker through the mesh. Build the extension
with `bun packages/runtime/scripts/build-file-stream.ts` from the repository root.
On the viewer machine install the folder with
`scout extensions install file-stream packages/runtime/dist/extensions/file-stream`.
Use `extensions update` for an existing installation. Both brokers must support
file streaming. The owning machine needs no extension or SSH login.

    scout radar --all-hosts
    scout file-stream NODE/HARNESS/SESSION
    scout file-stream NODE/HARNESS/SESSION --control

Use the exact identity from Scout radar. The local broker resolves the owner,
requires an authenticated HTTPS mesh connection for a remote target and never
forwards through a second peer. Remote source reads require a signed control
grant. Guests, scoped, unsigned and observe-only callers are refused. The host
rechecks the grant every five seconds. Only grant control to machines allowed
to read project source. Ctrl-C closes the stream.

The local endpoint is POST /v1/tail/files with a JSON body containing ref and
a fresh UUID watch. The response is NDJSON. Send the same ref and watch with a
path field to follow an observed file in detail. An empty path releases that
focus. The peer endpoint /v1/mesh/tail/files binds the watch to the signing key.
Session frames list eligible relative paths. Event frames carry a public
summary, time, tool, optional call ID, observed path, range and partial edit preview.
Match tool results by call ID. The CLI follows the newest path automatically.
In --control mode the viewer chooses the focus over stdin with JSON lines like
{"path":"src/main.ts"}. EOF stops it. Live writes to the three most recent
edited files keep streaming independently of viewer focus. No repository scan.

Snapshots contain path, saved (mtime in ms) and text. On first selection base
may be {kind:"head",text:...} or {kind:"new",text:""}. Missing indicates removal.
Unavailable indicates an unsupported file or read error. A heartbeat arrives
every ten seconds. Reconnect with a new watch and deduplicate by ID. Replay
is bounded to 180 events and 256 observed paths. There is no durable history.

Only supported non-hidden project source paths in the owning broker's session
brief or structured file tool calls qualify. No arbitrary shell command parsing.
Files must be regular, unlinked UTF-8 text up to 160000 bytes. Changes from any
writer can appear. Sampling every 500 ms can combine saves. Registered secrets
are redacted, but source and Git history can still contain sensitive material.

Pass --conversation ID up to twice to include explicit side conversations.
Remote messages must be shared and originate on the owning machine. A private
or unavailable conversation emits disconnected and leaves the file stream open.
