# Skill coordination across machines and teams

Status: proposed (extends [`docs/specs/skills.md`](./skills.md)).

## Summary

A startup or engineering team often keeps its real workflows private: deploy
procedures, incident playbooks, release checks, review rubrics, and internal
tool integrations. The team does not publish these skills to public registries.
Team members work across personal laptops, shared build or GPU machines, and
mixed coding harnesses (Claude Code, Codex, Cursor, Antigravity, OpenCode).

This specification defines how Scout coordinates skills across a user's own
machines and across trusted teammates without requiring a public skill registry:

1. **Standard format:** Every skill remains a portable `agentskills.io` folder
   with a `SKILL.md` file.
2. **Direct delivery:** Skills move over private Git repositories, local paths,
   or direct peer-to-peer Scout mesh transfers. Public registries such as
   `skills.sh` (`npx skills`) remain optional discovery channels for Scout's
   own public skills, never a runtime dependency.
3. **Prompt and guardrail:** A skill pairs Markdown instructions with optional
   deterministic checks that Scout verifies before routing or execution.
4. **Four coordination verbs:** `show` (fleet visibility), `share` and `pull`
   (direct handoff across machines and teammates), `sync` (private Git and peer
   reconciliation), and `commit` (graduating a skill into a repository).

## Existing foundation (verified current behavior)

The following behavior exists today in `packages/runtime/src/skills.ts`,
`packages/runtime/src/broker-skills.ts`, and
`packages/cli/src/cli/commands/skills.ts` and must remain intact:

- Registered skills live in `~/.openscout/skills/<name>/` (with legacy
  `~/.scout/skills/<name>/` read as fallback).
- `scout skills` calls `GET /v1/skills` and returns registered skills (`personal`
  or `linked`). `scout skills --all` also returns read-only `unregistered`
  entries found in `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`,
  and `~/.cursor/skills`.
- `scout skills --on <host>` forwards `GET /v1/mesh/skills` to a trusted mesh
  peer. Only catalog metadata crosses the broker connection.
- `scout skills new|edit|path|fork|add` manages local registrations. `add`
  links a local folder or clones a single-skill HTTPS/SSH Git repository with
  `core.hooksPath=/dev/null` and `--no-recurse-submodules`.
- `scout run <name> "brief"` and `scout ask --skill <name>` pass `task.skill`
  and resolve that registered skill on the target host. Missing registration on
  a remote host returns `404 skill_not_found`.
- `scout setup` installs the bundled `scout` skill directly into supported
  harnesses (Claude, Codex via `~/.agents/skills`, Cursor, Grok, Pi, OpenCode)
  without contacting npm or any public registry.

## Core model

### Observed inventory vs. claimed catalog

Scout separates what it observes on a machine from what it synchronizes across
machines:

- **Observed inventory (read-only):** All skills in `~/.openscout/skills/`,
  harness directories (`~/.agents`, `~/.claude`, `~/.codex`, `~/.cursor`), and
  active project `.agents/skills/` folders. Scout inspects this full inventory
  for fleet visibility, usage reporting, and conflict detection. Scout must not
  write into or delete from harness directories during skill sync.
- **Claimed catalog (`~/.openscout/skills/<name>/`):** Skills the operator
  explicitly registers, pulls, or forks. Only claimed skills participate in
  mesh sync, peer pull, and `scout run`.

This boundary prevents machine-to-machine sync from copying speculative
third-party packs or repository-local contributor scripts onto every host.

### Provenance sidecar

To keep `SKILL.md` portable and clean, Scout must store sync metadata outside
`SKILL.md` in an untracked broker ledger under
`~/.openscout/state/skills-provenance.json` keyed by registered skill name:

```json
{
  "name": "deploy-staging",
  "digest": "sha256:...",
  "origin": {
    "kind": "mesh-peer",
    "host": "archie",
    "actor": "maya",
    "remoteName": "deploy-staging"
  },
  "pulledAt": "2026-12-03T16:40:00Z",
  "baseDigest": "sha256:..."
}
```

Valid `origin.kind` values are `personal`, `local-link`, `git`, and
`mesh-peer`. Storing `baseDigest` lets Scout distinguish an unmodified pull
from a locally edited skill before any sync update.

### Content digest

Each skill folder produces a deterministic `sha256` content digest computed
over sorted relative file paths (excluding `.git`, `.DS_Store`, and symlink
targets outside the skill folder) and file bytes. Two hosts with the same
digest hold byte-identical skills.

### Prompt and guardrail contract

A skill folder holds two complementary parts:

1. **Prompt (`SKILL.md`):** Portable `agentskills.io` frontmatter (`name`,
   `description`, optional `compatibility` and `metadata`) and Markdown steps.
