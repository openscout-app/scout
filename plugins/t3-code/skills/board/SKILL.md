---
name: board
description: Open Scout's board, see what each card's state is and who holds it, and take, renew or give back a card under a lease. Uses `board_read` (inline board page on MCP Apps hosts) and `task_claim`, `task_renew` and `task_release`. Triggered by /board or /scout:board, "show my board", "what's free to pick up", "take this task". For Vercel Board, use /vercel-board.
---

# `/board` · `/scout:board`

Scout's board is the runtime's own board. A board is one work lifecycle. A column is a station in that lifecycle. A card is a Scout work item, which this skill calls a task.

The tools come from Scout MCP's `tasks` profile group. The generated plugins load it. If `board_read` is not in your tool list, say that the `tasks` group is missing and give the fix: `scout mcp install --host <host> --profile default,tasks --force`.

## Show the board

| The user says | Call |
| --- | --- |
| "show my board", `/board` | `board_read({})` |
| a board name or id | `board_read({ boardId })`, with an id from `boards` in the last result |
| one column, "what's in review" | `board_read({ boardId, column, perColumn: 20 })` |
| "more" in one column | `board_read({ boardId, column, perColumn, cursor })`, with the cursor from `page.nextByColumn[column]` |

- On an MCP Apps host (Codex, Claude Code, Claude Desktop, Cursor, T3 Code), `board_read` opens the board page inline. The page refreshes itself. Keep the text reply next to it to one short sentence.
- On a host that does not render MCP Apps (OpenCode, Hermes), summarize the result: the board name, then each column with its count and its cards. For each card give the title, the owner, and the holder with the time left on the lease.
- Each card has a `url` to the work item in Scout's web view. Give it when the user wants to open a card. It is `null` when no web origin is known.
- The page and `board_read` only read. Do not claim or move a card because the board was opened.

## Take, keep and give back a task

| The user says | Call |
| --- | --- |
| "take #work-1", "I'll pick that up" | `task_claim({ workId })` |
| "still on it" | `task_renew({ workId, leaseGeneration })` |
| "give it back", "I'm stopping" | `task_release({ workId, leaseGeneration })` |

- Take `workId` from a card. Never guess one.
- A claim returns `claim.leaseGeneration` and `claim.leaseExpiresAt`. Keep the generation and pass it to renew and release. A card's `claim.leaseGeneration` has it too.
- The default lease is 15 minutes. Pass `leaseMs` for a longer or shorter one. Renew before `leaseExpiresAt` while you are still working.
- The holder becomes the task's owner. When a lease runs out, the next claim can take the task.
- A refused call is a tool error with a `code`: `work_claim_held`, `work_claim_owner_mismatch`, `work_claim_not_held`, `work_claim_stale_generation` or `work_claim_closed`. It also carries the holder, `retryAfterMs` and a hint. Report the holder and the time left. Do not retry in a loop.

## Move a task

`board_read` lists the columns a card can move to in `next`. Moving a card is `work_move`, and recording a review is `work_review`. Both are in the `work` profile group, which the generated plugins do not load. If they are not in your tool list, tell the user which move to make and that it needs the `work` group.

## Command line

There is no `scout` command for Scout's board yet. `scout board` is the Vercel Board command: do not use it for `/board`.

## Report Scout issues

With the operator's permission to share feedback, automatically report each verified Scout bug or misleading instruction once, even after a workaround. Skip expected lease conflicts, pending work, approvals, task errors and reporting failures. Use `scout feedback --note-only "<summary>"` if supported or `feedback_send` with `noteOnly: true` if advertised. Include only the client/version, step, expected and observed behavior and a safe error code. Exclude card content, identities, links, credentials, paths, logs and attachments. If unsure or unsupported, tell only the operator.
