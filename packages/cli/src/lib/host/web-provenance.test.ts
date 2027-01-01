import { required } from "../shared/errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createHostInventoryDeps, inspectHostInventory, type HostInventory, type HostServiceDefinitionFile } from "./inventory.ts";
import {
  createWebProvenanceDeps,
  readWebServerStatus,
  useWebServer,
  type WebControlRead,
  type WebProvenanceDeps,
  type WebServerChoice,
} from "./web-provenance.ts";

const VARIABLE = "OPENSCOUT_WEB_SERVER_ENTRY";
const NOW = 2_000_000_000_000;
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** A host in a temporary home. The launch agent is JSON, so these run on every platform. */
function fixture(options: { override?: string; config?: unknown } = {}) {
  const home = mkdtempSync(join(tmpdir(), "web-provenance-"));
  homes.push(home);
  const support = join(home, "state");
  const configPath = join(support, "legacy-app-services.json");
  const plist = join(home, "Library", "LaunchAgents", "app.openscout.plist");
  const app = join(home, "Applications", "Scout.app");
  const checkout = join(home, "work", "ui");
  const file = (path: string, text = "export {};\n") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };
  const bundled = file(join(app, "Contents/Resources/scout-web/openscout-web-server.mjs"));
  const source = file(join(checkout, "packages/web/server/index.ts"));
  mkdirSync(join(checkout, ".git"));
  const definition: HostServiceDefinitionFile = {
    label: "app.openscout", programArguments: ["/opt/scout/scoutd", "supervise"],
    environment: { OPENSCOUT_SUPPORT_DIRECTORY: support, OPENSCOUT_INSTANCE: "prod", ...(options.override === undefined ? {} : { [VARIABLE]: options.override }) },
  };
  file(plist, JSON.stringify(definition));
  if (options.config !== undefined) file(configPath, JSON.stringify(options.config));

  const readDefinition = (path: string) => JSON.parse(readFileSync(path, "utf8")) as HostServiceDefinitionFile;
  const control: WebControlRead = { running: true, starting: false, managed: true, webUrl: "http://127.0.0.1:43120", port: 43120, pid: 42 };
  const env: NodeJS.ProcessEnv = { OPENSCOUT_SUPPORT_DIRECTORY: join(home, "shell-state") };
  const deps: WebProvenanceDeps = {
    env,
    host: {
      ...createHostInventoryDeps({ home, env, cwd: null }),
      platform: "darwin",
      now: () => NOW,
      exists: (path) => path.startsWith(`${home}/`) && existsSync(path),
      readBundle: (path) => (path === app ? { bundleId: "app.openscout.desktop", version: "1.0.0", build: "1", executable: "Scout" } : null),
      readServiceDefinition: readDefinition,
      launchdJob: () => ({ loaded: true, pid: 7, state: "running" }),
      processes: () => [
        { pid: 7, ppid: 1, args: "/opt/scout/scoutd supervise", command: "/opt/scout/scoutd", executable: "/opt/scout/scoutd", elapsedSeconds: 3_600 },
        { pid: 42, ppid: 7, args: "scout-web", command: "scout-web", executable: "scout-web", elapsedSeconds: 60 },
      ],
      cli: () => ({ executable: "/opt/scout", realPath: null, version: "1.0.0", commit: null, checkout: false }),
      runtimeHealth: async () => { throw new Error("offline"); },
      ledger: async () => [],
      serviceLabel: "app.openscout",
      serviceDefinitionPath: plist,
      expectedSupportDirectory: support,
      meshBridge: undefined,
      browserCompanion: undefined,
    },
    readRuntime: async () => ({ control, inventory: null }),
    removeLaunchAgentVariable: async (path, name) => {
      const next = readDefinition(path);
      delete next.environment[name];
      writeFileSync(path, JSON.stringify(next));
    },
  };
  /** What the runtime answers when it was launched with (or, for null, without) the override. */
  const runtimeHolds = (held: string | null) => {
    deps.readRuntime = async () => ({
      control,
      inventory: await inspectHostInventory({ ...deps.host, webEntryEnvironment: () => held ?? undefined }) as HostInventory,
    });
  };
  const stopRuntime = () => {
    deps.readRuntime = async () => ({ control: null, inventory: null });
    deps.host.launchdJob = () => ({ loaded: false, pid: null, state: null });
    deps.host.processes = () => [];
  };
  const contents = () => ({
    config: existsSync(configPath) ? readFileSync(configPath, "utf8") : null,
    plist: readFileSync(plist, "utf8"),
    support: existsSync(support) ? readdirSync(support) : null,
  });
  const use = (mode: WebServerChoice["mode"], choice: Partial<WebServerChoice> = {}) =>
    useWebServer(deps, { mode, path: null, cwd: home, dryRun: false, ...choice });
  return { home, support, configPath, plist, app, checkout, bundled, source, file, deps, env, control, runtimeHolds, stopRuntime, contents, readDefinition, use };
}