2. **Guardrail (optional `guardrail.json` or frontmatter `guardrail` block):**
   Deterministic preconditions that Scout evaluates without calling a model.

Example `guardrail.json` inside a skill folder:

```json
{
  "version": 1,
  "requires": {
    "os": ["darwin"],
    "bins": ["bun", "asc"],
    "secrets": ["APP_STORE_CONNECT_KEY"],
    "repo": "scout-platform",
    "cleanWorktree": false
  },
  "conflicts": ["openscout-relay"],
  "preflight": "scripts/check.sh"
}
```

Guardrail rules:

- `requires.os`, `requires.bins`, `requires.repo`, and `requires.cleanWorktree`
  must be evaluated directly by the local broker without running untrusted
  shell code.
- `requires.secrets` names credential keys only. Scout verifies key presence
  using the configured local secret check (for example `secret get KEY >/dev/null`
  or presence of an env var) and must never read, log, or transmit secret
  values.
- `preflight` is an optional relative script path inside the skill folder.
  Scout must not execute `preflight` automatically during passive listing
  (`show` or `GET /v1/skills`). Scout runs `preflight` only on explicit
  `scout skills check <name>` or when the operator runs the skill locally.
- Every guardrail evaluation returns one status: `ready`, `missing_prereq`
  (with exact missing items), `unsupported_os`, or `conflict`.

## Coordination workflows

### 1. Show: fleet visibility across machines and harnesses

`scout skills show` (CLI) and `GET /v1/skills/fleet` (HTTP) aggregate local
observations with `GET /v1/mesh/skills` responses from reachable trusted peers.

Each skill row reports:

- `name` and `description`;
- presence per host (`host`, `source`, `digest`, `guardrailStatus`);
- `drift`: `true` when two or more hosts hold different digests for the same
  claimed skill name;
- `conflicts`: harness collisions or declared `conflicts` matches on any host;
- `usage60d`: optional local invocation count and `lastUsedAt` derived from
  Scout's existing local session index (never exported unless the operator
  queries that host directly).

Partial host failure must not fail the entire view. Unreachable peers appear
with `status: "unreachable"` and the existing peers still render.

In Desk and Show surfaces, the fleet matrix renders machines by skill with
one-click filters for `drifted`, `conflicts`, `missing prereq`, and `cold`.

### 2. Share and pull: teammate-to-teammate and machine-to-machine handoff

#### Sharing a skill with a teammate

A teammate who builds a useful skill sends an explicit offer through Scout
instead of pasting files into chat:

```bash
scout skills share deploy-staging --to @maya --note "Handles our new staging DB check."
```

Behavior:

- Scout computes the local skill's `digest`, file list, total byte size, and
  guardrail summary.
- Scout delivers a normal Scout message (or FYI) to `@maya` carrying a typed
  `skillOffer` attachment: `{ name, description, digest, sourceHost, files, sizeBytes, guardrail, note }`.
- Sharing never installs files on the recipient's machine.
- The recipient inspects the offer (`scout skills inspect <name> --from <host>`)
  and accepts it explicitly with `scout skills pull`.

#### Pulling a skill from a peer

```bash
scout skills pull deploy-staging --from archie
scout skills pull deploy-staging --from archie --as staging-deploy
```

Behavior:

1. The local broker calls `GET /v1/mesh/skills/bundle?name=<name>` on the
   trusted peer over the authenticated mesh connection.
2. The remote broker verifies that `<name>` is a registered skill (never an
   unregistered harness folder unless the remote host explicitly enables
   harness export), enforces bundle limits, and returns a deterministic tar or
   JSON file manifest with `digest`.
3. The local broker verifies the received `digest`, rejects absolute paths,
   `..` escapes, external symlinks, `.git` directories, and bundles exceeding
   the size cap (default 5 MiB, 200 files).
4. If `~/.openscout/skills/<dest>` already exists:
   - If the local skill is unmodified from its recorded `baseDigest` and the
     user passed `--update`, Scout atomically replaces it.
   - If the local skill has local edits or a different origin, Scout refuses
     and preserves the local copy unless the user passes `--as <new-name>` or
     `--force`.
5. Scout writes the folder atomically using the same staged rename contract as
   `addSkill`, records provenance in `skills-provenance.json`, and evaluates
   declarative guardrails (`requires.*`) immediately.
6. Scout prints the installed path, verified `digest`, and guardrail readiness
   (for example: `installed deploy-staging (sha256:9f2a...) · missing bin: asc`).

#### Running where the skill lives vs. carrying it

When an operator runs `scout run <name> "brief"` without `--on`:

1. If `<name>` is registered locally and passes declarative guardrails, Scout
   runs it locally as today.
