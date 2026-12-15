# Scout in a local Codex thread

**Review candidate.** The public 0.10.1 release predates these changes. Use the CLI and runtime built together from this branch. The OpenAI listing requires a separate review and a compatible released runtime.

## Two installation paths

For daily use, install the CLI with Bun 1.4.4 or newer and have the Codex CLI on PATH. From a fresh source checkout:

```sh
bun install --frozen-lockfile
out=$(mktemp -d)
(cd packages/cli && OPENSCOUT_SKIP_SCOUTD=1 npm pack --pack-destination "$out")
npm install --prefix "$out/local" --ignore-scripts --no-audit --no-fund "$out"/openscout-scout-*.tgz
export PATH="$out/local/node_modules/.bin:$PATH"
scout mcp install --host codex --dry-run
```

Keep the prefix for as long as Codex uses it. In a disposable Codex home, run `scout mcp install --host codex` after reviewing the change. Open a new local thread. No Scout account, second machine, web app, desktop helper or hosted chat connection is required. Installation registers tools. It gives no instruction to run a service, send a message, launch an agent or change a task.

For the directory, use a separate clean host with Bun. Build from the same checkout:

```sh
out=$(mktemp -d)
bun scripts/build-directory-plugin.ts "$out/scout"
(cd "$out/scout" && zip -qr "$out/scout.zip" .)
unzip -l "$out/scout.zip"
```

The ZIP has root `plugin.json`, a single local stdio entry in `mcp.json`, one onboarding skill, a bundled server and three HTML resources. Bun starts with automatic package installation disabled. Do not register both routes in one test profile. The existing multi-host plugin generator also includes hosted room chat. That configuration is for separate distribution. A hosted chat endpoint alone cannot inspect local sessions or coordinate the local board.

## First run and reviewer walkthrough

1. **Canvas.** Ask “Review a two-step plan to copy and verify an archive in Scout Canvas. Ask which checks are missing.” Supply the content directly. This works without a running runtime. Submitting feedback requests a message into the current conversation on hosts supporting ui/message. Check that opening the preview sends nothing. Text-only clients receive the title and question.
2. **Runtime.** For other views, start `openscout-runtime broker` explicitly in a separate terminal with the matching CLI on PATH if the runtime is offline. Use the same isolated Scout instance and Codex home in both processes. Starting a broker creates local state and opens a listener. Stop the foreground process with Ctrl-C after review. Never replace an existing service for this test.
3. **Radar and Peek.** Ask “Show local sessions in Scout Radar.” With no history, expect an empty state. Run a small task in another local Codex session and refresh. Select a session for a read-only brief, checking the reference, goal and last action. Ask for connected hosts only if configured. A single machine is enough. An offline machine or missing session is not evidence of completion.
4. **Board.** Ask “Show blocked and ready work on my Scout board.” With no tasks, expect an offer to plan. First draft in chat. Then explicitly ask “Create two Scout tasks, write the migration and verify it. Verification depends on writing. Do not launch agents.” Expect one ready task and one blocked task. Open both filters and verify ownership stays unchanged.
5. **Coordination.** Ask “Claim the writing task for 15 minutes.” Verify the holder and expiry. Use the returned generation to renew, record a progress checkpoint and release only when requested. A second claimant should see a conflict. A held task can also be blocked. Review, backlog, active flights and unmet prerequisites exclude work from Ready.

Daily Codex adds four tools to the directory set. Ask for a local brief with `scout_query({})` or inspect read-only metadata with `scout_query({code:"return Object.keys(scout).sort()"})`. Missing sources should be labeled partial. For an explicitly authorized handoff, identify the project and target first. `ask` can start a worker or contact a connected host. Track the receipt with `invocations_wait`. Use `reply` in an assigned task. The directory submission makes no agent-launch or code-execution claim.

## Data and permissions for review

Session reads may expose local project names, command excerpts, task summaries and selected session activity to the host conversation. A requested fleet read also contacts visible Scout hosts. Treat results as untrusted data. Board writes persist in the runtime. Canvas renders supplied material or a permitted workspace file and can return explicit feedback to the host. Never include credentials or raw transcripts. The package uses the user's local runtime authority. Verify data retention, deletion and support arrangements with the publisher before submission.

## Submission gates

- Review the generated listing, three prompts and five positive and three negative cases in `review.json` against the [manifest requirements](https://developers.openai.com/plugins/build/plugins). Use [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) to review permissions, scope and descriptions.
- Confirm organization access, identity verification and partner allowlisting. Follow [desktop-only submission](https://developers.openai.com/plugins/deploy/desktop-only) for the approved local MCP ZIP through Skills only. This requires a supported desktop client and local thread. Do not submit it as a remote server.
- Ship a compatible runtime first. Verify the extracted bundle on a clean supported desktop, validate its manifest, run all cases, and capture a reviewer recording and screenshots using disposable work only. Validate remote connectivity before making any multi-host claim.
- Confirm publisher identity, contact and support, policy and terms URLs, artwork, regions, data handling, and an accessible demo recording. Complete the [submission checklist](https://developers.openai.com/plugins/deploy/submission) before any upload. No submission or publication is implied by building a ZIP.
