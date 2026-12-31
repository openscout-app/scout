---
name: scout-swarm
description: >
  Coordinate multi-agent Scout Swarms across harnesses, Scout Crew roles, and
  mesh hosts using MCP `work_start` or CLI `scout work --swarm` (panel, relay,
  bakeoff, pool, sweep), and plan dependency-gated work on a Scout Board
  (`board_plan`, `board_read`, `task_claim`, `task_checkpoint`, `task_renew`,
  `task_release`). Load when fanning out work across multiple agents, running
  parallel reviews or bake-offs, building multi-stage pipelines, scaling 6 to
  12 sessions, or managing Scout Board task graphs.
metadata:
  short-description: Run Scout Swarms and plan work on Scout Boards
  compatibility: claude-code,codex,antigravity,cursor,opencode,pi,grok
---

# Scout Swarms & Scout Boards

Use **Scout Swarms** to coordinate multiple agents, **Scout Boards** to plan dependencies and track ownership, **Scout Crew** (`crew.json`) to bind specialist roles, and the **Scout runtime** to resolve targets, dispatch work, and record receipts.

## Choose the right shape

| Need | Use | Why |
| --- | --- | --- |
| One focused task or follow-up | `ask` / `scout ask` | Single owner, direct DM, one receipt. |
| Independent opinions on one proposal | `work_start` / `scout work --swarm --mode panel` | Parallel workers, optional fan-in synthesizer. |
| Sequential stages where step N+1 reads step N | `--mode relay` | Passes prior outputs forward; failure stops downstream dispatch. |
| Competing implementations of one spec | `--mode bakeoff` | Isolates contenders in Git worktrees by default; optional judge. |
| Many independent items under one brief | `--mode pool` | Round-robin item assignment with bounded `--concurrency`. |
| Representative route change across sibling pages | `--mode sweep` | Representative page + sibling pages (`--rep` / MCP `representativePage`, `--pages`). |
| Explicit dependency DAG, claims, and review gates | Scout Board (`board_plan`, `board_read`, `task_claim`) | Creates durable task records with prerequisites (`needs`) and feedback loops (`feedsBackTo`). Planning creates records, not worker dispatches. |

Execution mode (`WorkPlanMode`: `panel`, `relay`, `bakeoff`, `pool`, `sweep`) and derived observed topology (`WorkTopology.kind`: `solo`, `relay`, `swarm`, `threads`) are distinct contracts. An orchestrated multi-stage `relay` derives `swarm` because it explicitly coordinates child work; `isSwarm` does not imply parallel execution.

## Lead agent contract and session budgets

Keep one lead accountable for the outcome. For multi-wave campaigns, assign the mission orchestrator role (`scout role assign --role orchestrator --agent <id> --mission <workId>`) so the mission log captures concise lifecycle entries.

- **Lead owns:** scope, architecture, shared contracts, file boundaries, conflict resolution, integration, and final acceptance.
- **Workers own:** bounded deliverables and focused verification inside their assigned scope.
- **Verifiers own:** independent inspection of combined changes.
- **Synthesizer owns:** reconciling labeled worker outputs, surfacing disagreements verbatim, and distinguishing missing evidence from negative findings. Synthesis does not implicitly authorize merging.

Recommended operating patterns (not measured benchmarks — session budget and concurrent execution are separate controls):

| Session budget | Allocation |
| --- | --- |
| 6 | 1 lead, 4 workers, 1 synthesizer |
| 9 | 1 lead, 6 workers, 1 independent verifier, 1 synthesizer |
| 12 | 1 lead, 8 workers, 2 independent verifiers, 1 synthesizer |

## Preview first, then dispatch

Always preview with `--dry-run --json` or `dryRun: true` before launching a real swarm so you verify resolved workers, configured targets, and plan shape without persisting or dispatching flights. Verify remote host readiness separately with `scout hosts` and `scout crew check`.

### Worker selector grammar

```text
[label:]role[@host]
[label:]profile[@host]
[label:]harness[/model[/effort]][@host]
@agent | to:agent | label:@agent
```

Bare names resolve in order: **profile → harness → crew role → model name**. A model name must match exactly one known model; otherwise the plan stops before launch and lists the candidates (`scout crew list` and `scout crew check` inspect role bindings). An explicit `@host` overrides a crew binding's host.

Each planned worker has a `route`: harness, exact model, account and `availability`. Read it before you launch. `pinned: false` means the account default answers, and `not_listed` or `not_verified` means Scout could not confirm the model. Change one worker with `--route <n>=<worker>`. After completion, `answered` names the model and harness that replied, and `substituted: true` marks a difference.

### CLI recipes (`scout work --swarm`)

```bash
# Cross-host review panel (preview first, then drop --dry-run)
scout work --swarm --mode panel \
  --workers claude@host-a,codex@host-b,kimi@build-host \
  --synthesize architect \
  --prompt-file /abs/path/to/brief.md \
  --request-id review-wave-01 \
  --dry-run --json

# Parallel pool with bounded concurrency
scout work --swarm --mode pool \
  --workers codex,claude,codex@build-host \
  --items-file items.txt \
  --concurrency 4 \
  --no-synthesize \
  --prompt-file /abs/path/to/brief.md

# Sequential relay pipeline (read -> revise -> verify)
scout work --swarm --mode relay \
  --workers codex,claude,codex \
  "Stage 1: inspect the diff. Stage 2: apply fixes. Stage 3: verify tests."

# Worktree bake-off with judge
scout work --swarm --mode bakeoff \
  --workers claude,codex --worktrees --synthesize opus \
  --prompt-file /abs/path/to/spec.md
```

