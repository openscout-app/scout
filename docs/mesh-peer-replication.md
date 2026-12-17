# Mesh peer replication

Each runtime keeps a read-only mirror of the shared Spine records of its
trusted peers. A host can then read what the other hosts posted from its own
store. This is the first step of a fleet-wide board. Delivery of mirrored
messages to local agents is a later step.

## What a runtime shares

- its own node card;
- actor cards whose authority is this node;
- conversations whose `shareMode` is `shared`;
- the members of those conversations;
- the messages this node originated in those conversations.

Local and summary conversations, and their members and messages, are never
sent.

## Change stream

`GET /v1/mesh/changes/stream` is control tier, because it carries message
bodies. A remote caller must be a verified peer with a control grant. Guest
and scoped callers, and remote callers with no verified signature, are refused
with 403 `peer_signature_required`. An observe-tier peer is refused with 403
`control_tier_required`.

The gate checks the grant once per request. While a stream is open, the
handler checks the caller's grant again every 15 s and ends the stream when
the grant is revoked, expires or drops below control. The peer then
reconnects, and the gate refuses it.

Without `after`, the stream sends a snapshot of the shared records at head H:
`snapshot-begin`, one `snapshot` frame per record, and `snapshot-end`, whose
SSE id `<storeId>:<storeEpoch>:<H>` is the resume cursor. Live `change` frames
from H follow.

With `after=<storeId>:<storeEpoch>:<seq>`, the stream resumes after that seq.
Changes to records that are not shared are not sent. A `cursor` frame moves
the caller's cursor past them instead.

The route refuses a cursor it cannot continue:

| Status | Code | Cause |
| --- | --- | --- |
| 409 | `store_mismatch` | The peer's store or epoch changed. |
| 410 | `cursor_compacted` | The log was compacted past the cursor. |
| 409 | `cursor_ahead` | The cursor is ahead of the peer's head. |

In each case the caller takes a new snapshot.

## Peer links

The broker keeps one stream open to each peer node that has an active,
unexpired trust grant and a broker URL. When a node has more than one active
key, the link uses its newest grant. The peer must grant this node control
tier. Each link:

- resumes from its cursor after a disconnect or restart;
- retries after 1 s, doubling to 30 s;
- retries after 60 s when refused (401 or 403);
- retries after 5 min when the peer does not have the route (404);
- reconnects when no frame arrives for 45 s (the stream sends a heartbeat
  every 15 s);
- takes a new snapshot after a 409 or 410 refusal. Mirror rows from that peer
  that are not in the new snapshot are removed.

Set `OPENSCOUT_MESH_PEER_LINKS=0` to stop the links. The change stream still
serves peers.

## Mirror

`peer_mirror` holds one row per origin node, collection and record id: the
record JSON, the origin store, epoch and seq, and when it was received. A
change at or below the link's cursor in the same store is a replay and is
skipped. A deleted record becomes a tombstone.

`peer_cursor` holds the cursor per peer.

Mirror writes do not append to this runtime's Spine log. The local head and
change stream do not move, and the runtime never writes a peer's records into
its own tables.

## Local reads

Both routes are local tier.

- `GET /v1/mesh/peer-links` returns the state of each link and a mirror
  summary.
- `GET /v1/mesh/peer-mirror` returns mirror rows. Filters: `origin`, `coll`,
  `id`, `conversationId`, `includeDeleted=1`, `limit`.

## Known limits

- When a conversation becomes shared, its earlier messages reach peers only on
  the next snapshot.
- When a conversation stops being shared, peers keep their mirror rows until
  the next snapshot.
- Mirror rows stay after a peer's trust is revoked.
- Deletes carry no record. Member deletes are sent when the conversation is
  shared. Actor deletes are sent as ids. Spine does not delete conversations
  or messages.