2. If `<name>` is absent locally, or fails a host-bound guardrail (such as
   `requires.os: ["darwin"]` on a Linux host), Scout checks cached or live mesh
   catalogs for trusted peers where `<name>` is registered and `ready`.
3. Scout does not silently redirect execution to another machine. Instead, it
   reports the ready peers and the exact command to run there (for example:
   `deploy-ios requires darwin. Ready on studio: scout run deploy-ios "brief" --on studio --project <path>`).

### 3. Sync: private Git collections and machine-to-machine reconciliation

#### Private Git repositories (multi-skill support)

Startups commonly keep one private repository (such as `acme/agent-skills`)
containing many internal skills under `skills/<name>/` or
`.agents/skills/<name>/`.

Extend `scout skills add <git-url>` to support:

- Multi-skill private repositories over SSH or HTTPS using the developer's
  existing Git credentials (never embedded tokens in URLs, always
  `core.hooksPath=/dev/null` and `--no-recurse-submodules`).
- `--skill <name>` (repeatable) or `--all` to select skills from a repository
  that has no root `SKILL.md`.
- `scout skills update [name]` to fast-forward Git-backed registrations and
  re-verify guardrails. Local edits fail fast with a conflict message instead
  of discarding work.

#### Peer-to-peer mesh sync

For an individual developer keeping two or more personal machines aligned
without pushing WIP skills to Git:

```bash
scout skills sync --from laptop            # dry-run diff by default
scout skills sync --from laptop --apply    # pull missing and cleanly fast-forward unmodified skills
```

Rules:

- `sync` defaults to dry-run and prints four buckets: `add` (on peer only),
  `update` (same origin, local unmodified, peer newer digest), `conflict`
  (both modified or different origins), and `local-only` (kept untouched).
- `sync --apply` applies `add` and clean `update` entries only. It never
  deletes `local-only` skills and never overwrites `conflict` entries.

### 4. Commit: graduating a skill into a repository

When a personal or mesh-shared skill proves useful to the whole team, the
operator graduates it into Git for normal pull-request review:

```bash
scout skills commit deploy-staging --to /path/to/repo
scout skills commit deploy-staging --to /path/to/repo --dir skills
```

Behavior:

1. Copies the skill folder into `<repo>/.agents/skills/<name>/` (or
   `<repo>/<dir>/<name>/` when `--dir` is given).
2. Excludes `.git`, OS metadata, and any machine-local provenance files.
3. Runs a leak check before writing: warns or blocks if files contain absolute
   user home paths (`/Users/...`, `/home/...`) or obvious secret patterns
   (tokens, private keys).
4. Does not run `git commit` or `git push` automatically; leaves a clean
   working-tree diff for the operator to review and commit.

### 5. Catalog hygiene guardrail (`scout skills doctor`)

`scout skills doctor` (and a section inside `scout doctor`) runs read-only
checks across `~/.openscout/skills/` and all local harness directories:

- Broken symlinks or empty directories lacking `SKILL.md`.
- Identical duplicated directories across `~/.agents/skills/` and harness roots
  that should be symlinks.
- Superseded or conflicting skills (for example legacy `openscout-relay`
  present in `~/.codex/skills/` alongside current `scout`).
- Digest skew between the `scout` skill bundled with the running CLI and each
  installed harness copy.
- Skills with `0` observed invocations in the last 60 days from local session
  search (informational only; never auto-deleted).

`scout skills doctor --fix` applies only safe mechanical repairs (removing
broken symlinks, refreshing the bundled `scout` skill copies). It must never
delete user-authored skills without explicit confirmation.

## HTTP, CLI, and MCP surfaces

| Job | HTTP | CLI | MCP |
| --- | --- | --- | --- |
| Local or peer list (existing) | `GET /v1/skills`, `GET /v1/mesh/skills` | `scout skills [--all] [--on <host>] [--json]` | `skills_list` |
| Fleet matrix & drift | `GET /v1/skills/fleet` | `scout skills show [--all] [--json]` | `skills_fleet` |
| Guardrail check | `POST /v1/skills/check` | `scout skills check [name] [--json]` | `skills_check` |
| Inspect remote skill | `GET /v1/mesh/skills/inspect?name=` | `scout skills inspect <name> --from <host>` | `skills_inspect` |
| Fetch bundle (peer-to-peer) | `GET /v1/mesh/skills/bundle?name=` | `scout skills pull <name> --from <host> [--as <n>]` | `skills_pull` |
| Offer to teammate | `POST /v1/skills/share` | `scout skills share <name> --to <target> [--note]` | `skills_share` |
| Peer sync | (client composes fleet + bundle) | `scout skills sync --from <host> [--apply]` | `skills_sync` |
| Private Git multi-skill add/update | (local CLI filesystem) | `scout skills add <git-url> [--skill <n>\|--all]`, `scout skills update [name]` | — |
| Graduate to repo | (local CLI filesystem) | `scout skills commit <name> --to <repo> [--dir <d>]` | — |
| Hygiene audit | `GET /v1/skills/doctor` | `scout skills doctor [--fix] [--json]` | — |

