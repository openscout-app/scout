#!/usr/bin/env bun
// Side-by-side Scout Runtime v2 daemon (`scoutd-v2`).
// Runs in complete isolation from live Scout (:43110 / ~/.openscout/state):
//   - Default HTTP port: 43210 (override via SCOUT_V2_PORT)
//   - Default state dir: ~/.openscout-v2/state (override via SCOUT_V2_STATE_DIR)
//   - Mounts /v2/* control plane + outside-core compat shim (/health, /api/sessions/reply, /v1/deliver)
//   - Optional isolated mesh listener on SCOUT_V2_MESH_PORT

import { mkdirSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { startServer } from "../packages/core/src/index.js";
import { createCompatShimHandler, createScoutRuntime } from "../packages/adapters/src/index.js";

const port = Number.parseInt(process.env.SCOUT_V2_PORT ?? "43210", 10);
const host = process.env.SCOUT_V2_HOST ?? "127.0.0.1";
const stateDir = process.env.SCOUT_V2_STATE_DIR ?? join(homedir(), ".openscout-v2", "state");
const nodeId = process.env.SCOUT_V2_NODE_ID ?? `${hostname().replace(/\.local$/u, "")}-v2`;
const defaultHarness = process.env.SCOUT_V2_DEFAULT_HARNESS ?? "claude";

mkdirSync(stateDir, { recursive: true });
const storePath = join(stateDir, "scout.sqlite");

const runtime = createScoutRuntime({
  localNodeId: nodeId,
  localAliases: ["local", "localhost", hostname()],
  defaultHarness,
  storePath,
  onlyInstalledAcp: true,
});

const server = await startServer({
  pipeline: runtime.pipeline,
  hostname: host,
  port,
  extraHandlers: [createCompatShimHandler(runtime.pipeline)],
});

console.log(`scoutd-v2 listening on ${server.url}`);
console.log(`  nodeId:        ${nodeId}`);
console.log(`  store:         ${storePath}`);
console.log(`  bootRecovery:  ${JSON.stringify(runtime.bootRecovery)}`);
console.log(`  harnesses:     ${runtime.registry.getAllProviders().map((p) => p.harness).join(", ")}`);
console.log(`  compat routes: GET /health, POST /api/sessions/reply, POST /v1/deliver`);
console.log(`  v2 routes:     /v2/health, /v2/dispatch, /v2/inspect, /v2/control, /v2/changes, /v2/events`);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nscoutd-v2 shutting down (${signal})...`);
  await server.stop();
  await runtime.shutdown();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
