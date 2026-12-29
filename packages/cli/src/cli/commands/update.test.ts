import { runInstallCommand } from "./install.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { createHostInventoryDeps, inspectHostInventory } from "../../lib/host/inventory.ts";

import { createScoutCommandContext, type ScoutCommandContext } from "../context.ts";
import {
  npmRegistryUrl,
  parseUpdateArgs,
  resolveNpmPackageVersion,
  runUpdateCommand,
  SCOUT_UPDATE_RECEIPT_SCHEMA,
  UPDATE_AVAILABLE_EXIT_CODE,
  verifyPostRestartContinuity,
  type ScoutUpdateReceipt,
} from "./update.ts";

afterEach(() => {
  process.exitCode = 0;
});

function harness() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const context: ScoutCommandContext = createScoutCommandContext({
    cwd: "/tmp/openscout",
    env: {},
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    outputMode: "plain",
    isTty: false,
  });
  return { context, stdout, stderr, text: () => stdout.join("\n") };
}

/**
 * A host with the package at 0.2.100 under bun's global layout, no runtime
 * service, and an npm registry whose latest is 0.2.101. Every command and
 * fetch is recorded.
 */
function localHost(input: { failBun?: boolean; registry?: Record<string, unknown> } = {}) {
  const home = "/h";
  const pkg = "/h/.bun/install/global/node_modules/@openscout/scout";
  const files = new Map<string, string>([
    [`${pkg}/package.json`, JSON.stringify({ name: "@openscout/scout", version: "0.2.100", bin: { scout: "./bin/scout" } })],
    ["/h/.bun/bin/bun", ""],
  ]);
  const commands: string[] = [];
  const fetched: string[] = [];
  const registry = input.registry ?? { "dist-tags": { latest: "0.2.101" }, versions: { "0.2.100": {}, "0.2.101": {} } };
  const local = {
    platform: "darwin" as const,
    fetch: async (url: string) => {
      fetched.push(String(url));
      return new Response(JSON.stringify(registry), { status: 200 });
    },
    all: {
      env: {},
      home,
      readFile: (path: string) => files.get(path) ?? null,
      exists: (path: string) => files.has(path),
      realPath: (path: string) => path === "/h/.bun/bin/scout" && files.has(path)
        ? `${pkg}/bin/scout` : files.has(path) || path.startsWith(pkg) ? path : null,
      isLink: () => false,
      link: () => {},
      copyFile: () => {},
      mkdir: () => {},
      run: (command: string, args: readonly string[]) => {
        commands.push(`${command} ${args.join(" ")}`);
        if (args[0] === "add") {
          if (input.failBun) return { status: 1, stdout: "", stderr: "network down" };
          const version = args[2]!.split("@").at(-1)!;
          files.set(`${pkg}/package.json`, JSON.stringify({ name: "@openscout/scout", version, bin: { scout: "./bin/scout" } }));
          files.set(`/h/.bun/bin/scout`, "");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (command === "/usr/bin/plutil") return { status: 1, stdout: "", stderr: "no service" };
        return { status: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}` };
      },
    },
  };
  return { local, commands, fetched };
}

describe("scout update — npm only", () => {
  test("installs the latest npm version with bun and touches no app or web app", async () => {
    const { context, text } = harness();
    const host = localHost();
    await runUpdateCommand(context, [], host.local);

    expect(host.fetched).toEqual(["https://registry.npmjs.org/@openscout%2fscout"]);
    expect(host.commands).toContain("/h/.bun/bin/bun add -g @openscout/scout@0.2.101");
    expect(host.commands.some((line) => /hdiutil|ditto|spctl|\.dmg| web | app /.test(line))).toBe(false);
    expect(text()).toContain("Scout 0.2.101");
    expect(text()).not.toMatch(/^\s+(App|Web app) /m);
  });

  test("--version installs that npm version, with or without the v", async () => {
    for (const version of ["0.2.100", "v0.2.100"]) {
      const { context } = harness();
      const host = localHost();
      await runUpdateCommand(context, ["--force", "--version", version], host.local);
      expect(host.commands).toContain("/h/.bun/bin/bun add -g @openscout/scout@0.2.100");
    }
  });

  test("a version npm does not have is refused before anything installs", async () => {
    const { context } = harness();
    const host = localHost();
    await expect(runUpdateCommand(context, ["--version", "9.9.9"], host.local))
      .rejects.toThrow("@openscout/scout 9.9.9 is not published on npm");
    expect(host.commands).toEqual([]);
  });

  for (const flag of ["--check", "--dry-run", "-n"]) {
    test(`${flag} reads and installs nothing, and exits ${UPDATE_AVAILABLE_EXIT_CODE} when an update is available`, async () => {
      const { context, text } = harness();
      const host = localHost();
      await runUpdateCommand(context, [flag], host.local);
      expect(host.commands.some((line) => line.includes(" add -g "))).toBe(false);
      expect(text()).toContain("(check only)");
      expect(text()).not.toMatch(/^\s+(App|Web app) /m);
      expect(process.exitCode).toBe(UPDATE_AVAILABLE_EXIT_CODE);
    });
  }

  test("--check exits 0 when already on the target version (with or without v prefix)", async () => {
    for (const version of ["0.2.100", "v0.2.100"]) {
      process.exitCode = 0;
      const { context, text } = harness();
      const host = localHost();
      await runUpdateCommand(context, ["--check", "--version", version], host.local);
      expect(process.exitCode).toBe(0);
      expect(text()).toContain("current");
    }
  });

  test("a failed bun install fails the command", async () => {
    const { context } = harness();
    const host = localHost({ failBun: true });
    await expect(runUpdateCommand(context, [], host.local)).rejects.toThrow("did not reach 0.2.101");
  });

  for (const args of [["--help"], ["--check", "--help"], ["-h"]]) {
    test(`prints help for ${args.join(" ")} without touching the host`, async () => {
      const { context, text } = harness();
      const host = localHost();
      await runUpdateCommand(context, args, host.local);
      expect(host.commands).toEqual([]);
      expect(host.fetched).toEqual([]);
      expect(text()).toContain("Usage: scout update [options]");
      expect(text()).toContain("npm package");
      expect(text()).toContain("scout desktop update");
      expect(text()).toContain("Exit codes (--check):");
    });
  }
});

describe("npm registry lookup", () => {
  test("uses npm_config_registry when set", () => {
    expect(npmRegistryUrl({})).toBe("https://registry.npmjs.org");
    expect(npmRegistryUrl({ npm_config_registry: "https://npm.example/" })).toBe("https://npm.example");
  });

  test("reports an unreachable registry or a bad answer", async () => {
    await expect(resolveNpmPackageVersion(null, { env: {}, fetch: async () => { throw new Error("offline"); } }))
      .rejects.toThrow("could not reach the npm registry");
    await expect(resolveNpmPackageVersion(null, { env: {}, fetch: async () => new Response("", { status: 503 }) }))
      .rejects.toThrow("HTTP 503");
    await expect(resolveNpmPackageVersion(null, { env: {}, fetch: async () => new Response("{}", { status: 200 }) }))
      .rejects.toThrow("no latest version");
  });
});

describe("scout update — arguments", () => {
  test("a machine name is refused, never treated as a target", async () => {
    const { context } = harness();
    const host = localHost();
    await expect(runUpdateCommand(context, ["mini"], host.local))
      .rejects.toThrow("scout update updates this machine only. To update mini, run `scout update` on it.");
    expect(host.commands).toEqual([]);
    expect(host.fetched).toEqual([]);
  });

  test("app flags are unknown options", async () => {
    const { context } = harness();
    const host = localHost();
    for (const flag of ["--candidate", "--dmg", "--no-restart", "--chekc"]) {
      await expect(runUpdateCommand(context, [flag], host.local))
        .rejects.toThrow(`unknown option for update: ${flag} (try: scout update --help)`);
    }
    expect(host.commands).toEqual([]);
  });

  test("parses every supported flag", () => {
    expect(parseUpdateArgs(["--check", "-f", "--version=0.7.1", "--json"])).toEqual({
      all: false, cliOnly: false, check: true, force: true, sweep: false, version: "0.7.1", help: false,
    });
    expect(parseUpdateArgs(["--sweep"]).sweep).toBe(true);
    expect(parseUpdateArgs(["--cli-only"]).cliOnly).toBe(true);
    expect(parseUpdateArgs(["--tag", "v0.7.1"]).version).toBe("v0.7.1");
    expect(() => parseUpdateArgs(["--version"])).toThrow("--version needs a version");
    expect(() => parseUpdateArgs(["--version", "--check"])).toThrow("--version needs a version");
    expect(() => parseUpdateArgs(["--version="])).toThrow("--version needs a version");
  });

  test("refuses unsupported platforms", async () => {
    const { context } = harness();
    const host = localHost();
    await expect(runUpdateCommand(context, [], { ...host.local, platform: "win32" }))
      .rejects.toThrow("macOS and Linux");
  });
});

describe("coordinated updates", () => {
  async function coordinated(platform: "linux" | "darwin" = "darwin") {
    const host = localHost();
    const inventory = await inspectHostInventory({
      ...createHostInventoryDeps({ home: "/h" }), platform, serviceLabel: "app.openscout", browserCompanion: undefined,
      cli: () => ({ executable: "/h/.bun/install/global/node_modules/@openscout/scout/bin/scout", realPath: null,
        version: "0.2.100", commit: null, checkout: false }),
      exists: (path) => path === "/Applications/Scout.app",
      listDirectory: () => [], processes: () => [], ledger: async () => [],
      readBundle: () => ({ bundleId: "app.openscout.desktop", version: "1.0.0", build: null, executable: "Scout" }),
      runtimeHealth: async () => { throw new Error("offline"); },
    });
    const deps = {
      ...host.local, platform, inspect: async () => inventory,
      fetch: async (url: string) => {
        if (!url.endsWith("/desktop-release.json")) return host.local.fetch(url);
        host.fetched.push(url);
        return Response.json({ version: "1.1.0", url: "https://github.com/openscout-app/scout/releases/download/v1.1.0/Scout-1.1.0-arm64.dmg" });
      },
      updateDesktop: async (_context: ScoutCommandContext, path: string, version: string) => {
        host.commands.push("desktop " + path);
        inventory.facets.desktop.version = version;
        return { action: "install" as const, status: "updated" as const, installed: version, target: version, bundlePath: path, message: "" };
      },
    };
    return { ...host, deps, inventory };
  }

  test("--check --json reports both release targets without installing; --all verifies both", async () => {
    const host = await coordinated();
    const check = harness();
    await runUpdateCommand(check.context, ["--check", "--json"], host.deps);
    const report = JSON.parse(check.text());
    expect(report.facets.computer).toBeDefined();
    expect(report.parts.map((p: { status: string }) => p.status)).toEqual(["would-change", "skipped", "would-change"]);
    expect(report.parts[2].target).toBe("1.1.0");
    expect(host.commands).toEqual([]);
    expect(process.exitCode).toBe(10);
    const apply = harness();
    await runUpdateCommand(apply.context, ["--all", "--json"], host.deps);
    expect(host.commands).toEqual(["/h/.bun/bin/bun add -g @openscout/scout@0.2.101", "desktop /Applications/Scout.app"]);
    expect(JSON.parse(apply.text()).parts[2].status).toBe("updated");
    expect(process.exitCode).toBe(0);
  });

  test("npm follows its own prefix and missing Desktop never triggers a feed lookup", async () => {
    const host = await coordinated();
    const { cli, desktop } = host.inventory.facets;
    cli.source = "npm";
    cli.path = "/prefix/lib/node_modules/@openscout/scout/bin/scout";
    desktop.install = "missing";
    let version = cli.version;
    const path = "/prefix/lib/node_modules/@openscout/scout/package.json";
    host.deps.all.readFile = (file) => file === path ? JSON.stringify({ version }) : null;
    host.deps.all.run = (cmd, args) => {
      host.commands.push([cmd, ...args].join(" "));
      version = "0.2.101";
      return { status: 0, stdout: "", stderr: "" };
    };
    await runUpdateCommand(harness().context, ["--all"], host.deps);
    expect(host.commands).toEqual(["npm install -g --prefix /prefix @openscout/scout@0.2.101"]);
    expect(host.fetched).toHaveLength(1);
    expect(process.exitCode).toBe(0);
  });

  test("Linux updates core only; checkout and Homebrew never call a package installer", async () => {
    const host = await coordinated("linux");
    for (const source of ["checkout", "brew"] as const) {
      host.inventory.facets.cli.source = source;
      const { context, text } = harness();
      await runUpdateCommand(context, ["--all"], host.deps);
      expect(text()).toContain(source === "brew" ? "brew upgrade scout" : "--force");
      expect(text()).toContain("not-applicable");
    }
    expect(host.commands).toEqual([]);
    host.inventory.facets.cli.source = "bun";
    await runUpdateCommand(harness().context, ["--all"], host.deps);
    expect(host.commands).toEqual(["/h/.bun/bin/bun add -g @openscout/scout@0.2.101"]);
    expect(host.fetched).toHaveLength(1);
  });

  async function linuxService(state = "active") {
    const host = await coordinated("linux");
    const runtime = host.inventory.facets.runtime;
    const path = "/h/.config/systemd/user/scout.service";
    const entry = "/h/.bun/install/global/node_modules/@openscout/scout/bin/openscout-runtime.mjs";
    const unit = "[Service]\nExecStart=/h/.bun/bin/bun " + entry + " broker\n";
    runtime.service = { path, label: null, programArguments: ["/h/.bun/bin/bun", entry, "broker"],
      supportDirectory: null, loaded: null, pid: null, state: null };
    runtime.install = "installed";
    runtime.run = state === "active" ? "running" : "stopped";
    runtime.version = "0.2.100";
    runtime.details.healthOk = state === "active";
    const snapshot = { nodeId: "host", keyId: "key", storePath: "/h/.openscout/state", messageCount: 12, peerKeys: ["peer"] };
    const deps = {
      ...host.deps,
      readContinuity: async () => snapshot,
      all: {
        ...host.deps.all,
        readFile: (name: string) => name === path ? unit : host.deps.all.readFile(name),
        run: (command: string, args: readonly string[]) => {
          if (command !== "systemctl") return host.deps.all.run(command, args);
          host.commands.push([command, ...args].join(" "));
          if (args[1] === "restart") runtime.version = "0.2.101";
          return { status: 0, stdout: `ActiveState=${state}\nFragmentPath=${path}\nDropInPaths=\nNeedDaemonReload=no\n`, stderr: "" };
        },
      },
    };
    return { ...host, deps, snapshot };
  }

  test("Linux install previews the user service and cli-only verifies its restart", async () => {
    const host = await linuxService();
    const check = harness();
    await runInstallCommand(check.context, ["--check", "--json"], {
      platform: "linux",
      runLinuxUpdate: (context, args) => runUpdateCommand(context, args, { ...host.deps, platform: "linux" }),
    });
    expect(JSON.parse(check.text()).parts.map((p: {status: string}) => p.status)).toEqual(["would-change", "would-change", "skipped"]);
    expect(host.commands.every(cmd => cmd.startsWith("systemctl --user show"))).toBe(true);
    const apply = harness();
    await runUpdateCommand(apply.context, ["--cli-only", "--json"], host.deps);
    expect(host.commands.filter(cmd => !cmd.includes("--user show"))).toEqual([
      "/h/.bun/bin/bun add -g @openscout/scout@0.2.101", "systemctl --user restart scout.service",
    ]);
    expect(JSON.parse(apply.text()).continuity.ok).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  test("Linux never starts a stopped unit or restarts a foreign package", async () => {
    const inactive = await linuxService("inactive");
    await runUpdateCommand(harness().context, [], inactive.deps);
    expect(inactive.commands.at(-1)).toContain("bun add");
    const foreign = await linuxService();
    foreign.deps.all.realPath = () => "/another/copy";
    const apply = harness();
    await runUpdateCommand(apply.context, ["--force"], foreign.deps);
    expect(apply.text()).toContain("Check ExecStart");
    expect(foreign.commands).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  test("Linux checks the required Bun version before changing the package", async () => {
    const host = await linuxService();
    host.deps.fetch = async () => Response.json({ "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { engines: { bun: ">=1.5.0" } } } });
    host.deps.all.run = () => ({ status: 0, stdout: "1.4.2", stderr: "" });
    const apply = harness();
    await runUpdateCommand(apply.context, [], host.deps);
    expect(apply.text()).toContain("Update /h/.bun/bin/bun");
    expect(process.exitCode).toBe(1);
  });

  test("Linux reports lost mesh trust or a failed systemctl restart separately from installation", async () => {
    for (const restartFails of [false, true]) {
      const host = await linuxService();
      const run = host.deps.all.run;
      host.deps.all.run = (cmd, args) => restartFails && args[1] === "restart"
        ? { status: 1, stdout: "", stderr: "restart refused" } : run(cmd, args);
      let reads = 0;
      host.deps.readContinuity = async () => reads++ ? { ...host.snapshot, peerKeys: [] } : host.snapshot;
      const apply = harness();
      await runUpdateCommand(apply.context, [], host.deps);
      expect(apply.text()).toContain("cli: updated");
      expect(apply.text()).toContain("runtime: failed");
      expect(apply.text()).toContain(restartFails ? "restart refused" : "trusted mesh peers missing");
      expect(process.exitCode).toBe(1);
    }
  });

  test("bare `scout update` updates installed Desktop by default, reconciles bundled extensions, and writes a receipt", async () => {
    const host = await coordinated();
    const receipts: ScoutUpdateReceipt[] = [];
    let reconcileCalls = 0;
    const apply = harness();
    await runUpdateCommand(apply.context, ["--json"], {
      ...host.deps,
      reconcileExtensions: ({ dryRun }) => {
        reconcileCalls += 1;
        expect(dryRun).toBe(false);
        return [{
          name: "mesh",
          status: "updated",
          sourceDir: "/bundled/mesh",
          expectedDigest: "aaa",
          installedDigest: "aaa",
        }];
      },
      writeReceipt: (receipt) => {
        receipts.push(receipt);
        return "/h/.openscout/state/update-receipts/20261217-000000.json";
      },
      now: () => new Date("2026-12-17T00:00:00Z"),
    });

    expect(process.exitCode).toBe(0);
    expect(reconcileCalls).toBe(1);
    expect(host.commands).toEqual([
      "/h/.bun/bin/bun add -g @openscout/scout@0.2.101",
      "desktop /Applications/Scout.app",
    ]);
    const report = JSON.parse(apply.text());
    expect(report.parts[2].status).toBe("updated");
    expect(report.extensions).toHaveLength(1);
    expect(report.extensions[0].status).toBe("updated");
    expect(report.receiptPath).toBe("/h/.openscout/state/update-receipts/20261217-000000.json");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      schema: SCOUT_UPDATE_RECEIPT_SCHEMA,
      target: "0.2.101",
      ok: true,
    });
  });

  test("post-restart continuity mismatch fails the update and records mismatches in the receipt", async () => {
    const host = await coordinated();
    const snapshots = [
      { nodeId: "node-alpha", keyId: "key-1", storePath: "/h/.openscout/state", messageCount: 42 },
      { nodeId: "node-beta", keyId: "key-1", storePath: "/h/.openscout/state", messageCount: 10 },
    ];
    let probeIndex = 0;
    const receipts: ScoutUpdateReceipt[] = [];
    const apply = harness();
    await runUpdateCommand(apply.context, ["--json"], {
      ...host.deps,
      readContinuity: async () => snapshots[probeIndex++] ?? snapshots[1]!,
      writeReceipt: (receipt) => {
        receipts.push(receipt);
        return "/h/.openscout/state/update-receipts/failed.json";
      },
    });

    expect(process.exitCode).toBe(1);
    const report = JSON.parse(apply.text());
    expect(report.continuity.ok).toBe(false);
    expect(report.continuity.mismatches).toEqual([
      "nodeId changed (node-alpha -> node-beta)",
      "messageCount regressed (42 -> 10)",
    ]);
    expect(report.parts[1].status).toBe("failed");
    expect(report.parts[1].message).toContain("Post-restart continuity check failed");
    expect(receipts[0]?.ok).toBe(false);
  });

  test("verifyPostRestartContinuity detects identity, store, and message regressions", () => {
    const ok = verifyPostRestartContinuity(
      { nodeId: "n1", keyId: "k1", storePath: "/s", messageCount: 100 },
      { nodeId: "n1", keyId: "k1", storePath: "/s", messageCount: 105 },
    );
    expect(ok.ok).toBe(true);
    expect(ok.mismatches).toEqual([]);

    const bad = verifyPostRestartContinuity(
      { nodeId: "n1", keyId: "k1", storePath: "/s1", messageCount: 100 },
      { nodeId: "n2", keyId: "k2", storePath: "/s2", messageCount: 99 },
    );
    expect(bad.ok).toBe(false);
    expect(bad.mismatches).toHaveLength(4);
  });
});