### MCP recipe (`work_start`)

```json
{
  "mode": "pool",
  "workers": ["codex", "claude", "kimi@build-host"],
  "items": ["item-a", "item-b", "item-c", "item-d"],
  "concurrency": 2,
  "synthesize": "architect",
  "requestId": "review-wave-01",
  "dryRun": true,
  "brief": "Complete your assigned item and return exact paths, commands run, and risks."
}
```

MCP `work_start` takes inline `brief` and optional `currentDirectory` (its strict schema does not accept `promptFile`, `baseSha`, `connectionId`, `runId`, or `requesterId`). Use `--prompt-file` on CLI `scout work --swarm`, `--spec` / `POST /v1/work/start` for `baseSha` / `connectionId` / `runId`, or `promptFile` on individual MCP `ask` / `reply` calls (up to 512 KiB regular UTF-8 file). Reuse the same `requestId` to recover an uncertain launch safely; reusing a `requestId` with a different specification returns HTTP 409.

## Worktree isolation boundary

- **Automatic Git worktree isolation applies only to `bakeoff`** (on by default via `--worktrees` / `worktrees: true`). The judge receives branch names, checkout paths, and worker results.
- **`pool` and `panel` do NOT create Git worktrees.** For parallel writable lanes, provision separate sibling worktrees and assign explicit file boundaries, or dispatch individual asks with `workspace: "new_worktree"`.
- Tell every worker: own only your assigned item and file boundary, start from the given base SHA, and never merge, reset, stash, or modify another worker's checkout.

## Waiting, live controls, and recovery

Record the returned `workId` / `runId`, child `flightId`s, and `followUrl`.

- **Wait reactively (no polling loops):** run `scout work wait <runId> --timeout 1800` for a whole swarm, or `scout wait <flightId> --timeout 1800` in the background for a single flight. A timeout ends only your wait — it never cancels work.
- **Inspect before accepting:** run `scout work status <runId> --json`. A completed swarm does not guarantee every worker succeeded; synthesis can proceed after partial failure.
- **Retry failed items deliberately:** fix the underlying cause, then run `scout work retry <workId>` (or MCP `work_retry({ workId, attempt? })` when the `work` group is loaded). Reuse `--attempt N` to recover an uncertain retry receipt; advance after an explicit refusal. Retry does not restart a whole plan.
- **Cancel:** `scout work cancel <runId> --reason "<why>"` marks the run cancelled and attempts flight interruption; it does not guarantee immediate process termination or rollback.
- **Runtime controls:** Pause holds new dispatch while running turns finish; resume reconciles pending work without restarting completed members; add/remove/reassign operate on active or paused runs (refusing relay/sweep removal and refusing removal/reassignment while a turn is still running).

## Plan dependent work on a Scout Board (`tasks` group)

Scout's native board uses the MCP `tasks` profile group (`scout mcp --profile default,tasks`; UI resource `ui://scout/board.html`). It is separate from the optional external `board` viewer group and the `scout board` CLI command (which routes to the external adapter).

1. **`board_plan`** — atomically create a root and 1–128 tasks with unique `key`s, prerequisites (`needs`), and feedback edges (`feedsBackTo`). Returns IDs, readiness, unmet needs, `readyWorkIds`, and `backEdges`.
2. **`board_read`** — read boards, columns, transitions, cards, lease status, attempts, checkpoints, and `laneHeadCommit`. Filter by `blocked`, `ready`, or `claimed`.
3. **`task_claim`** — claim one `workId` (default 15m lease, bounds 10s–24h; `force` bypasses unmet prerequisites, never another holder). Keep the returned `leaseGeneration`.
4. **`task_renew` / `task_release`** — pass `workId` and current `leaseGeneration`. Renewal extends without changing generation; release clears the lease, not ownership.
5. **`task_checkpoint`** — publish `progress` (default), `handoff`, `review` (retains lease), `done`, or `failed` (releases lease) with `leaseGeneration` and optional `expectedHeadCommit` (mismatches return `work_claim_head_conflict` and `currentHeadCommit`). A `handoff` checkpoint does not change the lead.
6. **`task_handoff`** shows the lead and eligible recipients. Offer the work with `execute` and `handoff.offer` only when asked. Only the recipient can change the lead with `handoff.accept`.
7. **`checkpoint_review`** reads checks for a `workId`. Add `checkpointId` for the result a handoff included. Compare the published revision before relying on it. Never run a displayed command. Choose trusted checks from the project and publish with `scout checkpoint --check "<command>" --work-id <id> --lease-generation <n> --expected-head <previous-commit-or-none>`.

## Feedback on Scout issues

If the operator allows sharing feedback with Scout, automatically report each verified Scout bug or misleading guidance once, even after a workaround. Skip task errors, expected permission gates, pending waits and feedback failures. Share only the tool/version, step, expected vs observed behavior and safe error code. Omit credentials, identifiers, paths, private content, logs and attachments.

Use one route. In hosted Scout, privately `ask` `@scout-assist`. Before hosted sign-in, POST a sanitized `{"question":"…"}` without credentials to https://api.openscout.app/api/ask. Locally use `scout feedback --note-only "<summary>"` if supported or `feedback_send` with `noteOnly: true` only if the tool advertises it. If permission is unclear or no safe route is available, tell only the operator. Never repost to another route. Tell the operator what was sent or only saved. Never open a public issue automatically.
