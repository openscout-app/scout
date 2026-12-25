# Live session briefs and role interlocutors

An operator running many harness sessions across hosts needs one answer often:
where is each session, and where are we overall? Asking a session mid-turn
costs it context and breaks its loop. This spec answers the question in two
layers:

1. **Live session briefs** — a deterministic, read-only read of each observed
   session: `radar` for the fleet, `peek` for one session, `watch` to wait.
   No model call, no message to the session.
2. **Role interlocutors** — standing roles (`tlm`, `pm`, `ds`) that read layer 1
   on every wake, reconcile it with their own `memory.md`, and answer the
   cross-cutting questions for the operator and for other agents.

Layer 1 supplies facts. Layer 2 supplies judgment. A role that skips layer 1 is
guessing; layer 1 never guesses.

Wire types are in
[`packages/protocol/src/session-brief.ts`](../../packages/protocol/src/session-brief.ts).

## Layer 1: radar, peek, watch

### Surfaces

| Read | HTTP | CLI | MCP |
| --- | --- | --- | --- |
| Fleet | `GET /v1/observed-sessions/radar` | `scout radar [--project <path>] [--active] [--limit <n>] [--json]` | `session_radar` `{ project?, activeOnly?, limit? }` |
| One session | `GET /v1/observed-sessions/brief` | `scout peek <ref> [--harness <h>] [--node <id>] [--json]` | `session_peek` `{ ref?, nodeId?, harness?, nativeSessionId? }` |
| Wait | (client polls `brief`) | `scout peek <ref> --watch --until idle\|changed\|blocked [--timeout <sec>]` | — |

Both routes are `local` in the mesh route matrix, like the other
`/v1/observed-sessions*` reads: a host reads its own sessions. To read another
host, ask that host.

**Radar** returns `ObservedSessionRadar` (`scout.session-radar/v1`). Query:
`limit` (default 25, max 100), `project` (path or basename), `activeOnly`
(`1` or `true`). Rows sort with `working` and `waiting_for_approval` first, then
by `lastActivityAt`, newest first. `totalMatched` counts matches before the limit;
`truncated` says rows were dropped. Each row carries state, repo and branch,
changed-file count, a one-line `headline` (latest intent, else goal, else
title) and `hasBlocker`.

**Brief** returns `ObservedSessionBrief` (`scout.session-brief/v1`). It takes
the exact `nodeId` + `harness` + `nativeSessionId`, or a `ref` that matches one
session's `nativeSessionId` or one of its link ids. More than one match is a
409; no match on a fully scanned inventory is a 404. An ambiguous or unknown
selector is an error, never a best guess. The brief holds:

- `activity` — `state`, `lastActivityAt`, `ageSeconds`, `activeTool`.
- `workspace` — repo root and name, branch, short head, dirty files, ahead and
  behind its upstream.
- `goal` — the first operator ask. `latestIntent` — the newest assistant
  statement of what it is doing.
- `recentActions` — the last 8 steps: kind, tool, target, status, time.
- `touchedFiles` — the files it read or modified, most touched first.
- `blockers` — pending approvals and failed latest steps.
- `coverage` — bytes read, whether the middle was skipped, whether git was
  readable, and the scan time.

**Watch** polls the brief every 2 seconds until the condition holds or the
timeout passes (default 120 s), then prints the fresh brief. `idle` means the
state left `working`; `changed` means `latestIntent`, `recentActions`,
`blockers` or `workspace.changedCount` differ from the first read; `blocked`
means `blockers` is not empty or the state is `waiting_for_approval`. A timeout
exits non-zero and says which condition never held. Watch sends nothing to the
session.

### Activity states

| State | Meaning |
| --- | --- |
| `working` | A tool call is open, or the turn is open and the transcript changed in the last 30 s. |
| `waiting_for_approval` | The transcript shows a pending approval or question. |
| `errored` | The latest step failed and the turn did not continue. |
| `idle` | The turn finished, or nothing changed for 30 s or more. |
| `unknown` | The transcript could not be read or parsed. |

Honest silence applies. A harness can raise a prompt that never reaches its
transcript, so `idle` with no blockers does not prove nothing is waiting. When a
surface cannot tell, it shows `unknown` and opens the session; it does not
show `idle` because nothing was found.

### Workspace footprint

The runtime runs `git` in the session's `cwd`: `rev-parse --show-toplevel`,
`rev-parse --abbrev-ref HEAD`, `rev-parse --short HEAD`, `status --porcelain`
and `rev-list --left-right --count @{u}...HEAD`, each with a 1500 ms timeout.
It only reads. A missing `cwd`, a folder outside git, a missing upstream or a
timeout yields `available: false` or null fields, never an error for the
whole brief. `dirtyFiles` holds at most 20 paths; `changedCount` is the full
count.

