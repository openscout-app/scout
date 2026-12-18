# Normalized sessions

The [session brief](live-session-briefs-and-roles.md) answers "where is this
session?" in a few lines. Some readers need more: an agent that joins sessions
in `query`, a client that renders turns, or a tool that compares
harnesses. They need one typed shape for a session and its turns, replies and
tool calls, and the same shape for every harness.

The normalized session is that shape. Each item in it carries a `rawRef`. A
reader follows the ref to the original transcript records behind the item.

The contract is a set of Zod schemas in
[`packages/protocol/src/normalized-session.ts`](../../packages/protocol/src/normalized-session.ts).
The TypeScript types come from `z.infer`. The JSON Schema comes from
`z.toJSONSchema` through `normalizedSessionJsonSchemas()`. The schemas are the
only definition; no type is declared twice.

## Surfaces

| Read | HTTP | `query` |
| --- | --- | --- |
| One session | `GET /v1/observed-sessions/normalized` | `scout.session.normalized({ ref?, nodeId?, harness?, nativeSessionId?, turns? })` |
| Raw records | `GET /v1/observed-sessions/raw` | `scout.session.raw({ rawRef, nodeId? })` |
| JSON Schema | — | `scout.session.jsonSchema()` |

`query` adds no MCP tool. The operations sit in the `session` describe
section (`{ describe: "session" }`) and need the `sessions` query grant. Remote
principals cannot call these operations, even with the sessions grant. A
custom tool filter must also allow `tail_events`, not just `session_radar`.

Both routes are `local` in the mesh route matrix: a host reads only its own
sessions. Only direct local callers (loopback or Unix socket) are allowed. Remote,
guest, scoped, peer, forwarded and browser-origin requests get 403. To read another host, ask that host.

## Normalized read

`GET /v1/observed-sessions/normalized` takes the brief's selector: `ref`, or
the exact `nodeId` + `harness` + `nativeSessionId` tuple. `turns` sets how many
of the newest turns to return: default 5, from 1 to 20. Any other parameter
returns 400 `invalid_session_query`.

The response is a `NormalizedSession` (`scout.normalized-session/v1`):

- `identity`: `nodeId`, `harness`, `nativeSessionId`.
- `state`: `working`, `waiting_on_operator`, `blocked`, `errored`, `idle`, or
  `unknown`.
- `blockers`: up to 5, each with a `kind` (`approval`, `question`, `choice`,
  `stated_blocker`, `failure`, `error`), `text`, `options` for a choice, and a
  `rawRef`.
- `turns`: oldest first. Each turn has its `prompt`, `replies` (at most 6) and
  `toolCalls` (at most 20). `omitted` counts the items dropped by these limits.
- `coverage`: the transcript format (`jsonl` or `records`), its size, whether
  the read window was truncated, and how many older turns were left out.

Text is redacted and clipped: prompts at 600 characters, replies at 800, tool
targets at 160. Home directories are folded to `~`.

The runtime validates every response against `NormalizedSessionSchema`. A
response that does not match returns 500 `normalized_session_contract_violation`
with the failing path. It is never sent in a malformed shape.

### Blocked and waiting states

A turn can end with a question to the operator. Before this contract, such a
session reported `state: "idle"` and `blockers: []`, so radar and
`peek --until blocked` did not see it.

The last reply of a finished turn is now checked for three endings:

| Ending | Blocker kind | Normalized state |
| --- | --- | --- |
| A `Blocker:` or `Blocked on:` line | `stated_blocker` | `blocked` |
| A question followed by two or more enumerated options | `choice` | `waiting_on_operator` |
| A final paragraph that ends with a question | `question` | `waiting_on_operator` |

Code blocks and inline code are ignored. `Blocker: none` is not a blocker.

The brief puts the same finding in its `blockers` list. Its `activity.state`
stays `idle`, so `peek --watch --until idle` and radar's active filter behave
as before. `peek --until blocked` and radar's blocker flag now fire.

## Raw refs

A `SessionRawRef` names a span of one session's transcript. It never names a
file:

- `jsonl_span`: `{ harness, nativeSessionId, byteStart, byteEnd }` for
  line-oriented transcripts. The span covers whole lines.
- `record_id`: `{ harness, nativeSessionId, recordId }` for harnesses whose
  store is read as a whole (OpenCode, for example).

`GET /v1/observed-sessions/raw?rawRef=<json>` resolves a ref. It accepts only
`rawRef` (JSON, at most 2048 characters) and `nodeId`.

Resolution is contained by construction:

1. The ref is parsed with `SessionRawRefSchema`. Unknown keys, such as `path`,
   are rejected.
2. The session is resolved through the observed-session inventory by
   `harness` and `nativeSessionId`, with an exact id match. The transcript is
   the one that discovery found for that session, and no other file.
3. The file is opened read-only without following symlinks. A symlinked
   transcript is refused.
4. A span starts at a line boundary and ends just after a newline or at EOF.
   A final line without a newline must parse as JSON. The 64 KiB window omits
   any record cut by the cap, even the first. An unfinished final write is
   likewise omitted. Both omissions set `truncated`. Ends beyond EOF are
   clamped and marked truncated. Boundary probes do not count toward `bytes`.
5. Each record is redacted before clipping to 16,384 characters. For `record_id`, internal
   keys are removed first.

The response is a `SessionRawSlice` (`scout.session-raw-slice/v1`) with the
records, the byte count, and `truncated`.

| Error | Status | Meaning |
| --- | --- | --- |
| `invalid_raw_ref` | 400 | The ref is not valid JSON or does not match the schema |
| `raw_ref_kind_mismatch` | 400 | A `jsonl_span` for a record store, or the reverse |
| `raw_ref_misaligned` | 400 | The span starts or ends inside a line |
| `raw_ref_not_found` | 404 | The record is no longer in the session |
| `raw_ref_out_of_range` | 416 | The span starts at or beyond EOF, or the file shrank during the read |
| `session_source_too_large` | 413 | A whole-file store is over 512 KB |
| `session_raw_busy` | 503 | Too many concurrent reads; retry |

A transcript can change between reads. When a ref fails with a 4xx, read the
normalized session again for fresh refs.

## Harness coverage

Claude, Codex, Pi and Antigravity use the brief's projection for state and
blockers. The other harnesses (OpenCode, Kimi, Grok and the rest) use their
tail sources. For these, the final reply is checked for an ask in the same
way. A recent tool call or reply without a final answer counts as `working`.

Turns, replies and tool calls come from each harness's tail source in every
case, so the item shapes are the same across harnesses.

## Example

```js
const s = await scout.session.normalized({ ref: "my-session", turns: 3 });
if (s.state === "waiting_on_operator") {
  const ask = s.blockers[0];
  if (!ask?.rawRef) return { state: s.state, ask: ask?.text };
  const raw = await scout.session.raw({ rawRef: ask.rawRef });
  return { ask: ask.text, options: ask.options ?? [], source: raw.records };
}
return { state: s.state, lastTurn: s.turns.at(-1) };
```
