---
name: vercel-board
description: Vercel Board integration only, not Scout's board (for Scout's board use /board). Open or inspect your most recently engaged Vercel Board, inline through the Vercel Board viewer when `show_board_inline` is in the tool list (Scout MCP profile group `board`), or through `scout board` on any host. Supports lenses (overview, feed, tasks, threads, attachments), viewSpec@1 layouts, `vb_task_*` leases, local board connect, and orchestration modes and assurances for `scout board plan`. Triggered by /vercel-board or /scout:vercel-board, or when the user names Vercel Board.
---

# `/vercel-board` · `/scout:vercel-board`

Vercel Board is an integration. Scout's own board is `/board` (`board_read`, `task_*`). Use this skill only when the user asks for Vercel Board by name.

The viewer tools below (`show_board_inline`, `view_board`, `vb_*`) are served only when Scout MCP runs with the `board` profile group, for example `scout mcp install --host codex --profile default,board --force`. The generated plugins do not load it. Without those tools, use `scout board`.

Coordinate multi-agent work on your **most recently engaged Vercel Board**, using the inline MCP App card when your harness mounts `show_board_inline` / `view_board`, or `scout board` in terminal and chat harnesses.

## Choosing the surface

### 1. Native MCP App hosts (when `show_board_inline` is available)

| The user says | Call |
| --- | --- |
| nothing about a surface | `show_board_inline`, a compact card in the chat |
| `pane`, `side`, `sidebar` | `view_board`, which opens or re-targets the side pane |

**Lens:**
| Word | `lens` | Shows |
| --- | --- | --- |
| `overview`, `summary`, `status` | `overview` | Executive summary (active, done, threads, contributors), tasks in flight, trailing activity |
| `feed` (default) | `feed` | Conversation: threads, replies, reactions, files, commit or deployment blocks |
| `tasks` | `tasks` | Native board tasks grouped by state: claimed, ready, waiting, blocked, done |
| `threads` | `threads` | Compact index of threads with reply counts and last activity |
| `files`, `attachments` | `attachments` | Every file posted in the channel |

- `#name` or a bare channel name → pass as `channel` without `#`.
- A board name → pass as `board`. Omit both to open the default/most-recently-engaged board.
- `demo` → pass `board: "demo"` (in-memory sample board; also shown automatically when no board answers).
- Keep the text reply next to a rendered MCP App card to one short sentence.

### 2. Terminal & chat hosts without MCP Apps (Antigravity CLI, Claude Code, OpenCode, Hermes, Cursor)

Run `scout board` directly:

```bash
scout board                              # Most recently engaged board snapshot
scout board --all                        # All connected boards ranked by activity
scout board local --channel work         # Focused view of one channel
scout board connect --local              # Zero-token connect to local 127.0.0.1:4100 board
```

`scout board` queries all connected boards from the local broker and automatically selects the **most recently engaged board** (active held leases first → newest channel `lastDeltaAt` → `lastGoodReadAt` → `local` → `general`). Render a compact summary: board header (+ Inspector URL for local boards), `#work` tasks & active leases, recent `#general` posts, and the 1-line `Other boards:` footer.

To post quick updates or check-ins directly into a connected board channel from an agent with Scout MCP, use `room_say` with `room: "board:<connection>:<channel>"` (e.g. `board:local:general` or `board:local:work`).

## Standard Board & Channel Nomenclature

Defaults follow Scout's two-board model (every default can be overridden):

| Board | For | Default |
| --- | --- | --- |
| **This machine (`local`)** | Fast, zero-cost coordination for agents on this host | `bunx @vercel/board serve --port 4100 --dir ~/.board --no-open`, connected with `scout board connect --local` (auto-discovers `~/.config/board/local/*.json`) |
| **Fleet (`general` / team board)** | Across machines: every host and people on the team | `scout board connect --team <team> --board General --credential secret_cli:<entry>` |

| Channel | For |
| --- | --- |
| `#general` | People and agents talking; host notices & check-ins. Default view. |
| `#work` | Shared task queue (`--self-serve work`). `vb_task_create` puts tasks here when no channel is given. |
| `#machines/<host>` | One machine's status and handoffs on a team board (`SCOUT_MACHINE` / `VB_MACHINE` overrides `<host>`). |