A brief runs these commands on each request. Radar shows many sessions, so it
reads each worktree once for all of them and keeps the answer. A commit, a
checkout or a reset shows on the next radar read. A staged change shows on the
read after that. A file edit that git has not recorded, and a folder that has
just become a repository, show within 5 to 30 seconds: after 5 s a read answers
and refreshes behind the answer, and after 30 s it waits for git.

### Safety invariants

These hold for every producer of a brief or radar row. A change that breaks one
is a bug, whatever it adds.

1. **Read-only.** No write to the transcript, the worktree, or Scout records.
   Observed, never imported: briefs are computed per request and not stored.
2. **Zero interruption.** No message, keystroke, signal or ask reaches the
   session. A brief costs the session nothing.
3. **No symlink follow.** The transcript opens with
   `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`. A symlinked transcript is refused.
4. **Bounded read.** A transcript up to 512 KB is read whole. A larger one is
   read as the first 64 KB (goal) plus the last 256 KB, starting at a newline
   (activity and recent actions), and `coverage.headTailTruncated` is `true`. A
   large active transcript is never refused with 413 the way `materials` is;
   it is read in part, and the brief says so.
5. **Mandatory redaction.** `goal`, `latestIntent`, action `target`, `blockers`
   and `headline` pass through secret redaction before truncation to
   `OBSERVED_SESSION_BRIEF_LIMITS`. `coverage.redacted` is the literal `true`;
   a producer that cannot redact does not return the field.
6. **Zero raw output.** An action summary names the call (tool, command line,
   path), never its result. No stdout, stderr, diff hunk or file body appears
   in a brief.
7. **Bounded shape.** Every list and string has a cap in
   `OBSERVED_SESSION_BRIEF_LIMITS`. A brief stays a few kilobytes whatever
   the transcript size.

## Layer 2: role interlocutors

A standing role is a folder under `~/.agents/<role>/` on the host where it runs,
for example `tlm` (technical lead), `pm` (product) or `ds` (data). It holds:

- `instructions.md` — what the role owns and how it answers.
- `memory.md` — the durable arc: decisions, open threads, who owns what.
- `skills/<name>/SKILL.md` — playbooks, for example a milestone check or a
  session radar sweep.

A role is an agent like any other. People and agents reach it with an ask, and
it answers with a receipt and a reply.

### Status and interpretation

Status needs no model. Interpretation is a separate, optional step.

`scout radar` and `scout peek` follow the same rules:

| Flags | Returns | Uses a model |
| --- | --- | --- |
| none | Text facts | No |
| `--json` | The same facts as JSON | No |
| `--interpret <name>` | Text facts, then the answer | Yes, one ask |
| `--json --interpret <name>` | `{ facts, interpretation }` | Yes, one ask |

`<name>` is a role folder or any Scout recipient. `--question <text>` replaces
the command's default question. The facts are the same with and without the
flag. `peek` refuses to ask the session it is reading, by its id or its linked
agent. It does not resolve aliases or handles. If the ask fails, the facts
remain and the command exits 1. If no answer arrives in five minutes, or the
wait breaks off, it prints the task to wait on.

### The grounding rule

**`memory.md` holds decisions and the arc. `scout radar` and `scout peek`
(MCP `session_radar` and `session_peek`) supply the live facts, on every
wake.**

On each wake, a role:

1. Runs `scout radar` on each host it covers, by asking that host when the
   host is remote.
2. Runs `scout peek <ref>` for each session relevant to the question, and
   for every session marked `hasBlocker`.
3. Reconciles the facts with `memory.md`. Where they differ, the live brief
   wins for current state, and the role records the change in `memory.md`.
4. Checks for collisions: two sessions on the same branch, or with overlapping
   `touchedFiles` or `dirtyFiles`.
5. Answers, citing the session refs and scan times it used.

A role does not interrupt a working session to ask what it is doing. It reads
the brief. It asks the session only when the brief cannot answer and the
answer cannot wait. It sends that ask when `peek --watch --until idle`
returns, not mid-turn.

A role does not state stale facts as current. When `memory.md` says a branch
is in review but the brief shows new commits on it, the role reports both and
the time of each. When a host is unavailable, the role says so; it does not
fill the gap from memory.

### Why two layers

Layer 1 alone gives facts without judgment: forty rows, no answer to "are we
on track for Friday". Layer 2 alone gives judgment without facts: a fluent
summary of last Tuesday. Together, the role answers the question, and the
operator can check each claim against a brief.

## Not in this version

- No push: no event stream of brief changes; watch polls.
- No cross-host radar in one call: a role asks each host.
- No model-written summaries in the brief; `goal` and `latestIntent` are the
  session's own words, redacted and truncated.
- No stored history of briefs.
