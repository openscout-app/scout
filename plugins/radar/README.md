# Scout Radar for Claude

Scout Radar shows which coding sessions on this machine need you and which
are working. It covers Claude Code and Codex. It works without the Scout
runtime, and it reads the runtime instead when one is running on this
machine.

It adds two tools and one card:

| Tool | Without the Scout runtime | With the Scout runtime |
| --- | --- | --- |
| `session_radar` | Live Claude Code sessions, the ones waiting for you, their subagents, and recently updated Codex sessions, with repo and branch | Every session Scout sees on this machine, what each waits for, its goal and changed files |
| `session_peek` | Says the runtime is needed | A short, redacted brief of one session |

The Radar card shows the same result in Claude: what needs you first, then
what is working.

## Install

From a checkout of this repository:

```bash
bun scripts/build-radar-plugin.ts /path/to/new/folder
claude plugin install /path/to/new/folder
```

The server needs Node.js 18 or newer and has no dependencies.

## Privacy

Scout Radar reads files on this machine and writes nothing. It keeps nothing
between calls, starts no process, and connects to nothing but the Scout
runtime on this machine's loopback address.

Without the Scout runtime it reads only these paths. `~/.claude` is
`CLAUDE_CONFIG_DIR` when set, and `~/.codex` is `CODEX_HOME` when set.

| Path | What it reads |
| --- | --- |
| `~/.claude/sessions/<pid>.json` | Each Claude Code process's status file: session id, status, folder, name and update time. It never opens the `.key` files in that folder. |
| `<session folder>/.git/HEAD` | The branch of each live Claude Code session. For a worktree, the `HEAD` file its `.git` file points to. |
| `~/.claude/projects/*/` | File names and modification times, to count recent sessions and find a live session's subagents. It opens no file there. |
| `~/.codex/session_index.jsonl` | Codex thread ids, names and update times. It reads at most the last 4 MiB. |
| `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | The first line of each file from the last 2 days, at most 64 KiB, and only its session id, folder, git branch, originator and parent thread. It skips Codex's automatic Guardian reviews. |

It checks whether each Claude Code process is still running with a signal-0
check, which does not affect the process.

With the Scout runtime it calls `http://127.0.0.1:43110/health` (300 ms
timeout) and then `/v1/observed-sessions/radar` or
`/v1/observed-sessions/brief` (3 s timeout). `OPENSCOUT_BROKER_URL` changes
the port; any address other than `127.0.0.1`, `localhost` or `[::1]` is
ignored. It does not follow redirects.

Session titles, folder names and branch names from these reads go into the
tool result, so they become part of your conversation with Claude.

## Without and with the runtime

Without the runtime, the radar is a quick sweep: it knows a Claude Code
session is working or waiting for you, but not what it waits for. Codex
sessions show as recently updated, because their files do not say whether a
turn is running.

The Scout runtime watches sessions as they run. To set it up:

```bash
bun add -g @openscout/scout && scout setup
```

After that, `session_radar` reads the runtime, and `session_peek` works.
Other machines and other harnesses need the full Scout tools
(`scout mcp install --host claude-code`).
