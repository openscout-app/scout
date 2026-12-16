# scout dev

The agent development loop in a workspace, as a Scout CLI extension:
`scout dev worktree`, `scout dev winddown` and `scout dev workspace`. Scout core
has no `worktree` verb; `scout dev worktree` replaces it with the same flags and
output for `list`, `gc`, `status` and `retire`.

It covers two kinds of worktree:

- **Agent worktrees**: the folders under `<project>/.scout-worktrees/` that
  Scout makes for sessions asked to run in a new worktree. `list` and `gc`
  inspect and clean them with Git. `status` and `retire` read and run the
  Scout runtime's idle-retirement sweep.
- **Workspace worktrees**: branch worktrees for a workspace, a folder that
  holds one checkout of each repository. `new`, `ls`, `path` and `rm` manage
  them, `park` saves unfinished work, and `sweep` and `winddown` clear old
  ones. These compose existing Scout verbs: `scout radar` and `scout ask`.

## Install

From a Scout checkout (needs Bun, Git and bash):

```bash
bun run --cwd packages/dev-extension build
scout extensions install dev "$PWD/packages/dev-extension/dist/dev"   # use update for an existing install
```

## Agent worktrees

```bash
scout dev worktree list [--project <path>] [--base <ref>] [--json]
scout dev worktree gc [--project <path>] [--base <ref>] [--dry-run] [--json]
scout dev worktree status [--json]                 # also: scout dev worktree with no command
scout dev worktree retire [--dry-run] [--project <path>]... [--json]
```

`list` and `gc` default to the current folder and check against `origin/main`,
then `main`, then `HEAD`, unless you pass `--base`. They consider only Git
worktrees directly under `.scout-worktrees/`. `gc` keeps a worktree that is
locked, has tracked or untracked changes, has paths marked
`assume-unchanged` or `skip-worktree`, has commits not in the base, or holds a
live Scout session on this machine. It removes the rest with
`git worktree remove` and deletes merged `scout/*` branches with
`git branch -d`. It never forces either. If the runtime cannot be reached,
it warns, and only the current folder counts as in use.

`status` and `retire` call the runtime's `/v1/worktrees/retirement` API at
`OPENSCOUT_BROKER_URL`. The runtime runs the sweep every hour on its own;
turn it off with `scout config set worktree-retire off`.

## Workspace settings

`scout dev` reads `scout-dev.conf` at the workspace root. It looks in the
current folder and its parents, then in the main checkout of the repository
you are in and its parents. Every line is `key = value`. Lines that start
with `#` are comments.

```ini
worktrees = ~/dev/my-workspace-worktrees   # default: <root>-worktrees
repo = core git@github.com:example/core.git   # one line per repository; used by `workspace`
sibling = native-lib ~/dev/native-lib      # a link in the root to a checkout kept elsewhere
links = core shared-lib                    # linked into <worktrees>/<repo>/; branches with these names are refused
reserved = core shared-lib                 # default: the links
private-names = my-private-repo            # the push guard refuses these words
notes = notes/parked.md                    # winddown --apply appends here
deny = internal\.example\.com              # an extra guard pattern; repeat the line for more
```

The repositories are the folders inside the root that hold a `.git`. Links are
skipped.

## Workspace worktrees

```bash
scout dev worktree new <repo> <branch> [<base>]   # prints the path
scout dev worktree ls [<repo>]                    # repo, branch, clean/dirty and idle days, path
scout dev worktree path <repo> <branch>
scout dev worktree rm <repo> <branch>             # refuses a dirty or in-use worktree
```

`new` fetches, then works like this:

- It reuses a local branch that has the name.
- Otherwise, it resumes a pushed branch from `origin/<branch>`.
- Otherwise, it starts a new branch from `<base>` (default:
  `origin/<default branch>`).

A `/` in a branch name becomes `-` in the folder name. `rm` deletes the branch
only when the branch is merged.

## park

```bash
scout dev worktree park [<worktree>] [--message <subject>] [--no-push]
```

Commits everything as one commit (default subject
`Park unfinished work on <branch>`, with no trailers and no hooks), pushes, and
prints the resume line (`scout dev worktree new <repo> <branch>`). It refuses a
detached HEAD and the default branch.

## sweep

```bash
scout dev worktree sweep [--older-than <days>] [--repo <checkout>]... [--apply]
                  [--no-fetch] [--offline] [--json]
```

This is a dry run unless you pass `--apply`. The sweep covers every repository
in the workspace, or the repositories that you name with `--repo`. It finds
worktrees with `git worktree list`, so it sees them wherever they are.

| State | Action |
| --- | --- |
| locked, or a running process has its cwd inside it (`lsof -d cwd`) | skip |
| active within `--older-than` days (default 7; reflog, HEAD commit, changed files) | skip |
| merged, with uncommitted edits or later commits | commit to `leftover/<branch>`, push, remove |
| not merged, with uncommitted edits | park, push, remove |
| not merged, with unpushed commits | push, remove |
| clean, with every commit on origin | remove |
| detached HEAD holding work | commit to `saved/<repo>-<folder>`, push, remove |

"Merged" means that the branch's PR merged (checked with `gh`, so squash merges
count) or that the branch is an ancestor of `origin/<default>` and carried
work. A local branch is deleted only when its tip is in the base or is exactly
what origin holds. Remote branches that are merged and idle are listed with
their delete commands. The sweep never deletes them.

**Push guard.** Before a push to a repository that is not provably private
(`gh repo view`; an unknown repository counts as public), `park` and `sweep`
scan the outgoing messages, the outgoing diffs and the uncommitted changes.
The scan looks for local paths (`/Users/…`, `/home/…`), this host's names and
the mesh's host names (`scout hosts`), the `private-names`, and the `deny`
patterns. A match refuses the push: nothing is committed or pushed, and the
worktree stays.

## winddown

```bash
scout dev winddown [--older-than <days>] [--ask] [--apply] [--no-fetch] [--offline]
```

1. Lists the active sessions (`scout radar --active`) whose folder is a workspace
   worktree.
2. Prints a `scout ask` to each owner to park. The asks are sent only with
   `--ask`.
3. Runs the sweep. While an owner's session is still running in its
   worktree, the sweep skips that worktree. Then it runs `gc` for
   repositories that have agent worktrees (`.scout-worktrees/`).
4. With `--apply`, appends a dated table of everything parked, pushed, saved,
   refused or held to the `notes` file.

A typical run is `winddown --ask` first, then, after the owners answer,
`winddown --apply`.

## workspace

```bash
scout dev workspace [--apply]
```

Sets up a workspace, or rolls an existing one over, from `scout-dev.conf`. It is
a dry run unless you pass `--apply`, and it never replaces or deletes anything:

- clones each `repo` that is missing;
- links each `sibling` into the root, if its folder exists on this machine;
- creates the worktree root;
- writes a starting `AGENTS.md` with the repository table, only if there is
  none. Edit it by hand after that.

## Development

```bash
bun run --cwd packages/dev-extension check   # TypeScript and bash syntax
bun run --cwd packages/dev-extension test    # end-to-end on throwaway repositories; no network or runtime
bun run --cwd packages/dev-extension build   # writes dist/dev (manifest, bin/scout-dev, README.md)
```
