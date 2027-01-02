# User Configuration

Use `scout settings list` to find setting IDs, then `scout settings get <id>`,
`scout settings set <id> <value>` or `scout settings unset <id>`. This is the
primary interface. The older `scout config` examples below still work for
profile settings. The default settings file is `~/.openscout/state/settings.json`.

Scout stores per-user configuration in `~/.openscout/user.json`. The CLI and any separate Scout app read this file.

## Your Operator Name And Handle

Scout keeps a human/operator name and optional handle in
`~/.openscout/user.json`. The name is the fallback sender identity Scout uses
when it needs a person-level sender rather than a project- or agent-scoped
sender. The handle is the human-facing alias, without requiring the leading
`@` in config.

### Set via CLI

```bash
scout settings set name Alice
scout settings set handle alice
```

### Set in a Scout app

In a separate Scout app with a settings screen, open Settings → Identity, type your name, and save.

### View current config

```bash
scout settings get name
scout settings get handle
```

### Reset to default

```bash
scout settings unset name
```

## Tail Thinking Beats

Claude returns thinking blocks with an **empty** `thinking` field whenever the
caller leaves the API's `display` option at its default of `"omitted"` — which
every current model does. The block is real (it carries a signature, and the
tokens are billed), but there is no text in it, so the tail has a beat it can
name and nothing it can quote.

