---
title: Swarms
description: Coordinate multi-agent Scout Swarms, Scout Crew roles, and native Scout Boards through the Scout runtime
order: 3
---

# Scout Swarms

Scout coordinates multi-agent work across peer harnesses and trusted mesh hosts
through Scout Swarms, Scout Boards, Scout Crew, and the local Scout runtime.

Each layer has one clear job:

| Layer | What it owns | Primary surface |
| --- | --- | --- |
| **Scout Swarms** | Multi-agent execution plans: fanning out work, tracking child flights, and steering live runs | `scout work --swarm`, MCP `work_start`, `POST /v1/work/start` |
| **Scout Boards** | Dependency-gated task plans, readiness, ownership leases, checkpoints, and review queues | MCP `tasks` group (`board_plan`, `board_read`, `task_claim`, `task_checkpoint`, `task_renew`, `task_release`; `ui://scout/board.html`) |
| **Scout Crew** | Reusable specialist roles (`architect`, `lane`, `worker`, `systems`, `stylist`, `advisor`, or custom roles) bound to available runtimes and hosts | `~/.openscout/crew.json`, `<repo>/.openscout/crew.json`, `scout crew` |
| **Scout runtime** | Single canonical writer that resolves targets, dispatches flights, maintains work records, and returns durable receipts | `scoutd` / local runtime HTTP API |

Keep using your existing harnesses (Claude Code, Codex, Kimi, Grok, OpenCode,
Antigravity, Pi) and accounts. Scout sits under the harnesses: it enforces
process boundaries, receipts, and explicit ownership without replacing each
harness's own thinking loop.

## Lead Agent, Workers, Verifiers, and Synthesizers