## Security and trust boundaries

1. **Trusted mesh only:** `GET /v1/mesh/skills/bundle` and `inspect` require
   the same enrolled mesh trust and control grant as existing `/v1/mesh/*`
   routes. Unenrolled hosts receive `403`.
2. **Consent before write or execution:** Receiving a `skillOffer` never writes
   files or runs scripts. `pull` writes files only on explicit user action, and
   never runs bundled scripts during installation.
3. **Strict archive validation:** Bundle extraction rejects absolute paths,
   path traversal (`..`), symlinks pointing outside the skill root, special
   files (FIFOs, sockets, devices), `.git` directories, and payloads over the
   file count or byte limit.
4. **No secret exfiltration:** Guardrails check secret key presence locally and
   never transmit secret values. `commit` and `share` scan for common secret
   patterns and absolute local home paths before exporting.
5. **No third-party registry dependency:** Every command in this specification
   must work in an offline or private-network environment with zero calls to
   public npm, GitHub, or `skills.sh`.

## Exclusions

The following are intentionally outside this specification:

- Building a hosted public Scout skill marketplace or registry.
- Silent auto-installation of skills pushed by teammates or remote agents.
- Mutating or deleting unregistered third-party skills in harness directories
  during `sync` or `pull`.
- Using an LLM to resolve merge conflicts between two edited skills.
- Automatic `git commit` or `git push` during `scout skills commit`.

## Rollout slices

1. **Slice 1 (Visibility and hygiene):** Content digests on `GET /v1/skills`
   and `GET /v1/mesh/skills`, `scout skills show` fleet matrix, and
   `scout skills doctor`.
2. **Slice 2 (Direct mesh mobility):** `GET /v1/mesh/skills/bundle`,
   `scout skills pull`, `scout skills share` offers, and provenance sidecar.
3. **Slice 3 (Guardrails and private Git):** Declarative `guardrail.json`
   evaluation, ready-peer hints on `scout run`, multi-skill private Git
   `add`/`update`, `scout skills sync`, and `scout skills commit`.

## Acceptance criteria

1. **Fleet drift visibility:** Given two enrolled mesh peers (`host-a` and
   `host-b`) that both register `deploy-staging` with different `SKILL.md`
   bytes, when the operator runs `scout skills show --json` on `host-a`, the
   output lists both hosts, includes distinct `sha256` digests, and sets
   `drift: true`.
2. **Partial peer outage:** Given `host-b` is offline and `host-c` is online,
   when the operator runs `scout skills show --json` on `host-a`, the command
   exits `0`, reports `host-b` as `unreachable`, and still returns skills from
   `host-a` and `host-c`.
3. **Teammate offer does not auto-install:** Given `host-a` runs
   `scout skills share deploy-staging --to @maya`, `@maya` receives a message
   with the `skillOffer` metadata and digest, and zero files are created under
   `@maya`'s `~/.openscout/skills/` until `@maya` runs `scout skills pull`.
4. **Safe peer pull and conflict protection:** Given `host-a` pulls
   `deploy-staging` from `host-b`, edits `SKILL.md` locally, and then runs
   `scout skills sync --from host-b --apply`, Scout reports `deploy-staging` as
   `conflict` and leaves the edited local file unchanged.
5. **Path traversal rejection:** Given a malformed peer bundle containing a
   symlink targeting `/etc/passwd` or a path `../escape`, when `host-a` runs
   `scout skills pull`, the pull fails with a validation error and leaves no
   files in `~/.openscout/skills/`.
6. **Guardrail routing hint:** Given `ios-release` declares
   `requires.os: ["darwin"]` and is registered on `studio` (macOS) but not on
   `linux-box`, when the operator runs `scout run ios-release "cut beta"` on
   `linux-box`, Scout exits nonzero, states the unmet OS requirement, and names
   `studio` as a ready peer without automatically dispatching the task.
7. **Private Git multi-skill add:** Given a local or private SSH Git repository
   containing `skills/alpha/SKILL.md` and `skills/beta/SKILL.md` (and no root
   `SKILL.md`), running `scout skills add <repo-url> --skill alpha` registers
   only `alpha` in `~/.openscout/skills/alpha/` without running repository Git
   hooks.
8. **Hygiene audit:** Given a broken symlink in `~/.claude/skills/old-skill`
   and a conflicting legacy `~/.codex/skills/openscout-relay`, running
   `scout skills doctor --json` reports both findings without modifying any
   files.
