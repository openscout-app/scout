#!/usr/bin/env node
/**
 * Local standalone server for `@openscout/vercel-board-console`.
 *
 * Serves `public/` and routes `/api/*` through the exact same handlers used by
 * Vercel Serverless Functions (`api/*.mjs`). Runs with zero credentials using
 * real `@vercel/board/backend-local`, or connects to live Vercel Boards when
 * `VERCEL_TOKEN` and `VERCEL_TEAM` are set in the environment.
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import authHandler from "../api/auth.js";
import healthHandler from "../api/health.js";
import boardsHandler from "../api/boards.js";
import channelsHandler from "../api/channels.js";
import defaultsHandler from "../api/defaults.js";
import hostsHandler from "../api/hosts.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--team" && process.argv[i + 1]) process.env.VERCEL_TEAM = process.argv[++i];
  else if (process.argv[i] === "--boards" && process.argv[i + 1]) process.env.VERCEL_BOARDS = process.argv[++i];
  else if (process.argv[i] === "--port" && process.argv[i + 1]) process.env.PORT = process.argv[++i];
}
const PORT = Number(process.env.PORT ?? 43220);
const HOST = process.env.HOST ?? "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

const API_ROUTES = new Map([
  ["/api/auth", authHandler],
  ["/api/health", healthHandler],
  ["/api/boards", boardsHandler],
  ["/api/channels", channelsHandler],
  ["/api/defaults", defaultsHandler],
  ["/api/hosts", hostsHandler],
]);

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const api = API_ROUTES.get(url.pathname);
  if (api) {
    await api(req, res);
    return;
  }

  const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
  const safePath = normalize(reqPath).replace(/^(\.\.[/\\])+/, "");
  const fullPath = join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const content = await readFile(fullPath);
    res.writeHead(200, {
      "content-type": MIME[extname(fullPath)] || "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(content);
  } catch {
    const html = await readFile(join(PUBLIC_DIR, "index.html"));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
  }
});

server.listen(PORT, HOST, () => {
  const mode = (process.env.VERCEL_TOKEN || process.env.VERCEL_BOARD_TOKEN) && process.env.VERCEL_TEAM
    ? `vercel (${process.env.VERCEL_TEAM})`
    : process.env.BOARD_URL
      ? `url (${process.env.BOARD_URL})`
      : process.env.BOARD_DATA_DIR
        ? `local sqlite (${process.env.BOARD_DATA_DIR})`
        : "local @vercel/board (in-memory)";
  console.log(`Scout Vercel Board Console listening on http://${HOST}:${PORT} [${mode}]`);
});
