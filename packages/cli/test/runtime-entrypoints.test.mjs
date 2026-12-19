import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getOpenScoutRepoRoot, REFLECT_METADATA_BANNER } from "../../../scripts/bundle-core.mjs";
import { bundleRuntimeEntrypoints } from "../scripts/runtime-entrypoints.mjs";

test("installed runtime bundles emit Spine-native entrypoints and preserve migrated and live records across restart", () => {
  const repo = getOpenScoutRepoRoot();
  const root = mkdtempSync(join(repo, "packages/cli/node_modules/.runtime-bundle-test-"));
  const runtime = join(root, "dist/runtime");
  const runnerSource = join(root, "smoke.ts");
  const runner = join(runtime, "smoke.mjs");
  try {
    assert.equal(bundleRuntimeEntrypoints(repo, runtime), true);
    assert.equal(existsSync(join(runtime, "broker-daemon.mjs")), true);
    // Exercise the installed launcher through the same command scout-base uses.
    // A deliberately invalid port reaches the daemon without opening a socket.
    for (const name of ["openscout-runtime.mjs", "bun-preflight.mjs"]) {
      cpSync(join(repo, "packages/cli/bin", name), join(root, "bin", name));
    }
    const listener = spawnSync("bun", ["run", join(root, "bin/openscout-runtime.mjs"), "listening"], {
      cwd: root, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, HOME: root, OPENSCOUT_HOME: join(root, "home"), OPENSCOUT_LISTENING_PORT: "0" },
    });
    assert.equal(listener.status, 1, listener.stderr);
    assert.match(listener.stderr, /Invalid listening port/);
    assert.equal(existsSync(join(runtime, "vercel-board-worker.mjs")), false);
    assert.equal(existsSync(join(runtime, "sqlite-projection-worker-entry.js")), false);
    assert.equal(existsSync(join(runtime, "sqlite-projection-worker-entry.ts")), false);
    cpSync(join(repo, "packages/runtime/drizzle"), join(root, "dist/drizzle"), { recursive: true });
    const sourceImport = (name) => JSON.stringify(join(repo, "packages/runtime/src", name));
    writeFileSync(runnerSource, `
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSpineDaemonBridge } from ${sourceImport("spine/daemon-bridge.ts")};
import { SpineBrokerStore } from ${sourceImport("spine-broker-store.ts")};
import { SQLiteControlPlaneStore } from ${sourceImport("sqlite-store.ts")};
import { resolveVercelBoardWorkerScript } from ${sourceImport("vercel-board/worker.ts")};
assert.throws(
  () => resolveVercelBoardWorkerScript(),
  /optional Vercel Board worker is not installed in core Scout/,
);
const control = process.argv[2];
mkdirSync(control, { recursive: true });
const journalPath = join(control, "broker-journal.jsonl");
const dbPath = join(control, "control-plane.sqlite");
const message = id => ({kind: "message.record", message: {
  id, actorId: "actor", conversationId: "conversation", originNodeId: "node",
  createdAt: 1700000000000, body: "body-" + id, visibility: "workspace",
  class: "agent", policy: "durable", metadata: { context: ["preserved"] },
}});
writeFileSync(journalPath, [
  JSON.stringify({kind: "node.upsert", node: {id: "node", name: "Node", meshId: "mesh", advertiseScope: "local", registeredAt: 1}}),
  JSON.stringify({kind: "actor.upsert", actor: {id: "actor", kind: "agent", displayName: "Actor", createdAt: 1700000000000, metadata: {}}}),
  JSON.stringify({kind: "conversation.upsert", conversation: {id: "conversation", kind: "channel", title: "Conversation", visibility: "workspace", shareMode: "local", authorityNodeId: "node", participantIds: ["actor"], createdAt: 1700000000000, metadata: {}}}),
  JSON.stringify(message("startup")),
].join("\\n") + "\\n", "utf8");
let bridge;
let aux;
try {
  aux = new SQLiteControlPlaneStore(dbPath, { auxOnly: true });
  bridge = await createSpineDaemonBridge({ controlHome: control, journalPath, nodeId: "node", auxStore: aux, endpointGcIntervalMs: 0 });
  assert.equal(bridge.migration.migrated, true);
  assert.equal(existsSync(journalPath), false);
  assert.equal(existsSync(journalPath + ".migrated"), true);
  const store = new SpineBrokerStore({ kernel: bridge.kernel, aux });
  assert.equal(store.getMessage("startup")?.body, "body-startup");
  await store.commitEntries(message("suffix"));
  assert.equal(store.getMessage("suffix")?.body, "body-suffix");
  bridge.close();
  aux.close();
  aux = new SQLiteControlPlaneStore(dbPath, { auxOnly: true });
  bridge = await createSpineDaemonBridge({ controlHome: control, journalPath, nodeId: "node", auxStore: aux, endpointGcIntervalMs: 0 });
  assert.equal(bridge.migration.attempted, false);
  const restored = new SpineBrokerStore({ kernel: bridge.kernel, aux }).readMessages(["startup", "suffix"]);
  assert.deepEqual([...restored.keys()].sort(), ["startup", "suffix"]);
  console.log(JSON.stringify({ready: true, startup: true, suffix: true, restart: true}));
} finally {
  bridge?.close();
  aux?.close();
}
`);
    const build = spawnSync("bun", ["build", runnerSource, "--target=bun", "--format=esm", "--outfile", runner, REFLECT_METADATA_BANNER], {
      cwd: repo, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(build.status, 0, build.stderr || build.error?.message);
    rmSync(runnerSource);
    const run = spawnSync("bun", [runner, join(root, "control")], {
      cwd: root, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, OPENSCOUT_CONTROL_HOME: join(root, "control"), OPENSCOUT_SUPPORT_DIRECTORY: join(root, "support") },
    });
    assert.equal(run.status, 0, run.stderr || run.error?.message);
    assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)), { ready: true, startup: true, suffix: true, restart: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