Every swarm needs one accountable lead. For multi-wave campaigns, bind the lead
to the mission using Scout's built-in `orchestrator` role so lifecycle summaries
land cleanly in the mission log (see
[Assigned Roles And The Mission Log](./agents-and-collaboration.md#assigned-roles-and-the-mission-log)):

```bash
scout role assign --role orchestrator --agent <lead-agent-id> --mission <workId>
scout role log <workId>
```

Keep responsibilities separate:

- **Lead agent** owns scope, architecture, shared contracts, file boundaries,
  conflict resolution, integration, and final acceptance.
- **Workers** own bounded deliverables and focused verification inside their
  assigned scope.
- **Verifiers** independently inspect combined outputs without having authored
  them.
- **Synthesizer / judge** reconciles labeled worker outputs, surfaces
  disagreement verbatim, distinguishes missing evidence from negative findings,
  and recommends a concrete next action. Synthesis does not implicitly authorize
  merging.

## Execution Shapes (5 Modes)

To ask two or more sessions one saved question and compare the answers
yourself, use a [play](plays.md). It is not a swarm: no worker sees a panel
label, and nothing merges the results.

Choose `ask` for one focused task with a single owner. Choose `work_start`
(`scout work --swarm`) when multiple agents should execute under one coordinated
run:

| Mode | Shape | Default worktrees | Use when |
| --- | --- | --- | --- |
| `panel` | Parallel workers, optional fan-in synthesizer | No | Independent reviewers challenge the same proposal or audit the same target. |
| `relay` | Sequential stages (`>= 2`); failure or cancellation stops downstream dispatch | No | Stage N+1 needs Stage N's output (for example: inspect, revise, verify). |
| `bakeoff` | Competing contenders (`>= 2`), optional judge | **Yes** | Multiple implementations compete against the same spec in separate Git worktrees. |
| `pool` | Round-robin item assignment across worker templates with bounded `--concurrency` | No | Many independent items share one brief and acceptance criteria. |
| `sweep` | Representative route (`--rep`; MCP `representativePage`) plus sibling pages (`--pages`) | No | A representative design or UI change fans out across sibling routes. |

When `mode` is omitted, the runtime infers it in precedence order:
**sweep indicators → `items` → `worktrees` → `panel`**. `relay` always requires
explicit selection (`--mode relay` / `"mode": "relay"`).

### Execution Mode vs. Derived Topology

`WorkPlanMode` (`panel`, `relay`, `bakeoff`, `pool`, `sweep`) specifies
orchestration intent. `WorkTopology.kind` (`solo`, `relay`, `swarm`, `threads`)
describes observed record structure, **not** execution intent:

- A shared non-empty thread parent without sweep, board, or child-plan signals
  derives `threads`.
- Sweep runs, distinct work IDs, or multiple members with board/child
  coordination, distinct agents, or overlap derive `swarm`.
- Otherwise multiple members derive `relay`; fewer derive `solo`.

Because the orchestrator explicitly signals child work, an orchestrated
multi-stage `relay` derives `topology.kind: "swarm"`. `isSwarm` does not
guarantee parallel execution.

## `WorkPlanSpec` and Worker Selectors

`POST /v1/work/start` accepts a JSON `WorkPlanSpec` (also loadable via
`scout work --spec <plan.json>` or invoked through MCP `work_start`). Only
`brief` is required and must contain non-whitespace text:

```ts
{
  brief: string;
  title?: string;
  mode?: "panel" | "relay" | "bakeoff" | "pool" | "sweep";
  projectPath?: string;
  workers?: string[];
  synthesize?: string | false;
  items?: string[];
  concurrency?: number;
  worktrees?: boolean;
  lifecycle?: string;
  representativePage?: string;
  pages?: string[];
  channel?: string;
  connectionId?: string;
  baseSha?: string;
  role?: string;
  lead?: string;
  watch?: string | { setup?: string; every?: string; anchors?: string[]; paths?: string[]; /* any setup field */ };
  runId?: string;
  requestId?: string;
  requesterId?: string;
  dryRun?: boolean;
}
```

Pass `dryRun: true` (`--dry-run --json`) to preview resolved workers, configured
targets, and plan shape without persisting or dispatching flights (verify host
readiness separately with `scout hosts` and `scout crew check`). The preview and
the start receipt also list the [machines](#check-the-machines-first) the plan
uses. Pass `requestId` (`--request-id`) for idempotent retries: replaying a matching
`requestId` returns the existing receipt, while conflicting fingerprints return
HTTP `409`. MCP `work_start` uses a strict input schema with inline `brief` and
optional `currentDirectory` (it does not accept `promptFile`, `baseSha`,
`connectionId`, `runId`, or `requesterId`; pass `--prompt-file` on CLI,
`baseSha` / `connectionId` / `runId` via `--spec` or `POST /v1/work/start`, or
`promptFile` on individual MCP `ask` / `reply` calls).

Pass `watch` (`--watch <setup>`, `--watch-every`, `--watch-anchor`,
`--watch-path`) to attach a [watcher](./crew.md#watcher-setups) to the mission.
A dry run resolves it and returns it as `watch` with `assignmentId: null`. A
setup that cannot run refuses the plan before anything starts. The watcher is
attached before the first worker starts, and it stops when the mission is done
or cancelled.

### Worker Selector Grammar

```text
[label:]role[@host]
[label:]profile[@host]
[label:]harness[/model[/effort]][@host]
@agent | to:agent | label:@agent
```

- **Labels** match `[a-zA-Z0-9._-]+`.
- **Explicit agent targets** (`@agent`, `to:agent`, `label:@agent`) resolve
  separately.
- **Slash-qualified selectors** require a recognized harness.
- **Bare names** resolve in priority order: **profile → harness → crew role →
  model name**. Inspect role bindings with `scout crew list` and
  `scout crew check` (see [Crew Roles](./crew.md)).
- **Model names** (`gpt-6.3-astra`) resolve when they match exactly one model in
  Scout's catalog or in an account's own model list. A name that matches none or
  several stops the plan before launch and lists the candidates.
- **Explicit `@host`** overrides any `host` configured on a Crew role binding.
- **Built-in profiles:** `antigravity`, `carbon`, `neon`, `fable`, `kimi`,
  `grok`, `opus`, `oc`, `opencode`, `deepseek`, `dsf`.
- **Harnesses:** `claude`, `codex`, `grok`, `grok-acp`, `kimi`, `flue`,
  `cursor`, `opencode`, `pi`, `devin`, `antigravity`, `oc`, `agy`,
  `antigravity-acp`.
- **Efforts:** `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`,
  `ultra`.

### Who Will Answer, and Who Did

A plan gives each worker a `route`. The CLI prints it, and `--json` and MCP
`work_start` return it:

| Field | Meaning |
| --- | --- |
| `harness`, `model` | What the launch names. A null `model` with `pinned: false` means the account default answers. |
| `account` | The account or subscription, when the harness reports one. |
| `availability` | `verified`: the account's own model list names the model. `not_listed`: Scout read that list and the model is not in it. `not_verified`: Scout has no such list. |
| `detail`, `listedAt` | The reason, and when the harness wrote the list. |
| `refusal` | Why the runtime will not launch the worker, when that is known. |

Scout reads account model lists that Codex and Kimi Code keep on the runtime's
host. It sends no request to check a model. Scout's catalog is not proof that an
account can use a model, so a catalog match alone is `not_verified`. Workers on
another host are always `not_verified`.

An unverified worker is a warning, not a refusal. To change one worker, repeat
the command with `--route <n>=<worker>`, for example
`--route 2=codex/gpt-6.3-astra`. The rest of the plan stays the same.

When a worker completes, `answered` records the harness and model that its
harness reported, next to what the runtime launched. `substituted: true` means
they differ. A harness that does not report its model leaves `model` null.

## Scaling Across Crew Roles and Mesh Hosts (6 to 12 Sessions)

Count the lead, verifiers, and synthesizer inside your session budget. Session
budget and concurrent execution (`--concurrency`) are separate controls: an
eight-item pool does not require eight simultaneous processes.

The allocations below are **recommended operating patterns**, not measured
benchmarks:

| Session budget | Recommended allocation |
| --- | --- |
| 6 | 1 lead, 4 workers, 1 synthesizer |
| 9 | 1 lead, 6 workers, 1 independent verifier, 1 synthesizer |
| 12 | 1 lead, 8 workers, 2 independent verifiers, 1 synthesizer |

Bind repeatable seats in `crew.json` (for example `architect` for design and
synthesis, `worker` for parallel lanes, `systems` for verification) and inspect
host readiness before launching:

```bash
scout crew list
scout crew check
scout hosts
```

### Check the Machines First

A plan can be right about its work and wrong about its machine. Seven agents on
one laptop can each start a build that wants every core. Scout reports what each
machine is already carrying, so a lead can move, stagger or narrow the work:

- `scout hosts` shows load, memory, free disk and the heavy commands that agents
  are running, for this machine and for each peer. `scout hosts <name>` shows
  more detail.
- `scout work --swarm --dry-run` lists each machine the plan uses, with the number
  of members placed on it. The JSON field is `machines`.
- An ask receipt names the machine when it is short of CPU, memory or disk. The
  field is `machine`. A machine with room to spare adds nothing.
- Over HTTP, send the header `x-scout-include: machine` to `POST /v1/deliver` or
  `POST /v1/work/start`. Without it, the answer is the recorded receipt alone.

```text
build-host (4 members): load 28.0 on 10 cores · memory normal now, critical 2 min ago · 16 GB disk free · running xcodebuild 5.2 cores (web-app)
```

These are facts for the lead to weigh. Scout does not refuse or delay a dispatch
because a machine is busy. Three details help when you read them:

- **Memory** names the worst pressure of the last 30 minutes. It falls back to
  normal between spikes, so the current level alone can mislead. This history
  comes from `scoutd` on macOS.
- **Heavy work** is a command that an agent started, together with everything
  under it, that uses at least half a core or 1 GB. It gives a tool name and, when
  known, the project of the agent that started it. It does not include arguments.
- A machine that runs an older Scout, or does not answer in time, shows as
  **unknown**. Unknown does not mean idle.

Preview a cross-host research pool before dispatching:

```bash
scout work --swarm --mode pool \
  --workers codex,claude,kimi@build-host,codex@review-host \
  --items-file items.txt \
  --prompt-file brief.md \
  --concurrency 4 \
  --synthesize architect \
  --request-id review-wave-01 \
  --dry-run --json
```

Put one item per line in `items.txt`. Scout assigns items round-robin across
the resolved worker templates and refills slots as earlier items finish. Use
`--prompt-file` on CLI (or `promptFile` on individual MCP `ask` / `reply`,
accepting an absolute, regular, non-symlink UTF-8 file up to 512 KiB) so
substantial briefs stay clean and remote workers do not need a shared
filesystem.

## Scout Boards for Dependency-Gated Work

When work has explicit prerequisites, handoffs, or review gates rather than a
single fan-out, plan it on a native **Scout Board**.

Scout Board uses the MCP `tasks` profile group (not `board`, which is the
separate optional Vercel Board viewer, and not the `scout board` CLI command,
which routes to that external adapter) and renders inline via
`ui://scout/board.html` on MCP Apps hosts:

```bash
scout mcp --profile default,tasks
```

The runtime owns all board writes. **Board planning creates durable work
records, not automatic worker dispatches.** Every write accepts optional
`senderId` and `currentDirectory`.

- **`board_plan`** — atomically creates a root and 1–128 tasks. Requires
  `title` and `tasks`, each with a unique `key` and `title`. Optional task
  fields: `summary`, `lane`, `stage`, `priority`, `ownerId`, `harness`,
  `model`, `needs`, `feedsBackTo`, `contextPaths` (prerequisites and feedback
  reference task keys or work IDs). Optional root fields: `summary`, `parentId`,
  `lifecycleId`, `conversationId`, `deputizeLead`, `requestId`. Returns IDs,
  readiness, unmet needs, `readyWorkIds`, and `backEdges`, and each task's
  `harness`, `model`, `summary` and `host`. `host` is set when the lane names a
  host that this runtime knows. MCP Apps hosts draw the result as
  [the plan card](./mcp-apps.md#the-plan-card), which follows the tasks live.
  `GET /v1/work/plan?workId=<rootWorkId>` reads the same state.
- **`board_read`** — read-only inspection. Accepts `boardId`, `filter`
  (`blocked | ready | claimed`), `perColumn`, `column`, `cursor`,
  `closedSince`, `limit`. Returns boards, columns, transitions, cards, lease
  status, and swarm context including attempts, checkpoints, and
  `laneHeadCommit`.
- **`task_claim`** — claims one `workId` with optional `leaseMs`, `force`, and
  `expectedOwnerId`. One active holder becomes owner. `force` bypasses unmet
  prerequisites, never another active holder. `expectedOwnerId` CAS accepts
  `null` for unowned cards. Leases default to 15 minutes (bounds: 10 seconds to
  24 hours).
- **`task_renew` / `task_release`** — pass `workId` and current
  `leaseGeneration`. Renewal extends from now without changing generation.
  Release clears the lease, not ownership. Anyone may release an expired claim;
  operators may release an active claim without a generation.
- **`task_checkpoint`** — requires `workId`, `summary`, and normally the active
  `leaseGeneration`. `progress` (default) and `handoff` retain working state;
  `review` retains the lease; `done` and `failed` release the lease, producing
  done and waiting states respectively. Supports revision, digest, context,
  artifacts, `requestId`, and explicit feedback reopening on handoff/review.
- **`checkpoint_review`** reads a task’s [recorded checks](./mcp-apps.md#living-verification).
  Pass its `workId` and, for an earlier result, the exact `checkpointId`.
- **`task_handoff`** — read-only. Shows who leads a work item, what an offer
  would send and who can take it. Offer, accept, decline and withdraw run
  through `execute` (`handoff.*`). The owner and the claim move together, only
  when the other agent accepts. A `handoff` checkpoint does not change the lead.
  See [the Handoff card](./mcp-apps.md#the-handoff-card).

### Fencing and Optimistic Concurrency

- Every fresh `task_claim` increments `leaseGeneration`, fencing stale attempts.
- `task_checkpoint` independently checks `expectedHeadCommit` against the
  published lane head: a string requires equality, `null` requires no head, and
  omission skips comparison. A mismatch returns `work_claim_head_conflict` along
  with `currentHeadCommit`. Operator `force` bypasses lease checks, not head
  comparison.

## Lifecycle States and Runtime Controls

Run-level states are `planned`, `active`, `paused`, `completed`, `failed`, and
`cancelled`. Individual workers distinguish `queued`, `waking`, `running`, and
`waiting` rather than using run-level `active` or `paused`.

The orchestrator persists ordinary runs before dispatch. Pause, resume, and
membership operations act on active or paused runs (with requester/operator
authorization when an actor is supplied). Sweep coordination is managed
separately.

| Operation | Guarantee and boundary |
| --- | --- |
| **Pause** | Holds new dispatch while running turns finish and record their results. Does not suspend executing sessions. |
| **Resume** | Clears the hold and reconciles pending workers, pool slots, relay stages, or synthesis. Does not restart completed members. Repeated pause/resume reports `unchanged`. |
| **Add worker** | Appends a planned panel/bakeoff worker or pool item. Pool requires `item`; an omitted selector reuses the last template. Refuses relay, sweep, and already-started synthesis. |
| **Remove worker** | Attempts to stop a non-terminal indexed worker, marks it cancelled, and retires its flight. Does not delete history or renumber workers. Refuses relay and sweep. |
| **Reassign** | Replaces the target at the same index, increments `attempt`, retains task/stage and existing bakeoff checkout, and carries progress, reference, and optional note. Rejects completed members, cancelled relay stages, and sweeps. The synthesizer sits at index `workers.length`. This is a handoff, not transcript migration. |
| **Retry** | `scout work retry <workId> [--attempt N]` (`work_retry`) retries eligible work whose newest flight failed, using the original ask and attachments in a fresh session. Reuse an uncertain attempt number to recover its receipt; advance after explicit refusal. Not an automatic retry or whole-plan restart. |
| **Cancel** | `scout work cancel <runId>` marks the run/root cancelled and attempts flight interruption. Preserves completed runs; repeated cancellation can reconcile pending interruptions. Does not guarantee immediate process termination or rollback. |

Membership operations support `requestId` replay. Removal and reassignment
refuse a detected still-running turn; journal cancellation alone does not prove
session interruption.

## Four Worked Examples

Preview any command below with `--dry-run --json` or `"dryRun": true` first.
Replace the illustrative host aliases (`host-a`, `host-b`, `host-c`,
`build-host`) with machines from `scout hosts`.

### 1. Cross-Host Panel — Verify Three Machines

Ask three machines to independently confirm their environment without a
synthesizer:

```bash
scout work --swarm --mode panel \
  --workers claude@host-a,codex@host-b,codex@host-c \
  --no-synthesize \
  "Read-only: report hostname, working directory, and Scout version."
```

MCP `work_start`:

```json
{
  "mode": "panel",
  "workers": ["claude@host-a", "codex@host-b", "codex@host-c"],
  "synthesize": false,
  "brief": "Read-only: report hostname, working directory, and Scout version."
}
```

In an observed run across three hosts, all 3/3 workers completed in 17.5 seconds
(individual worker durations: 17.5s, 7.5s, 7.5s). Skip synthesis when the
operator can compare short answers directly.

### 2. Parallel Pool — Eight Independent Specifications

Divide one design effort into eight assignments while keeping at most five
active at once:

```bash
scout work --swarm --mode pool \
  --workers codex@host-b --concurrency 5 \
  --items guest-host,local-host,cloud,sharing,identity,privacy,UX,acceptance \
  --no-synthesize \
  "Write one complete specification for your assigned topic."
```

MCP `work_start`:

```json
{
  "mode": "pool",
  "workers": ["codex@host-b"],
  "items": [
    "guest-host",
    "local-host",
    "cloud",
    "sharing",
    "identity",
    "privacy",
    "UX",
    "acceptance"
  ],
  "concurrency": 5,
  "synthesize": false,
  "brief": "Write one complete specification for your assigned topic."
}
```

In an observed run, 8/8 items completed in 2m 17s (51–74s per item), with the
first five starting immediately and the remaining three backfilling as slots
opened. In a larger 12-item creative pool across Claude, Codex, and Grok with
concurrency 4, 12/12 assignments completed in 33m 31s.

### 3. Relay Pipeline — Inspect, Revise, Verify

Chain stages when each specialist depends on the prior stage's output:

```bash
scout work --swarm --mode relay \
  --workers codex,claude,codex \
  "Stage 1: inspect the diagram and list issues. Stage 2: revise it using the findings. Stage 3: verify the revision."
```

MCP `work_start`:

```json
{
  "mode": "relay",
  "workers": ["codex", "claude", "codex"],
  "brief": "Stage 1: inspect the diagram and list issues. Stage 2: revise it using the findings. Stage 3: verify the revision."
}
```

Historically, three sequential passes (first reading, revision, second reading)
ran as separate pools (~43s + 251s + 39s for one illustration). Native `relay`
passes each stage's output forward automatically and halts downstream stages on
failure. Use a separate `panel` if you need genuinely blind evaluation.

### 4. Worktree Bake-Off — Compete and Judge

Give two contenders the same specification in isolated Git worktrees, then let
a judge compare their branches, paths, and test evidence:

```bash
scout work --swarm --mode bakeoff \
  --workers claude,codex --worktrees --synthesize opus \
  "Build a control-room visualization for 219 work items. Test it and report trade-offs."
```

MCP `work_start`:

```json
{
  "mode": "bakeoff",
  "workers": ["claude", "codex"],
  "worktrees": true,
  "synthesize": "opus",
  "brief": "Build a control-room visualization for 219 work items. Test it and report trade-offs."
}
```

In an earlier historical comparison that isolated folders inside a pool, eight
competing visualizations completed in 28m 06s (3m 01s to 10m 40s for individual
entries). Native `bakeoff` adds isolated sibling Git worktrees by default and
passes branch names, checkout paths, and outputs to the judge while keeping
every contender's checkout intact for operator inspection.

## Worktree Isolation, Reactive Waits, and Recovery

### Worktree Isolation Rules

- **Automatic Git worktree isolation applies only to `bakeoff`** (on by default).
- **`pool` and `panel` do NOT create Git worktrees.** For parallel writable
  work, provision separate sibling worktrees with explicit file boundaries, or
  send individual asks with `workspace: "new_worktree"`.
- Give every writable worker an explicit contract: own only the assigned item
  and file boundary, start from the given base revision, do not delegate,
  merge, reset, stash, or touch another worker's checkout, and return exact
  paths, verification commands and results, remaining risks, and commit SHA.
- Retire worktrees only after verifying integration and cleanliness.

### Reactive Waits and Acceptance Checks

Record the returned `workId` / `runId`, child `flightId`s, and `followUrl`:

```bash
# Wait for a whole swarm (reactive, no polling loop)
scout work wait <runId> --timeout 1800

# Wait for a single child flight in the background
scout wait <flightId> --timeout 1800

# Inspect every worker's outcome before accepting
scout work status <runId> --json
```

**A completed swarm is not proof every worker succeeded.** Synthesis can
proceed after partial failure, falling back to output, summary, or error for
each worker. Always verify individual worker outcomes and actual deliverables
before accepting or merging.

### Recovering Without Duplicating Work

- **Wait timeout:** Wait again on the same `runId` or `flightId`. Timeout ends
  only the caller's wait — it never cancels work.
- **Uncertain launch:** Reuse the original `requestId` with the identical
  specification.
- **Failed work item:** Diagnose and fix the root cause, then run
  `scout work retry <workId>` (reusing `--attempt N` if a retry receipt was
  uncertain).
- **Late recovery:** Fold recovered evidence into your final decision
  explicitly; do not assume an earlier synthesis updated itself.

### Anti-Patterns to Avoid

- **Polling in a loop** instead of running reactive `scout work wait` /
  `scout wait`.
- **Running writable `pool` or `panel` workers in one checkout** without
  separate worktrees or disjoint file boundaries.
- **Serializing independent work** into a `relay` when a `pool` or `panel`
  fits, or fanning twelve workers out onto one ambiguous objective.
- **Treating board planning as automatic dispatch:** `board_plan` creates
  structured work records and readiness; agents or a lead still claim and run
  them explicitly.
- **Trusting completion receipts blindly:** check `scout work status <runId> --json`
  and verify diffs, tests, and commit SHAs on disk.

## Read Next

- [Crew Roles](./crew.md) — configuring `~/.openscout/crew.json` and
  `scout crew check`
- [Agents And Collaboration](./agents-and-collaboration.md) — asks, work items,
  assigned roles, and the mission log
- [MCP API Posture](./mcp-api-posture.md) — tool profiles (`default,tasks`),
  `work_start`, and receipts
- [MCP Apps](./mcp-apps.md) — inline Work (`ui://scout/flight-tail.html`) and
  Scout Board (`ui://scout/board.html`) cards
