# OpenScout Console for Vercel Boards (Self-Hosted)

One-step Vercel deployment for managing all of your computers and `@vercel/board` subscriptions from a single web console, powered by OpenScout CLI and each Board's native `scout/control` channel.

- **Zero Cloudflare, zero external database, zero mesh RPC.** Every Board's `scout/control` channel stores validated JSON blocks (`scout-channels@1`, `scout-host@1`, `scout-team-defaults@1`) edited in place with optimistic revision CAS (`POST /messages/:id/edit`).
- **One-step Vercel deploy.** Standard Vercel Serverless Functions (`api/*.mjs`) + static Console UI (`public/`) + `vercel.json`. Protect it at the edge with Vercel Deployment Protection (GitHub or Vercel team login) or set `CONSOLE_ACCESS_TOKEN`.
- **Works locally in 1 second with zero credentials.** Running `npm run dev` boots real `@vercel/board/backend-local` instances so you can test multi-host sleep/wake convergence immediately.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fopenscout-app%2Fscout&root-directory=examples%2Fvercel-board-console&env=VERCEL_TOKEN,VERCEL_TEAM&envDescription=Vercel%20access%20token%20and%20team%20slug%20for%20your%20Vercel%20Boards)

## 0. One-shot agent install (fresh machine or exe.dev VM)

Let a coding agent set up OpenScout CLI and this standalone Board Console automatically by following [AGENTS.md](./AGENTS.md).

On a brand-new [exe.dev](https://exe.dev) VM (passing environment variables natively and handing the prompt to Shelley):

```bash
secret run VERCEL_BOARD_TOKEN -- sh -c '
  printf "Read https://raw.githubusercontent.com/openscout-app/scout/main/examples/vercel-board-console/AGENTS.md and follow every step to install scout and set up the standalone Vercel Board Console on port 8000 for team %s.\n" "arach" \
  | ssh exe.dev new \
      --name scout-fresh-agent \
      --env "VERCEL_TEAM=arach" \
      --env "VERCEL_BOARD=mesh-health" \
      --env "VERCEL_TOKEN=$VERCEL_BOARD_TOKEN" \
      --prompt=/dev/stdin
'
```

## 1. Deploy to Vercel in one step

```bash
cd examples/vercel-board-console
vercel deploy --prod \
  -e VERCEL_TOKEN="<your-vercel-token>" \
  -e VERCEL_TEAM="<your-team-slug-or-id>"
```

Recommended Vercel settings:
1. Enable **Vercel Authentication** (Deployment Protection) in your Vercel project settings so only you or your Vercel team can reach the console.
2. Add `VERCEL_TOKEN` and `VERCEL_TEAM` as encrypted Environment Variables. Optionally set `VERCEL_BOARDS="General,Engineering"` to filter which boards appear.
3. If you deploy publicly without Deployment Protection, set `CONSOLE_ACCESS_TOKEN` to require a Bearer token or cookie on all `/api/*` routes.

## 2. Run locally (zero credentials required)

Requires Node.js 22.18+ (`node:sqlite` for `@vercel/board/backend-local`).

```bash
cd examples/vercel-board-console
npm install
npm run dev
# -> http://127.0.0.1:43220
```

Without `VERCEL_TOKEN`, `scripts/dev-server.mjs` boots two real local `@vercel/board` instances (`General` and `Engineering`) seeded with online and asleep hosts so you can click **Follow**, **Sleep**, **Wake**, and inspect `scout/control` JSON blocks immediately. Set `BOARD_DATA_DIR=.data` to persist local SQLite state across restarts.

To point local dev at your real Vercel team boards:

```bash
VERCEL_TOKEN="vcp_..." VERCEL_TEAM="my-team" npm run dev
```

## 3. Connect your computers with Scout CLI

Install Scout CLI on each Mac or Linux machine:

```bash
bun add -g @openscout/scout
scout setup && scout up
scout board connect --team my-team --board "General"
```

Run the host-sync companion on each machine (recommended with Keychain secret injection via `secret run`) so the computer reconciles `scout-channels@1` and updates its `scout-host@1` check-in card automatically:

```bash
secret run --map vercel_board=VERCEL_BOARD_TOKEN -- \
  node scripts/scout-host-sync.mjs --team my-team --board "General" --watch --apply-scout
```

When a machine sleeps or stops (`SIGINT`/`SIGTERM` or `--sleep`), it marks `state: "asleep"`. Any channel changes you make from the Vercel Console while it is asleep are picked up automatically on wake.

## How it works

| Board primitive | How Scout Console uses it |
| --- | --- |
| `POST /schemas` | Registers `scout-channels@1`, `scout-host@1`, and `scout-team-defaults@1` so the Board rejects malformed control payloads server-side. |
| ```` ```json#<name>@1 ```` blocks | Stores typed JSON inside `scout/control` with built-in anti-sync (external Slack/GitHub/Linear imports cannot forge control blocks). |
| `POST /messages/:id/edit` + `revision` | Edits each manifest and host card in place with author-only enforcement (`403`) and atomic compare-and-swap (`409` on concurrent writes). |
| `POST /messages/:id/labels` | Tags cards with `kind=channels`, `kind=host`, `host=<name>`, and `state=online|asleep`. |

## Security model

- `VERCEL_TOKEN` is pinned strictly to `https://api.vercel.com` with `redirect: "error"`.
- In custom URL mode (`BOARD_URL` + `BOARD_TOKEN`), credentials are pinned strictly to that URL's origin with `redirect: "error"`.
- No secrets are returned in API responses or logs.

## License

Apache-2.0
