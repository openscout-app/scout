# Offline coordination replay

From the repository root, run `bun packages/runtime/src/coordination-mock/index.ts`.
The listener is loopback-only. It does not open a store, register a daemon, call
a model, or run tools. For an in-process client use
`createCoordinationMockEngine().fetch(request)` instead.

```sh
base=http://127.0.0.1:24555/v1/coordination
curl "$base/work?lens=map"
curl -X POST "$base/_mock/seek" -d '{"step":11}'
curl "$base/inbox"
curl -X POST "$base/_mock/reset" -d '{"scenario":"scale-1000x","seed":7}'
curl "$base/work?limit=100"
```

- Default fleet: step 0 is the board, 11 the permission gate, 15 the
  first proof, 18 the reopened review, and 27 completion.
- `POST _mock/step` accepts `{count?: number}` and optionally a work, decision
  or flight `ref` and `expectedVersion` together. A mismatch returns 409
  without advancing. This simulates CAS without adding a production write route.
- Use `next` as `before` on the same projection and filters. On 410 reload
  the first page. Pass the page's `resume` as `Last-Event-ID` on `stream`.
  Each step emits a named `coordination` event. Seek/reset emits `reset`:
  refetch the view. Without a resume ID the stream follows new events.
- Scale has 1,000 leaves plus 12 Missions. Long proof receipts deliberately
  force the 256 KiB cap before the 100-row limit.

## Portable recording

`Corpus` in corpus.ts is the JSON bundle schema: `scout.coordination.corpus/v1`,
`startMs`, baseline `initial` records and ordered `events`. Each event is a
patch keyed by kind and ID. One event equals one step. Use
`fixture("multi-host-fleet", 1)` or `fixture("scale-1000x", 1)` to serialize
the same datasets served by the listener.

```ts
import { extractCorpusFromSqlite, createCoordinationMockEngine } from "./index";
const corpus = extractCorpusFromSqlite(snapshotPath, { sinceMs, untilMs });
const engine = createCoordinationMockEngine({ corpus });
engine.seek(engine.state().totalSteps);
const invocation = corpus.events.find(e => e.kind === "invocation");
if (invocation) console.log(engine.respond(invocation.id));
```

Pass a **trusted, sanitized JSON bundle** as the optional positional argument
to the listener, not a database. The listener serves recorded fields as-is.
For capture, prefer a consistent offline SQLite snapshot. The extractor opens
only the explicitly supplied path read-only, in a query-only transaction.
It reads spine projections, work edges and retained events, not arbitrary
payloads. Earlier records form the baseline for a time window. Flight starts
and decision openings are inferred from retained timestamps; the revision
log has no historical values. Deleted records, intermediate states and spans
not persisted by the store cannot be recovered.

For richer recordings call `exportCorpusFromSnapshot([{kind, record}, ...])`
or append in delivery order with `recordCoordinationEvent(corpus, {kind, record})`.
Supply stable IDs, epoch milliseconds and the structural links in RecordEntry.
The recorder pseudonymizes identifiers, retains validated trace context and
allowlisted states, and drops free text including message bodies, task prompts,
model replies, tool data, credentials and metadata. Replay preserves reply
links and outcomes with placeholder text, not verbatim conversations.
Timestamps, trace IDs and topology may still be sensitive: review before sharing.