Some thinking blocks do carry words. From Claude Opus 5.5, Claude Sonnet 5.5 and
Claude Fable 5 on, the short notes a model writes between tool calls ("what I
found, what I do next") arrive as thinking blocks, and Claude Code asks for
their text. Scout shows those as ordinary messages, whatever this setting says.
If you turn on reasoning summaries, Claude marks nothing to tell the two apart,
so summaries from these models read as messages too.

`tail-thinking` decides what the tail does with those beats:

| Value | Behavior |
| --- | --- |
| `hide` (default) | Drop the beat. A row reading `[thinking]` with nothing behind it promises reasoning Scout cannot show. |
| `tag` | Keep a bare `[thinking]` marker, for operators who want to see that the agent stopped to think. |

```bash
scout settings set tail-thinking tag
scout settings get tail-thinking
scout settings unset tail-thinking        # back to the default
```

Resolution order: `~/.openscout/user.json` → `tailThinking`, then
`OPENSCOUT_TAIL_THINKING`, then `hide`. The value is re-read about once a
second during tail ingest, so a change takes effect without restarting the
broker.

**This setting is Claude-specific.** Runtimes that actually return thinking
text — Kimi, via `part.think` — always render it, whatever this is set to.
Setting it never hides reasoning Scout has; it only decides whether to mark
reasoning Scout does not have.

## Terminal Theme

`terminal-theme` picks the colors the Scout apps draw terminals with. Hudson
defines the themes; this setting stores which one to use.

| Value | Colors |
| --- | --- |
| `auto` (default) | Follows light or dark mode with each app's own colors. On iOS that is Hudson Graphite and Hudson Paper. |
| `hudson-graphite`, `midnight-bloom`, `ember-glow`, `jade-night` | Dark themes, used in either mode. |
| `hudson-paper`, `paper-lantern`, `blueprint` | Light themes, used in either mode. |

```bash
scout settings set terminal-theme jade-night
scout settings get terminal-theme
scout settings unset terminal-theme   # back to auto
```

Agents can change it without approval. The value is stored in
`~/.openscout/user.json` as `terminalTheme`. The paired phone receives it each
time it opens a terminal. An unknown stored value reads as `auto`.

## Rex Handoff

`rex-handoff` decides whether paired phones and iPads offer Open in Rex for
this host. [Rex](https://www.superlogical.com/rex/) is a terminal with its own
server and sessions. Scout's own terminal (SSH and tmux) stays the default
either way.

| Value | Paired devices |
| --- | --- |
| `off` (default) | Hear nothing about Rex. The runtime does not read Rex. |
| `on` | See Open in Rex while a Rex server runs on this host. |

```bash
scout settings set rex-handoff on
scout settings get rex-handoff
```

Scout only reads Rex, through `rex server status` and `rex client ls` with
`--autostart=false`. It never starts a Rex server or changes Rex's settings.
Rex decides who can attach. With Rex's built-in Tailscale on, any device
signed in to the tailnet as the Rex owner can attach and act as that user.
Rex admits those devices by Tailscale user, so it has no per-device revoke for
them, and unpairing a device from Scout does not remove it from Rex. To stop
that, turn off Serve over Tailscale in Rex's settings. `rex server tailscale
off` does the same until the Rex server restarts.

An agent's change to this setting waits for the operator's approval. The
paired device asks with `mobile/terminal/handoffs` (tRPC
`mobile.terminalHandoffs`), which answers only a trusted paired device over
the encrypted bridge. The answer has Rex's version, session count, how a device
reaches it, and its tailnet address. It has no logins or device names.

`OPENSCOUT_REX_BIN` picks the `rex` executable. Otherwise the runtime tries
`rex` on `PATH`, then the CLI that Rex.app installs.

## Agent worktree base

A session asked to run in a new worktree gets a git worktree at
`<project>/.scout-worktrees/<agent>` on branch `scout/<agent>`. To set its
starting ref, run this command in the project repository:

```bash
git config --local scout.worktreeBase origin/main
```

The runtime uses that ref if it resolves to a commit. Otherwise, it checks the
current branch's remote-tracking upstream, then `origin/main` or `origin/HEAD`
if the branch has no remote upstream. It uses that remote ref only when it can
refresh the ref and it is strictly ahead of local `HEAD`. If the fetch fails,
or local `HEAD` is ahead of or has diverged from the remote, the runtime uses
local `HEAD`. The fetch has a short timeout and does not move local branches.

## Agent Worktree Retirement

The runtime retires a Scout worktree when all of these hold:

| Check | Meaning |
| --- | --- |
| Scout made it | A registered worktree directly under `.scout-worktrees/`, with `scout/<folder name>` checked out. The sweep never touches any other worktree or branch. |
| Idle | No endpoint whose working directory is the worktree is alive, owes a flight or an open work item, or belongs to a registered agent that can be woken there. Nothing happened there (session records, commits, reflog, index) for the idle threshold. |
| Clean | `git status --porcelain --untracked-files=all` is empty. Ignored files such as `node_modules` do not count and are removed with the worktree. |
| Merged | The branch tip is part of `main` (or `master`), local or on `origin`. A squash merge is not detected, so that worktree is kept. |

Retiring stops the dead cardless session endpoints that ran there, then runs
`git worktree remove` (never `--force`) and `git branch -d` (never `-D`). It
runs `git worktree prune` only when that would prune nothing else.

| Setting | Default | Values |
| --- | --- | --- |
| `worktree-retire` | `on` | `on` runs the sweep every hour; `off` stops it. A sweep run by hand still works. |
| `worktree-retire-idle-hours` | `24` | Hours of idleness before a worktree may go. The minimum is 1. |

```bash
scout worktrees                          # the setting and the last sweep
scout worktrees retire --dry-run         # what a sweep would retire, and why the rest stay
scout worktrees retire --project ../sample-app
scout settings set worktree-retire off
```

The reclaimed size is `du -sk` before removal, so it is approximate: APFS
clones and shared blocks make `du` read high.

### See and remove any linked worktree

`scout worktree list --all` asks the runtime for every linked worktree of every
repository it knows, wherever the folder is and whoever made it. Add a
repository it does not know with `--project`.

```bash
scout worktree list --all                       # who uses each one, its Git state, its size, and whether it can go
scout worktree retire ../app-topic --dry-run    # what removal would do, and the ignored files it would delete
scout worktree retire ../app-topic
```

The list returns at once. Git state and sizes come from background scans, so
run the command again to see the rest. On macOS, "frees at least" counts only
the bytes that no other file shares. `du` reads much higher for APFS clones.
Where the private size is not available, Scout shows the `du` size instead.

A worktree is reclaimable when all of these hold:

- No live agent session, terminal or other process has its working directory
  there, and no flight, open work item or registered agent needs it.
- Git status is clean, and no path is marked `assume-unchanged` or
  `skip-worktree`.
- Its commits reached the default branch, local or on `origin`: as they are, or
  through a squash or rebase merge. A branch with no commits of its own does
  not count as merged.
- It is not locked, does not have the default branch checked out, and has no
  other checkout inside it.

`scout worktree retire <worktree>...` removes only the folders you name. It
does not apply the idle threshold. It checks all of the above again right before
each removal, and it never forces one. Ignored files are deleted with the
worktree, so preview first if it can hold an `.env` file. The branch of a linked
worktree stays. A `scout/` branch goes when Git agrees that it is merged.

### Inspect or clean up one project

Use `scout worktree list` and `scout worktree gc` for a local Git inspection or
immediate cleanup. It does not use the runtime's idle threshold.

```bash
scout worktree list --project ./app
scout worktree gc --project ./app --dry-run
scout worktree gc --project ./app
```

The project defaults to the current directory. Both commands accept `--json`
and `--base <ref>`. Without `--base`, Scout checks against `origin/main`,
then `main`, then `HEAD`. GC only considers Git worktrees directly under the
project's `.scout-worktrees/` directory. It keeps worktrees with a lock,
tracked changes, untracked files, or commits not in the base. It also keeps
worktrees with paths marked `assume-unchanged` or `skip-worktree` because
those flags can hide edits from Git status. Ignored files do not count as
changes and can be deleted with a worktree.

Scout uses the local runtime's endpoint inventory to keep worktrees in use.
If the runtime is unavailable, confirm that no sessions are using the worktrees
before you run GC. Git can refuse a removal or branch deletion, and Scout never
forces either. GC only deletes branches under `scout/` and keeps the base branch.

## Operator Name Resolution Order

Scout resolves your operator name in this order:

1. `~/.openscout/user.json` → `name` field
2. `OPENSCOUT_OPERATOR_NAME` environment variable
3. `~/.openscout/state/settings.json` → `profile.operatorName`
4. `$USER` environment variable
5. `"operator"` (hardcoded fallback)

The first non-empty value wins.

## Operator Handle Resolution Order

Scout resolves your operator handle in this order:

1. `~/.openscout/user.json` → `handle` field, with leading `@` removed
2. `OPENSCOUT_OPERATOR_HANDLE` environment variable
3. `~/.openscout/user.json` → `name` field
4. `OPENSCOUT_OPERATOR_NAME` environment variable
5. `$USER` environment variable
6. `"operator"` (hardcoded fallback)

The handle is used for human-facing aliases and compatibility with direct DM
ids during the structural conversation-id transition.

## Operator Augment Agent

Scout can create a long-lived AI counterpart for the human operator. Start an
agent named after your operator handle plus `-ai`:

```bash
scout up "$HOME" --name "$(scout config get handle)-ai" --harness codex --model gpt-5.5
```

For a handle of `@alice`, this creates `@alice-ai`. The generated system prompt
keeps the stock Scout routing contract and adds the human-in-the-loop rules:
the augment keeps longer-running conversations in the same venue, maintains
continuity, and invokes the human operator only for concrete decisions,
approvals, or unblock questions.
Use a project root instead of `$HOME` when the augment should be scoped to one
codebase.

## Default Collaboration Sender

Scout collaboration commands share one default sender model:

```bash
scout whoami
```

By default, `scout ask`, `scout reply`, and `scout ask --channel shared --fyi`
resolve the sender in this order:

1. `--as <agent>` for that command
2. `OPENSCOUT_AGENT` when the current session is already bound to an agent
3. the current project-scoped sender inferred from the working directory
4. your operator name from the resolution order above

That means your operator name is still important, but it is not always the
sender Scout uses inside a project. If you are unsure, check `scout whoami`
first.

`scout watch` is different: it watches a conversation or channel and does not
resolve a sender identity.

## CLI `--as` Flag

The `--as` flag on `scout ask`, `scout reply`, and `scout ask --channel shared --fyi` overrides
the sender identity for that command only. It does not
change your stored config.

```bash
# Send as the default sender for this directory/context
scout ask --to arc "hello"

# Send as a specific agent identity
scout ask --fyi --as reviewer --to arc "deploy complete"
```

## Config File Format

```json
{
  "name": "Alice",
  "handle": "@alice"
}
```

Located at `~/.openscout/user.json`. Created automatically on first `scout config set`.
