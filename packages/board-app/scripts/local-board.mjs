/**
 * A real @vercel/board served over HTTP on 127.0.0.1, for the E2E test and the dry-run demo.
 *
 * It is the board's own code: `board({ backend: local(...) })` and its `fetch` handler at
 * /api/board, as `vb serve` mounts it. Callers reach it the way any agent does, with
 * `board()` + BOARD_URL + BOARD_TOKEN (lib/adapter.mjs "url" mode).
 *
 * Who a request is: the bearer token names a person, `local:user:<token>` with handle <token>.
 * Agents write as profiles of that person (VB_PROFILE=worker-a -> local:user:ops+worker-a), so one
 * token gives a whole crew, each with its own claims. Never expose this beyond localhost.
 */
import { createServer } from "node:http";
import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";

const TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export async function startLocalBoard({ port = 0, dir, memory = !dir, host = "127.0.0.1" } = {}) {
  let team = null;
  const backend = local(memory ? { memory: true } : { dir });
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const request = new Request(`http://${host}:${server.address().port}${req.url}`, {
        method: req.method,
        headers: Object.entries(req.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, String(v)]])),
        body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
      });
      const out = await team.fetch(request);
      const headers = {};
      out.headers.forEach((v, k) => (headers[k] = v));
      res.writeHead(out.status, headers);
      if (out.body) {
        // SSE and long polls stream; everything else is small.
        for await (const chunk of out.body) res.write(chunk);
      }
      res.end();
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "dev_server", message: e?.message || String(e) } }));
    }
  });
  await new Promise((r) => server.listen(port, host, r));
  const url = `http://${host}:${server.address().port}/api/board`;
  team = board({
    backend,
    url,
    authenticate: (request) => {
      const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim().toLowerCase();
      return TOKEN.test(token) ? { id: `local:user:${token}`, kind: "person", handle: token } : null;
    },
  });
  return {
    url,
    /** The board's own handle (writes as board:client): for seeding. */
    team,
    async close() {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      await backend.close?.();
    },
  };
}
