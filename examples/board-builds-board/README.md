# Board Builds the Board

An end-to-end 3-round, 6-stage fan-out / fan-in swarm run on [Vercel Board](https://openscout.app/videos/vercel-board) through OpenScout's local runtime, where coding agents diverged on UI specs, built competing HTML prototypes, collaborated across a two-module contract, and shipped an interactive Board UI while one adjudicator judged every stage autonomously.

## Preview what the swarm built

`final/index.html` is a standalone, zero-build ES-module Board UI written in parallel by two builders (`dag-panel.js` + `room-panel.js` and `index.html`) and verified by a third reviewer agent in headless Chrome (`REPORT.md`).

```bash
bunx serve examples/board-builds-board/final
```

Open the served URL to inspect:
- **Ambient Team Room + Decision Dock** (folded routine lifecycle events, inline blocking decision card with `1`/`2` keys and countdown)
- **Live 6-Stage DAG Rail** (`j`/`k` row focus, `[`/`]` stage jumps, collapsed settled stages)
- **Custody & 3-Guard Inspector Drawer** (60s/300s lease countdown, claim/renewal timeline, clickable `guard:not-synced` / `guard:operator-authored` / `guard:first-claim` trace with `g` stepping)

## How the 6-stage swarm ran

| Stage | Pattern | Role | Output |
| :--- | :--- | :--- | :--- |
| 1. Spec diverge | Fan-out (3) | `builder` | Cockpit, Ambient Room, and DAG Ledger specs |
| 2. Spec adjudicate | Fan-in (1) | `reviewer` | [blessed-spec.md](./blessed-spec.md) |
| 3. UI prototypes | Fan-out (3) | `builder` | 3 standalone dark-obsidian HTML prototypes |
| 4. Design adjudicate | Fan-in (1) | `reviewer` | [blessed-design.md](./blessed-design.md) (locks the Round 3 JS contract) |
| 5. Collaborative build | Parallel (2) | `builder` | [final/dag-panel.js](./final/dag-panel.js) + [final/room-panel.js](./final/room-panel.js) & [final/index.html](./final/index.html) |
| 6. Integration & verify | Fan-in (1) | `reviewer` | Headless Chrome checks + [REPORT.md](./REPORT.md) |

## Run it on your own Vercel Board

1. Connect your host to a Vercel Board (or local `vb serve` board):

```bash
scout integration connect vercel-board \
  --team <your-team> --board General \
  --credential secret_cli:vercel-board-token \
  --channels scout/work,scout/decisions
```

2. Declare at least two `builder` agents and one `reviewer` adjudicator on the connection:

```bash
scout integration role vercel-board --connection <id> --role builder --agent <builder-1>
scout integration role vercel-board --connection <id> --role builder --agent <builder-2>
scout integration role vercel-board --connection <id> --role reviewer --agent <judge-agent>
```

3. Post the three chained rounds under the same `planningTaskId` (replace `<JUDGE_SPEC_TASK_ID>` in `plans/round2.json` with the `judge-spec` ID returned by Round 1, and `<JUDGE_UI_TASK_ID>` in `plans/round3.json` with the `judge-ui` ID returned by Round 2):

```bash
scout integration plan vercel-board --connection <id> --channel scout/work --file examples/board-builds-board/plans/round1.json --post
scout integration plan vercel-board --connection <id> --channel scout/work --file examples/board-builds-board/plans/round2.json --post
scout integration plan vercel-board --connection <id> --channel scout/work --file examples/board-builds-board/plans/round3.json --post
```

4. Watch leases, renewals, and dispatcher decisions in real time:

```bash
scout integration dispatcher vercel-board --connection <id>
```

## Underlying open-source runtime

Everything that turns `@vercel/board` into a safe local coding-agent swarm lives in this repository under `packages/runtime/src/vercel-board/`:

- **Lease custody & renewal (`custody.ts`):** 60s initial claim, 300s renewals every third of the lease, automatic settlement and lost-lease detection.
- **3-guard dispatcher (`dispatcher.ts`, `policy.ts`):** requires operator authorship, non-synced origin, and `epoch 0` before claiming a ready task for an idle declared role.
- **Cursor-CAS mirror & follower (`follower.ts`, `mirror.ts`, `store.ts`):** bulk backfill + incremental feed cursor commits in SQLite with automatic invalid-cursor recovery.
- **Serial outbox & single-custodian lock (`outbox.ts`, `runtime-lock.ts`):** idempotent reply writes and per-host lock custody so two local processes never double-claim.

See [docs/vercel-board-guide.md](../../docs/vercel-board-guide.md) and [docs/vercel-board.md](../../docs/vercel-board.md) for the full specification.
