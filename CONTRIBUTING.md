# Contributing to Scout

Scout is a local-first control plane with a deliberately small coordination
model. Contributions are welcome when they preserve that model and arrive with
evidence proportionate to their risk.

## Before you start

- Search existing issues and pull requests before opening a new lane.
- Explain substantial behavior or protocol changes in the pull request before
  implementation expands. Agents must not create or comment on public issues
  unless the operator explicitly asks. Use the private feedback channel for
  Scout feedback when authorized, and report internal failures in the handoff.
- Do not file security vulnerabilities publicly; follow [SECURITY.md](./SECURITY.md).
- Keep private Scout product code, assets, credentials, and internal release
  material out of this public repository.

## Repository routing

Use the public Scout checkout for public CLI, TUI, protocol, pairing, harness,
and runtime work. Outside contributors push a topic branch to their fork and
open its pull request against `openscout-app/scout`. Maintainer work follows
[branches](#branches). Keep private Scout product work in its
private repository. See [the source boundary](./docs/public-source-boundary.md)
for ownership details; inspect mixed changes before copying them across repos.

Before editing, committing, or pushing, verify `pwd`,
`git rev-parse --show-toplevel`, and `git remote -v`. A chat title or sidebar
project placement does not prove the shell's working directory. Set the command
working directory explicitly when the recorded chat directory is stale.

## Branches

`openscout-app/scout:main` is the only integration and release base.
Maintainers work directly in this repository: topic branches, drafts, review
rounds and fix-ups all live here. There is no maintainer fork and no promotion
step.

| Ref | Purpose |
| --- | --- |
| `origin/main` | Release base, where every pull request merges |
| `origin/<topic>` | One topic branch for each pull request |

Here `origin` is `openscout-app/scout`. Configure a checkout once, after
verifying its remotes:

```bash
git config --local branch.main.remote origin
git config --local branch.main.merge refs/heads/main
git config --local push.default simple
git config --local pull.ff only
```

### Work on a topic branch

1. Start each task in its own worktree from `main`, so the main checkout can
   keep running the developer's suite:

   ```bash
   git fetch origin main
   git worktree add -b fix/short-description ../scout-short-description origin/main
   ```

   Use `fix/<description>`, `feat/<description>`, `docs/<description>`, or
   another descriptive name. Existing `develop`, `core-split`, or historical
   branches are not integration or release bases.
2. Push the topic branch and open its pull request against `main`. Keep it a
   draft until it is ready for review:

   ```bash
   gh pr create --repo openscout-app/scout --base main
   ```

3. If `main` advances, merge it into the topic branch and repeat the affected
   checks on the new head. Keep published history intact unless its owner
   authorizes a rewrite.
4. Merge when local checks pass on the exact head and a review clears it.

Update local `main` with `git merge --ff-only origin/main` when that checkout
is on `main` and clean. If it contains work, preserve that work and coordinate
with its owner before updating it. Retire a topic branch and its worktree only
after its merge and ownership are confirmed.

Release tags name reviewed commits on `openscout-app/scout:main`. A source
merge, a local build, an installation, and a publication are separate delivery
states. Record each state explicitly. Run proportional local checks; hosted CI
and publication require explicit maintainer authorization.

## Set up the repository

```bash
git clone https://github.com/openscout-app/scout.git
cd scout
bun install
```

Useful verification commands:

```bash
bun run sync-exec:fence
bun run --cwd packages/protocol check
bun run --cwd packages/runtime check
bun run --cwd packages/pairing check
bun run --cwd packages/cli check
```

Run the narrowest relevant tests while iterating. Before handing off a change,
run `bun run check` and `bun run test:changed`. Before merge, run the full
`bun run test:unit` once per pull request on the exact head. Repeat that merge
gate if the head changes. Hosted CI requires explicit authorization.

### Typecheck without a CPU spike

Each package's `check` runs `scripts/typecheck.mjs`: TypeScript 7's native
compiler on one thread, with a build info cache in `node_modules/.cache`. On
macOS it also runs at utility priority. One check runs at a time for each user,
in its own queue. Use the `check` script instead of calling `tsc` directly.
TypeScript 5 stays for package builds and for scripts that use the compiler API.

These packages also typecheck tests through `tsconfig.test.json`:
`agent-sessions`, `client`, `mesh-extension`, `protocol` and `session-trace`.

### Keep entry points small

`bun run check:entry-graphs` counts the source files that each guarded entry
loads: `@openscout/protocol`, `@openscout/client` and the runtime facades. Type
imports do not count. If a budget fails, use `import type` or import a narrower
module. Raise the budget in `scripts/check-entry-graphs.mjs` only when the entry
is meant to load more. Add `--list` to print every count.

`bun run check:harness-fence` holds the number of harness and model names
written in core files. New ones belong in a harness adapter.

### Share a local build slot across worktrees

On macOS and Linux, wrap heavy foreground builds in the same per-user queue.
Use `--land` for a final local gate. It takes the next free slot ahead of ordinary
builds. After ten minutes ordinary waiters get the same priority, oldest first.
On macOS the next job also waits, for up to ten minutes, while the kernel reports
low memory. A heavy job started then stalls the Scout runtime and everything else.

```bash
python3 scripts/build-queue.py -- bun run check
python3 scripts/build-queue.py --land --timeout 1800 -- bun run test:unit
```

Add `--dry-run` before `--` to preview without enqueuing. Wait time is separate
from command time. A queue timeout exits 124. Commands run directly and keep
their exit status. Only participating builds share the slot. Keep the command
in the foreground and preserve inherited file descriptors. A program that closes
them or detaches can release the slot early. Use a private local directory for
`SCOUT_BUILD_QUEUE_DIR` to isolate a different resource.

### Repeat the pairing races

Routine checks exercise all six two-process scenarios at 100 rounds each.
Run `bun run test:pairing:stress` to repeat the five longer scenarios at
2,000 rounds each while keeping the simultaneous delivery check at 100.
The full `bun run test:unit` gate uses that same stress profile. To use it
with a focused pairing command, set `OPENSCOUT_PAIRING_STRESS=1`.

### Run test groups by name

```bash
bun run test:groups
bun run test:group protocol release-scripts
bun run test:group protocol --with-dependents --plan
bun run test:changed --base origin/main --plan
```

`test:groups` lists the registry. `test:group` runs named groups once, in suite
order. `all` runs every unit group at routine pairing depth. `--with-dependents` adds tests for
packages that depend on the named packages.

`test:changed` uses the merge base of `origin/main` (or `--base <ref>`) and
`HEAD`. It includes branch, staged, unstaged, deleted and untracked changes.
It adds each changed package and its transitive dependents. The always set is
CLI launcher tests, the remote target registry check, runner tests, protocol
tests, release-script tests, and the two repository-wide pairing checks.
Docs-only changes run just this set.

The capsule runs when its import closure or explicit build/process inputs
change. It includes both repository-wide pairing checks, so their separate
group is omitted. Root manifests, lockfiles, CI configuration, runner changes
and unknown inputs select the full suite. Rust changes print a note for the
matching Rust checks; the runner does not run them.

`--plan` prints without running tests. `--bail` stops after the first failing
group; the default runs all selected groups and reports failures. Put Node 24
on `PATH` for the capsule. Static imports do not cover every dynamic file read;
the full unit suite remains the merge gate. Keep `test:unit` and
`test:unit:source` as explicit `&&` chains for CI and runtime opt-in checks.

## Architecture guardrails

- The runtime is the canonical writer for Scout-owned records.
- Harness transcripts are observed source material, not canonical Scout
  messages.
- One target is a DM; group coordination requires an explicit channel;
  broadcast is opt-in.
- Use `ask --fyi` for tells and updates. Use `ask` for work that requires a reply,
  investigation, judgment, or ownership.
- Mesh means reachability and coordination, not exactly-once delivery, global
  consensus, or transcript replication.
- Do not claim enterprise, compliance, or hardened multi-tenant readiness.

## Code and commits

- Prefer TypeScript for new JavaScript-side logic and Bun for tooling.
- Add or update focused tests for behavior changes.
- Run `bun run sync-exec:fence` for any new or changed process execution.
- Write the commit subject as a plain sentence, for example `Fix session
  route resolution` or `Clarify broker ownership`.
- Do not add AI-generated attribution or co-author footers.

## Pull requests

A good pull request explains:

1. the user-visible or system outcome;
2. why the change belongs in the public Scout core;
3. the relevant architecture boundary;
4. exact verification commands and results;
5. limitations, migration notes, or follow-up work.

Keep generated files, caches, local state, private product material, and
unrelated workspace changes out of the patch.
