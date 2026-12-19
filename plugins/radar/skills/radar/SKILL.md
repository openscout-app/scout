---
name: radar
description: Show which coding sessions on this machine need the user and which are working. Use when the user asks what needs them, what their agents are doing, which sessions are running or waiting, or for their radar.
---

# Scout Radar

Call `session_radar`. It needs no arguments.

- Without the Scout runtime it reads session metadata files on this machine: it sees live Claude Code sessions (including which wait for the user), their subagents, and Codex sessions updated recently. It reads up to 64 KiB from the start of each recent Codex rollout for metadata. It returns no conversation messages.
- With the Scout runtime it also knows what each session waits for, its goal and changed files, and `session_peek` gives a short brief of one session.
- `since` widens or narrows the window (`30m`, `2h`, `24h`, `7d`). `activeOnly: true` shows only sessions that are working or need the user. `project` filters by repo path or folder name.

Lead with what needs the user. Name sessions by title and repo, not by id.

Never substitute local results for a remote request. Other machines require the full Scout tools. If the user wants to enable local Peek, they can set up Scout: `bun add -g @openscout/scout && scout setup`.
