/** A Spine store served over the routes the bridge reads. Shared by the roster test and `compare-mobile-roster.ts`. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CoordinationReads } from "../../runtime/src/coordination/http.ts";
import { createSpineHttpHandler } from "../../runtime/src/spine/http.ts";
import { openSpineKernel } from "../../runtime/src/spine/index.ts";
import { SpinePeerMirror } from "../../runtime/src/spine/peer-mirror.ts";
import { SQLiteControlPlaneStore } from "../../runtime/src/sqlite-store.ts";
import { invalidateScoutBrokerContextCache } from "../src/core/broker/service.ts";

const ENVIRONMENT = ["OPENSCOUT_BROKER_PORT", "OPENSCOUT_BROKER_URL", "OPENSCOUT_BROKER_INTERNAL_URL", "OPENSCOUT_BROKER_SOCKET_PATH",
  // An agent's own shell sets these, and the client then refuses any other endpoint.
  "OPENSCOUT_MANAGED_AGENT", "OPENSCOUT_CLIENT_INSTANCE", "OPENSCOUT_REPLY_CONTEXT_FILE",
  // Whoever runs this has a Scout of their own. Its settings and project list must not be read or written.
  "OPENSCOUT_SUPPORT_DIRECTORY", "OPENSCOUT_CONTROL_HOME", "OPENSCOUT_HOME", "HOME"] as const;
const ROSTER = "/v1/coordination/agents";

export function openSpineHost(options: { dir?: string; nodeId?: string } = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "scout-spine-host-"));
  const store = new SQLiteControlPlaneStore(join(dir, "aux.sqlite"), { auxOnly: true });
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: options.nodeId ?? "local" });
  const reads = new CoordinationReads({ reader: kernel.reader, mirror: new SpinePeerMirror(kernel.writer),
    db: store.writerDb, peers: () => new Set(), approvals: () => [], operator: "operator" });
  const spine = createSpineHttpHandler({ reader: kernel.reader, writer: kernel.writer });
  const seen = { paths: [] as string[], bytes: 0 };
  /** Answer a request in place of the runtime, or leave it alone. */
  const state: { intercept?: (url: URL) => Response | undefined } = {};
  // A real comparison can contain private records. Only serve them on a socket
  // inside the private scratch directory. No TCP listener or live fallback.
  const socket = join(dir, "r.sock");
  const origin = "http://127.0.0.1:1";
  const server = Bun.serve({ unix: socket, async fetch(request) {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const url = new URL(request.url);
    seen.paths.push(url.pathname);
    const intercepted = state.intercept?.(url);
    if (intercepted) return intercepted;
    if (!url.pathname.startsWith("/v1/coordination/")) {
      const response = await spine(request);
      const body = await response.arrayBuffer();
      seen.bytes += body.byteLength;
      return new Response(body, { status: response.status });
    }
    let status = 0, body = "";
    reads.handle({ headers: {}, transportContext: { transport: "loopback", operator: true } } as never,
      { writeHead(code: number) { status = code; }, end(text: string) { body = text; } } as never, url);
    seen.bytes += Buffer.byteLength(body);
    return new Response(body, { status });
  } });
  const saved = ENVIRONMENT.map((key) => process.env[key]);
  // Nothing below may fall back to an inherited value.
  for (const key of ENVIRONMENT) delete process.env[key];
  process.env.OPENSCOUT_BROKER_URL = process.env.OPENSCOUT_BROKER_INTERNAL_URL = origin;
  process.env.OPENSCOUT_BROKER_PORT = "1";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = socket;
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(dir, "support");
  process.env.OPENSCOUT_CONTROL_HOME = join(dir, "control");
  process.env.OPENSCOUT_HOME = join(dir, "openscout");
  process.env.HOME = join(dir, "home");
  const forget = () => invalidateScoutBrokerContextCache(origin);
  return {
    kernel, seen, state, forget, origin,
    /** Answer as a runtime from before the roster read. */
    withoutRoster: () => { state.intercept = (url) => url.pathname === ROSTER ? Response.json({ error: "not_found" }, { status: 404 }) : undefined; },
    close() {
      forget();
      server.stop(true);
      kernel.close();
      store.close();
      ENVIRONMENT.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
