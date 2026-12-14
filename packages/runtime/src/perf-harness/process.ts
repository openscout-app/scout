import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// Zero is not a safe override: some service resolvers reject it and use prod defaults.
function ephemeralPort(): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    // Pairing also derives two adjacent ports.
    if (port <= 65533 && (port + 2 < 43100 || port >= 43200)) return String(port);
  }
  throw new Error("Could not allocate a non-production port");
}

export function childEnvironment(root: string, module?: string) {
  const port = ephemeralPort();
  return {
    HOME: root,
    PATH: process.env.PATH,
    TMPDIR: root,
    PERF_ROOT: root,
    PERF_MODULE: module,
    OPENSCOUT_HOME: root,
    OPENSCOUT_CONTROL_HOME: root,
    OPENSCOUT_SUPPORT_DIRECTORY: root,
    OPENSCOUT_PAIRING_HOME: join(root, "pairing"),
    OPENSCOUT_RELAY_HUB: join(root, "relay"),
    OPENSCOUT_INSTANCE: "prod",
    OPENSCOUT_ADVERTISE_SCOPE: "local",
    OPENSCOUT_NODE_ID: "perf",
    OPENSCOUT_BROKER_HOST: "127.0.0.1",
    OPENSCOUT_BROKER_PORT: port,
    OPENSCOUT_BROKER_URL: "http://127.0.0.1:" + port,
    OPENSCOUT_LISTENING_PORT: ephemeralPort(),
    OPENSCOUT_WEB_PORT: ephemeralPort(),
    OPENSCOUT_WEB_TERMINAL_RELAY_PORT: ephemeralPort(),
    OPENSCOUT_PAIRING_PORT: ephemeralPort(),
    OPENSCOUT_JETSTREAM_PORT: ephemeralPort(),
    OPENSCOUT_JETSTREAM_MONITOR_PORT: ephemeralPort(),
    // macOS resolves the user socket directory independently of HOME and TMPDIR.
    OPENSCOUT_SOCKET_DIR: join(root, "run"),
    OPENSCOUT_APP_SOCKET: join(root, "missing-app.sock"),
    OPENSCOUT_BROKER_SOCKET_PATH: join(root, "broker.sock"),
    OPENSCOUT_PROBES_SOCKET: join(root, "missing.sock"),
    OPENSCOUT_MESH_DISCOVERY_INTERVAL_MS: "0",
    OPENSCOUT_ATTRIBUTION_KEY_FILE: join(root, "proof"),
    OPENSCOUT_PARENT_PID: String(process.pid),
  };
}

export function launch(root: string, module?: string) {
  const env = childEnvironment(root, module);
  const url = env.OPENSCOUT_BROKER_URL;
  const key = randomBytes(32).toString("hex");
  writeFileSync(env.OPENSCOUT_ATTRIBUTION_KEY_FILE, key, { mode: 0o600 });
  let memory = { rss: 0, heapUsed: 0 };
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "child.ts")], {
    cwd: root,
    stdout: "ignore",
    stderr: "ignore",
    env,
    ipc(data) {
      memory = data as typeof memory;
    },
  });
  async function sample() {
    let fds: number;
    if (process.platform === "linux") fds = readdirSync("/proc/" + child.pid + "/fd").length;
    else {
      const lsof = Bun.spawn(["lsof", "-nP", "-a", "-p", String(child.pid), "-Ff"], {
        stdout: "pipe",
        stderr: "ignore",
        timeout: 3000,
      });
      fds = (await new Response(lsof.stdout).text()).match(/^f\d+/gm)?.length ?? 0;
      await lsof.exited;
    }
    if (!fds || !memory.rss) throw new Error("Missing child telemetry");
    let db = 0,
      wal = 0;
    for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!/\.(db|sqlite3?)(-wal)?$/.test(name)) continue;
      const bytes = statSync(join(root, name), { throwIfNoEntry: false })?.size ?? 0;
      if (name.endsWith("-wal")) wal += bytes;
      else db += bytes;
    }
    return { ...memory, db, wal, fds };
  }
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  return { url, key, sample, stop, child };
}
export type Server = ReturnType<typeof launch>;
