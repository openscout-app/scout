import { describe, expect, test } from "bun:test";

import { createScoutCommandContext, type ScoutCommandContext } from "../context.ts";
import { parseUpdateArgs, runUpdateCommand } from "./update.ts";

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
 * A host for the local npm-side update: the package at 0.2.100 under bun's
 * global layout, no runtime service, no web app, and whatever apps are given
 * at their install paths. Every command and fetch is recorded.
 */
function localHost(input: { apps?: { desktop?: string; legacy?: string }; failNpm?: boolean } = {}) {
  const home = "/h";
  const pkg = "/h/.bun/install/global/node_modules/@openscout/scout";
  const appPaths = { desktop: "/A/Scout Desktop.app", legacy: "/A/Scout.app" };
  const files = new Map<string, string>([
    [`${pkg}/package.json`, JSON.stringify({ name: "@openscout/scout", version: "0.2.100", bin: { scout: "./bin/scout" } })],
    ["/h/.bun/bin/bun", ""],
  ]);
  const appVersions = new Map<string, string>();
  for (const [name, version] of Object.entries(input.apps ?? {})) {
    appVersions.set(appPaths[name as "desktop" | "legacy"], version);
  }
  const commands: string[] = [];
  const fetched: string[] = [];
  const local = {
    platform: "darwin" as const,
    install: {
      platform: "darwin" as const,
      appPaths,
      fetch: async (url: string) => {
        fetched.push(String(url));
        if (String(url).includes("/releases")) {
          return new Response(JSON.stringify({ tag_name: "v0.2.101", name: "", assets: [] }), { status: 200 });
        }
        return new Response("no", { status: 404 });
      },
      existsSync: (path: string) => [...appVersions.keys()].some((app) => path === app || path === `${app}/Contents/Info.plist`),
      run: (command: string, args: readonly string[]) => {
        commands.push(`${command} ${args.join(" ")}`);
        if (command === "plutil" && args[1] === "CFBundleShortVersionString") {
          const app = [...appVersions.keys()].find((path) => args.at(-1) === `${path}/Contents/Info.plist`);
          return app ? { status: 0, stdout: `${appVersions.get(app)}\n`, stderr: "" } : { status: 1, stdout: "", stderr: "" };
        }
        return { status: 1, stdout: "", stderr: `unexpected ${command}` };
      },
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
          if (input.failNpm) return { status: 1, stdout: "", stderr: "network down" };
          const version = args[2]!.split("@").at(-1)!;
          files.set(`${pkg}/package.json`, JSON.stringify({ name: "@openscout/scout", version, bin: { scout: "./bin/scout" } }));
          files.set(`/h/.bun/bin/scout`, "");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (command === "/usr/bin/plutil") return { status: 1, stdout: "", stderr: "no service" };
        if (args[0] === "web" && args[1] === "status") {
          return { status: 0, stdout: JSON.stringify({ installedVersions: [], installed: false }), stderr: "" };
        }
        return { status: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}` };
      },
    },
  };
  return { local, commands, fetched };
}

describe("scout update — this machine", () => {
  test("updates the package with bun and never installs an app, even with Scout.app behind", async () => {
    const { context, text, stderr } = harness();
    const host = localHost({ apps: { legacy: "0.2.99" } });
    await runUpdateCommand(context, [], host.local);

    expect(host.commands).toContain("/h/.bun/bin/bun add -g @openscout/scout@0.2.101");
    // No DMG fetched, mounted, or installed.
    expect(host.fetched.filter((url) => url.includes(".dmg"))).toEqual([]);
    expect(host.commands.some((line) => /hdiutil|ditto|spctl| install( |$)/.test(line))).toBe(false);
    expect(text()).toContain("Scout.app 0.2.99 is not on 0.2.101: run `scout app update`.");
    expect(text()).not.toMatch(/^\s+App /m);
    expect(stderr.join("\n")).not.toContain("Scout.app 0.2.101");
  });

  test("on a machine with only Scout Desktop it never installs Scout.app", async () => {
    const { context, text } = harness();
    const host = localHost({ apps: { desktop: "0.2.101" } });
    await runUpdateCommand(context, [], host.local);
    expect(host.commands.some((line) => line.includes("Scout.app"))).toBe(false);
    expect(text()).not.toContain("scout app update");
  });

  test("passes --version and --force to the package step", async () => {
    const { context } = harness();
    const host = localHost();
    await runUpdateCommand(context, ["--force", "--version", "v0.2.101"], host.local);
    expect(host.fetched).toEqual(["https://api.github.com/repos/openscout-app/scout/releases/tags/v0.2.101"]);
    expect(host.commands).toContain("/h/.bun/bin/bun add -g @openscout/scout@0.2.101");
  });

  test("accepts a version without the v", async () => {
    const { context } = harness();
    const host = localHost();
    await runUpdateCommand(context, ["--version", "0.2.101"], host.local);
    expect(host.fetched).toEqual(["https://api.github.com/repos/openscout-app/scout/releases/tags/v0.2.101"]);
    expect(host.commands).toContain("/h/.bun/bin/bun add -g @openscout/scout@0.2.101");
  });

  for (const flag of ["--check", "--dry-run", "-n"]) {
    test(`${flag} reads, says which app is behind, and installs nothing`, async () => {
      const { context, text } = harness();
      const host = localHost({ apps: { desktop: "0.2.100", legacy: "0.2.101" } });
      await runUpdateCommand(context, [flag], host.local);
      expect(host.commands.some((line) => line.includes(" add -g "))).toBe(false);
      expect(text()).toContain("(check only)");
      expect(text()).toContain("Scout Desktop 0.2.100 is not on 0.2.101: run `scout app update`.");
    });
  }

  test("a signed candidate is sent to `scout app install legacy`", async () => {
    const { context } = harness();
    const host = localHost();
    await expect(runUpdateCommand(context, ["--candidate", "r.json", "--dmg", "a.dmg"], host.local))
      .rejects.toThrow("scout app install legacy --candidate");
    expect(host.commands).toEqual([]);
  });

  for (const args of [["--help"], ["--check", "--help"], ["-h"]]) {
    test(`prints help for ${args.join(" ")} without touching the host`, async () => {
      const { context, text } = harness();
      const host = localHost();
      await runUpdateCommand(context, args, host.local);
      expect(host.commands).toEqual([]);
      expect(host.fetched).toEqual([]);
      expect(text()).toContain("Usage: scout update [options]");
      expect(text()).toContain("scout app update");
    });
  }
});

describe("scout update — arguments", () => {
  test("a machine name is refused, never treated as a target", async () => {
    const { context } = harness();
    const host = localHost();
    await expect(runUpdateCommand(context, ["mini"], host.local))
      .rejects.toThrow("scout update updates this machine only. To update mini, run `scout update` on it.");
    await expect(runUpdateCommand(context, ["mini", "--check"], host.local)).rejects.toThrow("this machine only");
    expect(host.commands).toEqual([]);
    expect(host.fetched).toEqual([]);
  });

  test("an unknown flag is refused and names scout update", async () => {
    const { context } = harness();
    const host = localHost();
    await expect(runUpdateCommand(context, ["--chekc"], host.local))
      .rejects.toThrow("unknown option for update: --chekc (try: scout update --help)");
    await expect(runUpdateCommand(context, ["--ssh-user", "art"], host.local))
      .rejects.toThrow("unknown option for update: --ssh-user");
    expect(host.commands).toEqual([]);
  });

  test("parses every supported flag", () => {
    expect(parseUpdateArgs(["--check", "-f", "--no-restart", "--version=0.7.1", "--json"])).toEqual({
      check: true, force: true, restart: false, version: "0.7.1", help: false,
    });
    expect(parseUpdateArgs(["--tag", "v0.7.1"]).version).toBe("v0.7.1");
    expect(() => parseUpdateArgs(["--version"])).toThrow("--version needs a release version");
    expect(() => parseUpdateArgs(["--version", "--check"])).toThrow("--version needs a release version");
    expect(() => parseUpdateArgs(["--version="])).toThrow("--version needs a release version");
  });

  test("refuses to run off macOS", async () => {
    const { context } = harness();
    const host = localHost();
    await expect(runUpdateCommand(context, [], { ...host.local, platform: "linux" }))
      .rejects.toThrow("only supported on macOS");
  });
});
