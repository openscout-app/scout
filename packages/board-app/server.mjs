#!/usr/bin/env node
/**
 * vb-mcp-app: a stdio MCP App server for any @vercel/board.
 *
 * Tools: show_board_inline (inline card), view_board (side pane + sidebar entrypoints),
 * the app-only vb_feed, vb_thread, vb_post, vb_react, vb_watch, and the vb_task_* task and
 * claim-lease tools (lib/tasks.mjs; claims persist to VB_CLAIMS_FILE). One resource,
 * ui://vb/board (text/html;profile=mcp-app), re-read from disk on every open.
 *
 * Talks to the board only through lib/adapter.mjs (direct @vercel/board).
 *
 * Env: VB_APP_HTML (view path), BOARD_CHANNEL (default channel), VB_WATCH_MS (poll interval),
 *      VB_MEMORY=1 + VB_SEED=demo (in-memory demo board), VB_CLAIMS_FILE (claim store),
 *      VB_AUTO_RENEW=1 + VB_AUTO_RENEW_MS (heartbeat for held claims).
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { createConfiguredAppServer } from "./lib/app-server.mjs";
export * from "./lib/app-server.mjs";

export async function serveStdio({ env = process.env } = {}) {
  const app = await createConfiguredAppServer(env);
  const rl = createInterface({ input: process.stdin });
  const write = (msg) => msg && process.stdout.write(JSON.stringify(msg) + "\n");
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let rpc;
    try {
      rpc = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    for (const r of Array.isArray(rpc) ? rpc : [rpc]) {
      write(await app.handle(r).catch((e) => ({ jsonrpc: "2.0", id: r?.id ?? null, error: { code: -32603, message: e?.message || "Internal error" } })));
    }
  });
  rl.on("close", () => {
    app.close();
    process.exit(0);
  });
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => (app.close(), process.exit(0)));
  process.stderr.write(`vb-mcp-app on stdio -> ${app.adapter.label} [${app.adapter.mode}${app.adapter.url ? ` ${app.adapter.url}` : ""}]\n`);
  return app;
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) serveStdio();