describe("web server status", () => {
  test("answers with the runtime stopped, and names the command that starts it", async () => {
    const f = fixture();
    f.file(f.configPath, JSON.stringify({ version: 1, web: { entry: f.bundled } }));
    f.stopRuntime();
    expect(await readWebServerStatus(f.deps)).toMatchObject({
      state: "stopped", observedBy: "process-table", pid: null, managed: null,
      provenance: "bundled", entry: f.bundled, config: { path: f.configPath, entry: f.bundled },
      serviceDefinition: { path: f.plist, state: "installed", entry: null }, findings: [],
      next: { command: "scout service start" },
    });
  });

  test("reports an override that disagrees with the file", async () => {
    const f = fixture({ override: "/opt/web/server.mjs" });
    f.file(f.configPath, JSON.stringify({ version: 1, web: { entry: f.bundled } }));
    expect(await readWebServerStatus(f.deps)).toMatchObject({
      state: "running", observedBy: "runtime", url: "http://127.0.0.1:43120", pid: 42, managed: true,
      provenance: "override", entry: "/opt/web/server.mjs", entryKind: "external",
      serviceDefinition: { entry: "/opt/web/server.mjs" }, findings: [{ code: "web.provenance-conflict" }], next: null,
    });
  });

  test("an override the running runtime still holds needs a runtime restart", async () => {
    const f = fixture();
    f.file(f.configPath, JSON.stringify({ version: 1, web: { entry: f.bundled } }));
    f.runtimeHolds(f.source);
    const { next } = await readWebServerStatus(f.deps);
    expect(next?.command).toBe("scout service restart");
    expect(next?.reason).toContain(f.source);
    f.runtimeHolds(f.bundled);
    expect((await readWebServerStatus(f.deps)).next).toBeNull();
  });

  test("an earlier runtime that cannot report its override is restarted once its definition changes", async () => {
    const f = fixture({ override: "/work/old/server.ts" });
    expect((await f.use("bundled")).next?.command).toBe("scout service restart");
    // The runtime started at NOW - 1h, and has not restarted since the edit.
    utimesSync(f.plist, NOW / 1_000 - 10, NOW / 1_000 - 10);
    expect((await f.use("bundled")).next?.command).toBe("scout service restart");
    expect((await readWebServerStatus(f.deps)).next?.command).toBe("scout service restart");
    utimesSync(f.plist, NOW / 1_000 - 7_200, NOW / 1_000 - 7_200);
    expect((await readWebServerStatus(f.deps)).next).toBeNull();
  });

  test("a web server older than the file needs a web server restart", async () => {
    const f = fixture();
    f.file(f.configPath, JSON.stringify({ version: 1, web: { entry: f.bundled } }));
    f.runtimeHolds(null);
    // The web process started at NOW - 60s.
    utimesSync(f.configPath, NOW / 1_000 - 10, NOW / 1_000 - 10);
    expect((await readWebServerStatus(f.deps)).next?.command).toBe("scout server restart");
    utimesSync(f.configPath, NOW / 1_000 - 90, NOW / 1_000 - 90);
    expect((await readWebServerStatus(f.deps)).next).toBeNull();
  });

  test("a runtime with no service definition is described by its own environment", async () => {
    const f = fixture();
    rmSync(f.plist);
    f.runtimeHolds(f.source);
    expect(await readWebServerStatus(f.deps)).toMatchObject({ provenance: "override", entry: f.source, next: null });
    const { next } = await f.use("bundled");
    expect(next).toMatchObject({ command: null });
    expect(next?.reason).toContain("Launch the runtime again without the variable.");
  });
});

