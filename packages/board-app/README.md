# Board MCP App

Scout serves the Vercel Board MCP App over local stdio. Start it with
`scout mcp --profile board` (or add `board` to a comma-separated profile).
The default profile and hosted MCP catalog are unchanged.

`show_board_inline` opens an inline card and `view_board` opens a pane in hosts
that support it. Both use `ui://vb/board`. Use `vb_task_list` and the other
`vb_task_*` tools to work with Board tasks. Writes go to Vercel Board through
its SDK, not to Scout's runtime or database.

Set `BOARD_URL` and, if required, `BOARD_TOKEN` for a specific board. Use
`VERCEL_TEAM` and optionally `BOARD_NAME` for a Vercel team board. Without
configuration, the app connects to a local `vb serve` on port 4100. To try an
isolated board, set `VB_MEMORY=1 VB_SEED=demo` and give `VB_CLAIMS_FILE` a
temporary location. Claims are stored locally so lease actions can resume
after restart.

Build with `bun run --cwd packages/board-app build`. Run the Node test suite with
`bun run --cwd packages/board-app test`. The CLI build bundles the backend and
stages the self-contained HTML; neither needs a separate board-app install.

Source moved from the MIT-licensed vb-board snapshot at
`6f8f3b00ad53232d32dcb142e5355d2316fc2e2d`. See [LICENSE](LICENSE) and the
[font notices](src/assets/FONTS.md). No plugin packaging or external checkout
is needed.
