import { afterEach, describe, expect, test } from "bun:test";

import { createScoutCommandContext, type ScoutCommandContext } from "../context.ts";
import {
  npmRegistryUrl,
  parseUpdateArgs,
  resolveNpmPackageVersion,
  runUpdateCommand,
  UPDATE_AVAILABLE_EXIT_CODE,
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
      realPath: (path: string) => (files.has(path) || path.startsWith(pkg) ? path : null),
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
      check: true, force: true, version: "0.7.1", help: false,
    });
    expect(parseUpdateArgs(["--tag", "v0.7.1"]).version).toBe("v0.7.1");
    expect(() => parseUpdateArgs(["--version"])).toThrow("--version needs a version");
    expect(() => parseUpdateArgs(["--version", "--check"])).toThrow("--version needs a version");
    expect(() => parseUpdateArgs(["--version="])).toThrow("--version needs a version");
  });

  test("refuses to run off macOS", async () => {
    const { context } = harness();
    const host = localHost();
    await expect(runUpdateCommand(context, [], { ...host.local, platform: "linux" }))
      .rejects.toThrow("only supported on macOS");
  });
});
