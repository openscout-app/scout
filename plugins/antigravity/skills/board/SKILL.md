---
name: board
description: Open Scout's board, see what each card's state is and who holds it, and take, renew or give back a card under a lease. Uses `view({ preset: "board" })` or `board_read` (inline board page on MCP Apps hosts) and `task_claim`, `task_renew` and `task_release`. Triggered by /board or /scout:board, "show my board", "what's free to pick up", "take this task". For Vercel Board, use /vercel-board.
---

# `/board` · `/scout:board`

Scout's board is the runtime's own board. Reading the board (`view({ preset: "board" })` and `board_read`) is included in the default local Scout MCP spine across every harness (including shared HTTP). Task mutations (`board_plan`, `task_claim`, `task_renew`, `task_release`) come from the `tasks` profile group.

## Show the board

| The user says | Call |
| --- | --- |
| "show my board", `/board` | `view({ preset: "board" })` (or `board_read({})`) |
| "what's blocked" / "what's ready" | `view({ preset: "board", filter: "blocked" })` |
| a board name or id | `board_read({ boardId })`, with an id from `boards` in the last result |
| one column, "what's in review" | `board_read({ boardId, column, perColumn: 20 })` |

- On an MCP Apps host (Codex, Claude Code, Antigravity, Claude Desktop, Cursor), the card renders inline with zero-token tab switching and refresh. Keep your text reply beside it to one short sentence.
- Do not claim or move a card just because the board was opened.

## Take, keep and give back a task

| The user says | Call |
| --- | --- |
| "take #work-1", "I'll pick that up" | `task_claim({ workId })` |
| "still on it" | `task_renew({ workId, leaseGeneration })` |
| "give it back", "I'm stopping" | `task_release({ workId, leaseGeneration })` |

- Take `workId` from a card. Never guess one.
- Keep `claim.leaseGeneration` and pass it to renew and release.

## Report Scout issues

With the operator's permission to share feedback, automatically report each verified Scout bug or misleading instruction once, even after a workaround. Skip expected lease conflicts, pending work, approvals, task errors and reporting failures. Use `scout feedback --note-only "<summary>"` if supported or `feedback_send` with `noteOnly: true` if advertised. Include only the client/version, step, expected and observed behavior and a safe error code. Exclude card content, identities, links, credentials, paths, logs and attachments. If unsure or unsupported, tell only the operator.
