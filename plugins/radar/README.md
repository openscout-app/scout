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
bun scripts/build-radar-plugin.ts --dry-run /path/to/new/folder
bun scripts/build-radar-plugin.ts /path/to/new/folder
claude plugin install /path/to/new/folder
```

The dry run validates the version and Radar card digest and lists the seven
files without creating a folder. The build copies the existing CLI card; it
does not regenerate it. Use the built folder, not the source directory.
The server needs Node.js 18 or newer and has no dependencies.

## Privacy

Without a selected socket, set `SCOUT_RADAR_OFFLINE=1` to skip the runtime probe entirely. Radar then
uses local files and Peek is unavailable.

The server reads files on this machine and writes nothing. It keeps nothing
between calls, starts no process, and connects to nothing but the Scout
runtime over a local Unix socket or loopback HTTP.

Without the Scout runtime it reads only these paths. `~/.claude` is
`CLAUDE_CONFIG_DIR` when set, and `~/.codex` is `CODEX_HOME` when set.

| Path | What it reads |
| --- | --- |
| `~/.claude/sessions/<pid>.json` | Each Claude Code process's status file: session id, status, folder, name and update time. It never opens the `.key` files in that folder. |
| `<session folder>/.git/HEAD` | The branch of each live Claude Code session. For a worktree, the `HEAD` file its `.git` file points to. |
| `~/.claude/projects/*/` | File names and modification times, to count recent sessions and find a live session's subagents. It opens no file there. |
| `~/.codex/session_index.jsonl` | Codex thread ids, names and update times. It reads at most the last 4 MiB. |
| `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | Up to 64 KiB from the start of each rollout today and yesterday. Only the first record is parsed, and only a `session_meta` record supplies the id, folder, git branch and parent thread. It excludes known Guardian reviews. |

Codex rollout files are transcripts. The prefix can include instructions
and message bytes. Radar does not return these or parse subsequent records.
An incomplete header is skipped. `activeOnly: true` skips Codex files entirely.

It checks whether each Claude Code process is still running with a signal-0
check, which does not affect the process.

`OPENSCOUT_BROKER_SOCKET_PATH` selects an absolute Unix socket instead of
the HTTP address below. `OPENSCOUT_BROKER_SOCKET_ONLY=1` requires that path.
In either case Radar uses only that socket for both requests, rejects offline
mode and never falls back to TCP or files. Socket responses are limited to
4 MiB each.

By default Radar calls `http://127.0.0.1:43110/health` (300 ms
timeout) and then `/v1/observed-sessions/radar` or
`/v1/observed-sessions/brief` (3 s timeout). `OPENSCOUT_BROKER_URL` changes
the address. Only HTTP on `127.0.0.1`, `localhost` or `[::1]` is accepted.
An invalid setting, a redirect, or a runtime refusal is an error, not a
reason to query a different instance or fall back to a file sweep. The
runtime can read transcripts to produce redacted briefs and session summaries.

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