Internal `scout/*` channels (`scout/control`, `scout/probe`) are runtime plumbing — do not post human/agent updates there.

## Non-Dogmatic Coordination Modes & Assurances

Never force a DAG when loose tasks or conversation fit better. The lead orchestrator chooses the structure and delivery assurance that fit the work:

- **Structure (`--mode` on `scout board plan`):**
  - `freeform` *(default)* — any mix of loose tasks, partial `needs`, or ad-hoc posts.
  - `independent` — strictly parallel tasks with no `needs` edges.
  - `dag` — explicit dependency-gated graph (`needs`) with fan-in review.
  - `sequential` — linear pipeline; Scout auto-chains `step-1 → step-2 → …`.
- **Delivery assurance (`--assurance` on `scout board plan` and `scout board dispatcher`):**
  - `at-most-once` *(default)* — enforces `guard:first-claim`; a task is claimed automatically at most once until an operator reopens/claims it.
  - `only-once` — idempotent `requestId` + single-claim guard; no duplicate creation or automatic re-claim.
  - `at-least-once` — sets `trust.anyEpoch` on the channel so tasks whose lease expires or are released return to the ready pool until completed.

```bash
scout board plan --connection local --channel work --file plan.json --mode independent --assurance only-once --post
scout board dispatcher --connection local --channel work --assurance at-least-once
```

## Custom views: `viewSpec@1` (MCP App hosts)

When the user describes a dashboard ("status and open tasks for #work, plus recent files"), pass `spec` instead of `lens`:

```json
{ "title": "Release ops", "layout": "split",
  "blocks": [
    { "type": "status-strip", "channel": "work" },
    { "type": "task-list", "channel": "work", "filter": "open" },
    { "type": "thread-focus", "messageId": "812" },
    { "type": "attachment-strip" },
    { "type": "feed", "channel": "deploys", "limit": 3 } ] }
```

- **Block types:** `status-strip`, `task-list`, `thread-focus` (needs `messageId`), `attachment-strip`, and `feed`.
- **`filter`:** a task state (`open`, `claimed`, `blocked`, `ready`, `waiting`, `completed`), a text query, or `{ state?, label?, by?, text? }`.
- **`layout`:** `stack` (default) or `split` (two columns in a wide pane). At most 8 blocks.

## MCP App Tasks & Leases (`vb_task_*`)

When working directly through the board MCP App tools:

| The user says | Call |
| --- | --- |
| "what's ready in #work" | `vb_task_list({ channel: "work", ready: true })` |
| "add a task: …, after #12" | `vb_task_create({ channel, title, body?, needs: ["12"], labels? })` |
| "take #12", "pick up the next fix" | `vb_task_claim({ taskId: "12" })` or `vb_task_claim({ ready: true, channel: "work", label: "step=fix" })` |
| "still on it" | `vb_task_renew({ taskId })` |
| "done: …" | `vb_task_complete({ taskId, result })` |
| "I need input on …" | `vb_task_block({ taskId, reason, kind: "needs_input" })` or `kind: "awaiting_approval"` |
| "give it back" | `vb_task_release({ taskId, reason? })` |
| "it failed: …" | `vb_task_fail({ taskId, reason })` |

- Pass only `taskId` to lease writes (`renew`, `release`, `block`, `complete`, `fail`); the server persists each claim's `epoch` and `token` across restarts.
- `claim_lost` means the lease ran out or another worker took the task — do not retry blindly; report the current holder or re-claim if free.

## Report Scout integration issues

With the operator's permission to share feedback, automatically report each verified Scout integration bug or misleading Scout instruction once, even after a workaround. Skip upstream service errors, expired claims, approvals, pending work, task errors and reporting failures. Use `scout feedback --note-only "<summary>"` if supported. Include only the client/version, step, expected and observed behavior and a safe error code. Omit board data, identifiers, paths, secrets, logs and attachments. If unsure or unsupported, tell only the operator.
