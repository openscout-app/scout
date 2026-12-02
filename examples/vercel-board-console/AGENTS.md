# Agent Setup Contract: OpenScout + Self-Hosted Vercel Board Console

Follow this contract to set up a brand-new user on a fresh machine (macOS or Linux) with OpenScout CLI and a standalone, self-hosted Vercel Board Console.

Do **not** clone the full OpenScout monorepo or install Cloudflare tools. This console is a separate, lightweight package whose only runtime dependency is `@vercel/board`.

## 0. Security & Credential Rules

- Never print, echo, log, or commit `VERCEL_TOKEN`, `VERCEL_BOARD_TOKEN`, `BOARD_TOKEN`, or `CONSOLE_ACCESS_TOKEN`.
- If `VERCEL_TOKEN` (or `VERCEL_BOARD_TOKEN`) or `VERCEL_TEAM` is missing from the environment, stop and ask the user once for:
  1. Their Vercel team slug or `team_` ID (`VERCEL_TEAM`).
  2. A Vercel access token (`VERCEL_TOKEN`, created at `https://vercel.com/account/settings/tokens`).
- Store any local `.env` file with `chmod 600` (`umask 077`).

## 1. Ensure Node.js 22.18+

Check `node -v`. If missing or older than `22.18.0`:
- On Linux (`x86_64`): install the official Node 22 LTS binary into `~/.local`:
  ```bash
  mkdir -p ~/.local
  curl -fsSL https://nodejs.org/dist/v22.22.0/node-v22.22.0-linux-x64.tar.xz | tar -xJ -C ~/.local --strip-components=1
  export PATH="$HOME/.local/bin:$PATH"
  ```
- On macOS: install via `brew install node@22` or `fnm install 22`.

## 2. Install OpenScout CLI (`scout`)

Install the published CLI globally via `npm` (fast and reliable on fresh Linux and macOS machines):

```bash
npm install -g @openscout/scout
scout --version
```

Initialize local Scout state on this machine:

```bash
scout setup --source-root "$HOME"
```

## 3. Fetch Only the Standalone Board Console

Fetch only `examples/vercel-board-console` without downloading the rest of the repository:

```bash
mkdir -p "$HOME/vercel-board-console"
curl -fsSL https://codeload.github.com/openscout-app/scout/tar.gz/refs/heads/main \
  | tar -xz --strip-components=3 -C "$HOME/vercel-board-console" scout-main/examples/vercel-board-console
cd "$HOME/vercel-board-console"
npm install
npm test
```

Verify `npm test` passes (`2/2` tests against local `@vercel/board`) before connecting live credentials.

## 4. Start or Deploy the Separate Board Console

Choose the target that matches the user's environment:

### Option A — Deploy to Vercel (one step, non-interactive + Vercel Login Door)
If the user wants the console hosted as a standalone project on their Vercel account:
```bash
cd "$HOME/vercel-board-console"
PROJECT_NAME="${VERCEL_PROJECT:-scout-board-console}"
npx --yes vercel link --yes --project "$PROJECT_NAME" --token "$VERCEL_TOKEN" --scope "$VERCEL_TEAM"
printf '%s' "$VERCEL_TOKEN" | npx --yes vercel env add VERCEL_TOKEN production --token "$VERCEL_TOKEN" --scope "$VERCEL_TEAM" --force
printf '%s' "$VERCEL_TEAM" | npx --yes vercel env add VERCEL_TEAM production --token "$VERCEL_TOKEN" --scope "$VERCEL_TEAM" --force
if [ -n "${VERCEL_BOARDS:-${VERCEL_BOARD:-}}" ]; then
  printf '%s' "${VERCEL_BOARDS:-$VERCEL_BOARD}" | npx --yes vercel env add VERCEL_BOARDS production --token "$VERCEL_TOKEN" --scope "$VERCEL_TEAM" --force
fi

# Enable Vercel Authentication (seamless "Log in with Vercel" door) on all deployments including production:
SSO_STATUS=$(curl -s -o /dev/null -w "%{http_code}" -X PATCH \
  "https://api.vercel.com/v9/projects/${PROJECT_NAME}?slug=${VERCEL_TEAM}" \
  -H "Authorization: Bearer ${VERCEL_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"ssoProtection":{"deploymentType":"all"}}')
echo "Vercel SSO protection HTTP status: ${SSO_STATUS}"

npx --yes vercel deploy --prod --yes --token "$VERCEL_TOKEN" --scope "$VERCEL_TEAM"
```
If the user's Vercel plan supports production Vercel Authentication (`HTTP 200`), every visitor is seamlessly gated by Vercel's native login door (only members of `VERCEL_TEAM` can enter). If `SSO_STATUS` is not `200`, also set a generated `CONSOLE_ACCESS_TOKEN` production env var so the built-in Console sign-in door protects the production URL.

### Option B — Run Directly on This VM / Host (e.g. exe.dev `:8000`)
On a Linux VM with systemd (such as exe.dev where HTTPS proxies to `:8000`):
1. Write `~/.config/systemd/user/scout-board-console.service` running `node scripts/dev-server.mjs` with `PORT=8000`, `HOST=0.0.0.0`, and `EnvironmentFile=%h/vercel-board-console/.env` (created with `umask 077`, never echoing the token).
2. Enable and start the service:
   ```bash
   loginctl enable-linger "$USER" 2>/dev/null || true
   systemctl --user daemon-reload
   systemctl --user enable --now scout-board-console.service
   ```

## 5. Check This Machine Into `scout/control`

Pick the target board (`VERCEL_BOARD`, defaulting to `General` or a board the user named) and run one host check-in so this machine registers its `scout-host@1` card in `scout/control`:

```bash
cd "$HOME/vercel-board-console"
node scripts/scout-host-sync.mjs --team "$VERCEL_TEAM" --board "${VERCEL_BOARD:-General}" --once --apply-scout
```

Optionally install a second systemd user service running `--watch` so this machine auto-converges whenever channels are toggled in the Console.

## 6. Verify & Report Back

Run read-only verification checks:

```bash
curl -fsS "http://127.0.0.1:${PORT:-8000}/api/health"
curl -fsS "http://127.0.0.1:${PORT:-8000}/api/boards" | node -e '
  const d = JSON.parse(require("fs").readFileSync(0, "utf8"));
  console.log(JSON.stringify({
    mode: d.mode,
    team: d.team,
    boards: d.boards.map(b => ({ name: b.name, status: b.status, rev: b.manifestRevision, hosts: b.hosts.map(h => h.host) }))
  }, null, 2));
'
```

Report back to the user:
- The live Console URL (`https://<vm>.exe.xyz` or Vercel deployment URL).
- Which boards are connected and which board this machine checked in to.
- Any friction or warnings encountered during setup.
- Never include any secret or token value in the report.