describe("choosing the web server", () => {
  test("bundled updates the file, removes only the override, and is idempotent", async () => {
    const f = fixture({ override: "/work/old/server.ts" });
    f.file(f.configPath, JSON.stringify({ version: 1, web: { entry: "/work/old/server.mjs", staticRoot: "/work/old/client" }, scoutbot: { enabled: false } }));
    const before = f.readDefinition(f.plist);

    const result = await f.use("bundled");
    expect(result).toMatchObject({
      changed: true, dryRun: false,
      before: { provenance: "override", entry: "/work/old/server.ts" }, after: { provenance: "bundled", entry: f.bundled },
      config: { path: f.configPath, changed: true, before: "/work/old/server.mjs", after: f.bundled },
      serviceDefinition: { path: f.plist, variable: VARIABLE, before: "/work/old/server.ts", after: null },
      // Restarting only the web server would start the override again.
      next: { command: "scout service restart" },
    });
    expect(JSON.parse(readFileSync(f.configPath, "utf8"))).toEqual({ version: 1, web: { entry: f.bundled }, scoutbot: { enabled: false } });
    const { [VARIABLE]: _removed, ...environment } = before.environment;
    expect(environment.OPENSCOUT_SUPPORT_DIRECTORY).toBe(f.support);
    expect(f.readDefinition(f.plist)).toEqual({ ...before, environment });

    const settled = f.contents();
    f.runtimeHolds("/work/old/server.ts");
    // The runtime has not restarted, so the step is still owed.
    expect(await f.use("bundled")).toMatchObject({ changed: false, serviceDefinition: null, next: { command: "scout service restart" } });
    expect(f.contents()).toEqual(settled);
  });

  test("a dry run reports the same change and writes nothing", async () => {
    for (const config of [undefined, { version: 1, web: { entry: "/work/old/server.mjs" } }]) {
      const f = fixture({ override: "/work/old/server.ts", config });
      const before = f.contents();
      const planned = await f.use("bundled", { dryRun: true });
      expect(f.contents()).toEqual(before);
      expect(await f.use("bundled")).toEqual({ ...planned, dryRun: false });
      expect(f.contents()).not.toEqual(before);
    }
  });

  test("an override that already names the server is removed without a restart", async () => {
    const f = fixture();
    const g = f.readDefinition(f.plist);
    writeFileSync(f.plist, JSON.stringify({ ...g, environment: { ...g.environment, [VARIABLE]: f.bundled } }));
    expect(await f.use("bundled")).toMatchObject({ changed: true, serviceDefinition: { before: f.bundled }, next: null });
    expect(f.readDefinition(f.plist)).toEqual(g);
  });

  test("checkout finds the server above the working directory, a build before source", async () => {
    const f = fixture();
    const cwd = join(f.checkout, "packages/web/client/deep");
    mkdirSync(cwd, { recursive: true });
    expect(await f.use("checkout", { cwd })).toMatchObject({ after: { provenance: "checkout", entry: f.source }, next: { command: "scout server restart" } });
    const build = f.file(join(f.checkout, "packages/web/dist/openscout-web-server.mjs"));
    expect((await f.use("checkout", { cwd })).after.entry).toBe(build);
    expect((await f.use("checkout", { path: "work/ui" })).after.entry).toBe(build);
    expect((await f.use("checkout", { path: "work/ui/packages/web/server/index.ts" })).after.entry).toBe(f.source);
    expect((await f.use("bundled", { path: "Applications/Scout.app" })).after.entry).toBe(f.bundled);
  });

  test("the next step names the instance and drops a variable the shell would write back", async () => {
    const f = fixture({ override: "/work/old/server.ts" });
    f.env.OPENSCOUT_INSTANCE = "dev";
    f.env[VARIABLE] = "/work/old/server.ts";
    expect((await f.use("bundled")).next?.command).toBe(`env -u ${VARIABLE} scout --instance dev service restart`);
    f.runtimeHolds(null);
    expect((await f.use("checkout", { path: f.checkout })).next?.command).toBe("scout --instance dev server restart");
  });

  test("refusals write nothing and say what to do", async () => {
    const f = fixture({ override: "/work/old/server.ts" });
    const before = f.contents();
    const empty = join(f.home, "empty");
    mkdirSync(empty);
    await expect(f.use("checkout", { cwd: empty })).rejects.toThrow("pass --path <directory or server file>");
    await expect(f.use("checkout", { path: "empty" })).rejects.toThrow("has no web server");
    await expect(f.use("checkout", { path: "gone" })).rejects.toThrow("does not exist");
    await expect(f.use("checkout", { path: f.bundled })).rejects.toThrow("scout server use bundled --path");
    await expect(f.use("bundled", { path: f.source })).rejects.toThrow("scout server use checkout --path");
    chmodSync(f.source, 0o666);
    await expect(f.use("checkout", { path: f.source })).rejects.toThrow("anyone on this machine can write");

    const { readServiceDefinition } = f.deps.host;
    f.deps.host.readServiceDefinition = () => null;
    await expect(f.use("bundled")).rejects.toThrow("Cannot read the runtime's service definition");
    f.deps.host.readServiceDefinition = async (path) => ({ ...required((await readServiceDefinition(path)), "await"), label: "com.example.other" });
    await expect(f.use("bundled")).rejects.toThrow("is not the app.openscout launch agent");
    f.deps.host.readServiceDefinition = readServiceDefinition;
    f.deps.host.platform = "linux";
    await expect(f.use("bundled", { path: f.app })).rejects.toThrow("Remove that line, reload the unit");
    f.deps.host.platform = "darwin";

    rmSync(f.bundled);
    await expect(f.use("bundled")).rejects.toThrow("scout desktop update");
    f.deps.host.readBundle = () => null;
    rmSync(f.app, { recursive: true });
    await expect(f.use("bundled")).rejects.toThrow("scout desktop install");
    expect(f.contents()).toEqual(before);
  });

  test("a launch agent edit that fails or changes anything else is reported", async () => {
    for (const edit of [
      async () => { throw new Error("read-only volume"); },
      async (path: string) => { writeFileSync(path, JSON.stringify({ label: "app.openscout", programArguments: [], environment: {} })); },
    ]) {
      const f = fixture({ override: "/work/old/server.ts" });
      f.deps.removeLaunchAgentVariable = edit;
      await expect(f.use("bundled")).rejects.toThrow("may still win");
      expect(JSON.parse(readFileSync(f.configPath, "utf8")).web.entry).toBe(f.bundled);
    }
  });

  test.skipIf(process.platform !== "darwin")("the real launch agent edit removes one variable from an XML plist", async () => {
    const f = fixture();
    const plist = f.file(join(f.home, "real.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>app.openscout</string>
<key>ProgramArguments</key><array><string>/opt/scout/scoutd</string><string>supervise</string></array>
<key>EnvironmentVariables</key><dict><key>OPENSCOUT_SUPPORT_DIRECTORY</key><string>/state &amp; more</string>
<key>${VARIABLE}</key><string>/old.ts</string></dict><key>RunAtLoad</key><true/></dict></plist>`);
    const real = createWebProvenanceDeps(f.env);
    await real.removeLaunchAgentVariable(plist, VARIABLE);
    expect(await real.host.readServiceDefinition(plist)).toEqual({
      label: "app.openscout", programArguments: ["/opt/scout/scoutd", "supervise"], environment: { OPENSCOUT_SUPPORT_DIRECTORY: "/state & more" },
    });
    expect(readFileSync(plist, "utf8")).toContain("<key>RunAtLoad</key>");
    expect(statSync(plist).mode & 0o777).toBe(0o600);
    // Real processes: a loaded host can take seconds to start one.
  }, 20_000);
});
