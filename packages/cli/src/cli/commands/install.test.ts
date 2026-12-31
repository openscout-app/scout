import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { createScoutCommandContext } from "../context.ts";
import { required, ScoutCliError } from "../errors.ts";
import { SCOUT_DESKTOP_RELEASE_FEED_URL } from "../../lib/host/app-identity.ts";
import type { ManagedInstallInput } from "@openscout/runtime/managed-installs";
import {
  DEFAULT_OPENSCOUT_APP_PATH,
  DEFAULT_SCOUT_DESKTOP_APP_PATH,
  findAppDmgAsset,
  findInstalledApps,
  loadInstallCandidate,
  OPENSCOUT_APP_BUNDLE_ID,
  OPENSCOUT_APP_NAME,
  OPENSCOUT_RELEASE_OWNER,
  OPENSCOUT_RELEASE_REPOSITORY,
  OPENSCOUT_SIGNING_TEAM_ID,
  parseGithubAssetDigest,
  parseInstallArgs,
  processIdsForInstalledApp,
  processIdsForMenuOutsideApp,
  renderInstallCommandHelp,
  runAppInstallCommand,
  runAppUpdateCommand,
  runInstallCommand,
  SCOUT_DESKTOP_APP,
  SCOUT_DESKTOP_APP_NAME,
  SCOUT_DESKTOP_BUNDLE_ID,
  saveDmgResponse,
  verifyDownloadedAsset,
  verifyDownloadedDmg,
  verifyStagedOpenScoutApp,
  type GithubRelease,
  type GithubReleaseAsset,
  type ScoutInstallCommandResult,
  type ScoutInstallDependencies,
  type ScoutInstallResult,
} from "./install.ts";

const testDirectories = new Set<string>();

afterEach(() => {
  for (const directory of testDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
  testDirectories.clear();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "scout-install-test-"));
  testDirectories.add(root);
  return root;
}

function sha256(buffer: Uint8Array): string {
  return `sha256:${createHash("sha256").update(buffer).digest("hex")}`;
}

function releaseAsset(
  name: string,
  extra: Partial<GithubReleaseAsset> = {},
): GithubReleaseAsset {
  return {
    name,
    browser_download_url: `https://example.test/${name}`,
    size: extra.size ?? 1,
    ...extra,
  };
}

function ok(stdout = "", stderr = ""): ScoutInstallCommandResult {
  return { status: 0, stdout, stderr };
}

function failed(stderr: string, status = 1): ScoutInstallCommandResult {
  return { status, stdout: "", stderr };
}

function captureContext(mode: "json" | "plain" = "json") {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const context = createScoutCommandContext({
    outputMode: mode,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { context, stdout, stderr };
}

function parseJsonOutput(stdout: string[]): ScoutInstallResult {
  expect(stdout).toHaveLength(1);
  return JSON.parse(stdout[0]) as ScoutInstallResult;
}

function codesignDetails(overrides: { teamId?: string; identifier?: string; authority?: string } = {}) {
  return [
    `Identifier=${overrides.identifier ?? OPENSCOUT_APP_BUNDLE_ID}`,
    `TeamIdentifier=${overrides.teamId ?? OPENSCOUT_SIGNING_TEAM_ID}`,
    overrides.authority ?? `Authority=Developer ID Application: OpenScout (${OPENSCOUT_SIGNING_TEAM_ID})`,
  ].join("\n");
}

type World = {
  /** Every URL fetched, in order. */
  fetched: string[];
  root: string;
  workDir: string;
  appPath: string;
  /** `<Applications>/OpenScout.app` — the bundle shipped before the rename. */
  legacyAppPath: string;
  calls: Array<{ command: string; args: string[] }>;
  body: Buffer;
  release: GithubRelease;
  /** Ownership rows the install recorded. */
  recorded: ManagedInstallInput[];
};

function createWorld(input: {
  installed?: boolean;
  legacyInstalled?: boolean;
  running?: boolean;
  digest?: string | null;
  assets?: GithubReleaseAsset[];
} = {}): World {
  const root = tempRoot();
  const workDir = join(root, "work");
  const applications = join(root, "Applications");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(applications, { recursive: true });
  const appPath = join(applications, OPENSCOUT_APP_NAME);
  if (input.installed) {
    mkdirSync(join(appPath, "Contents"), { recursive: true });
    writeFileSync(join(appPath, "Contents", "Info.plist"), "old");
  }
  const legacyAppPath = join(applications, "OpenScout.app");
  if (input.legacyInstalled) {
    mkdirSync(join(legacyAppPath, "Contents"), { recursive: true });
    writeFileSync(join(legacyAppPath, "Contents", "Info.plist"), "pre-rename");
  }

  const body = Buffer.from("signed-openscout-dmg");
  const digest = input.digest === undefined ? sha256(body) : input.digest;
  const assets = input.assets ?? [
    releaseAsset("OpenScoutMenu-0.2.70.dmg", { size: body.length, digest }),
    releaseAsset("OpenScout-0.2.70.dmg", { size: body.length, digest }),
    releaseAsset("OpenScout.dmg", { size: body.length, digest }),
  ];

  return {
    recorded: [],
    fetched: [],
    root,
    workDir,
    appPath,
    legacyAppPath,
    calls: [],
    body,
    release: {
      tag_name: "v0.2.70",
      name: "OpenScout v0.2.70",
      assets,
    },
  };
}

function createHarness(
  world: World,
  input: {
    running?: boolean;
    fetchRelease?: "ok" | "fail";
    ghRelease?: "ok" | "fail";
    downloadBody?: Buffer;
    attachAppName?: string;
    legacyRunning?: boolean;
    legacyKillFails?: boolean;
    mountedPlistBody?: string;
    codesignVerify?: ScoutInstallCommandResult;
    codesignDetails?: ScoutInstallCommandResult;
    dmgCodesign?: ScoutInstallCommandResult;
    dmgSpctl?: ScoutInstallCommandResult;
    spctl?: ScoutInstallCommandResult;
    failNthDeepVerify?: number;
    invalidBundlePaths?: string[];
    psFailuresAt?: number[];
    termStops?: boolean;
    staleMenuRunning?: boolean;
    lock?: ScoutInstallCommandResult;
    open?: ScoutInstallCommandResult;
    ditto?: (source: string, destination: string, count: number) => ScoutInstallCommandResult;
    renameSync?: ScoutInstallDependencies["renameSync"];
    rmSync?: ScoutInstallDependencies["rmSync"];
  } = {},
): ScoutInstallDependencies {
  let running = input.running ?? false;
  let staleMenuRunning = input.staleMenuRunning ?? false;
  let legacyRunning = input.legacyRunning ?? false;
  let dittoCount = 0;
  let deepVerifyCount = 0;
  let psCount = 0;
  const downloadBody = input.downloadBody ?? world.body;
  const termStops = input.termStops ?? true;

  return {
    platform: "darwin",
    appPath: world.appPath,
    recordInstall: async (row) => { world.recorded.push(row); },
    tmpdir: () => world.root,
    mkdtempSync: () => world.workDir,
    sleep: () => undefined,
    fetch: async (url) => {
      const href = String(url);
      world.fetched.push(href);
      if (href.includes("/releases")) {
        if (input.fetchRelease === "fail") {
          return new Response("missing", { status: 404 });
        }
        return new Response(JSON.stringify(world.release), { status: 200 });
      }
      if (href.includes(".dmg")) {
        return new Response(Uint8Array.from(downloadBody), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
    renameSync: input.renameSync,
    rmSync: input.rmSync,
    run: (command, args) => {
      world.calls.push({ command, args: [...args] });
      if (command === "gh" && args[0] === "api") {
        if (input.ghRelease === "fail") return failed("gh: not found");
        return ok(JSON.stringify(world.release));
      }
      if (command === "/usr/bin/shlock") {
        if (input.lock) return input.lock;
        writeFileSync(args[1], `${process.pid}\n`);
        return ok();
      }
      if (command === "hdiutil" && args[0] === "attach") {
        expect(args).not.toContain("-noverify");
        const mountPoint = required(args[args.indexOf("-mountpoint") + 1], "args");
        const appName = input.attachAppName ?? OPENSCOUT_APP_NAME;
        mkdirSync(join(mountPoint, appName, "Contents"), { recursive: true });
        writeFileSync(
          join(mountPoint, appName, "Contents", "Info.plist"),
          input.mountedPlistBody ?? "new",
        );
        return ok();
      }
      if (command === "hdiutil" && args[0] === "detach") return ok();
      if (command === "ditto") {
        dittoCount += 1;
        if (input.ditto) return input.ditto(args[0], args[1], dittoCount);
        cpSync(args[0], args[1], { recursive: true });
        return ok();
      }
      if (command === "codesign" && args[0] === "--verify") {
        if (args.includes("--deep")) {
          deepVerifyCount += 1;
          if (input.failNthDeepVerify === deepVerifyCount) {
            return failed("signature invalid");
          }
          if (input.invalidBundlePaths?.includes(required(args.at(-1), "args.at"))) {
            return failed("signature invalid");
          }
          return input.codesignVerify ?? ok();
        }
        return input.dmgCodesign ?? ok();
      }
      if (command === "codesign" && args[0] === "-dvv") {
        return input.codesignDetails ?? { status: 0, stdout: "", stderr: codesignDetails() };
      }
      if (command === "plutil" && args[0] === "-extract") {
        const key = args[1];
        const plistPath = args[5];
        if (!existsSync(plistPath)) return failed("missing plist");
        if (key === "CFBundleIdentifier") return ok(`${OPENSCOUT_APP_BUNDLE_ID}\n`);
        if (key === "CFBundleShortVersionString") {
          const body = readFileSync(plistPath, "utf8");
          if (body.includes("old")) return ok("0.2.69\n");
          if (body.includes("wrong-version")) return ok("0.2.71\n");
          return ok("0.2.70\n");
        }
        return failed(`unknown key ${key}`);
      }
      if (command === "spctl") {
        if (args.includes("open")) return input.dmgSpctl ?? ok("", "accepted");
        return input.spctl ?? ok("", "accepted");
      }
      if (command === "ps") {
        psCount += 1;
        if (input.psFailuresAt?.includes(psCount)) return failed("ps unavailable");
        const lines: string[] = [];
        if (running) {
          lines.push(`  123 ${world.appPath}/Contents/MacOS/Scout\n`);
        }
        if (staleMenuRunning) {
          lines.push(
            "  456 /Users/dev/openscout/apps/macos/dist/Scout.app/Contents/Library/LoginItems/ScoutMenu.app/Contents/MacOS/ScoutMenu\n",
          );
        }
        if (legacyRunning) {
          lines.push(`  789 ${world.legacyAppPath}/Contents/MacOS/Scout\n`);
        }
        if (lines.length === 0) return ok("");
        return ok(lines.join(""));
      }
      if (command === "kill") {
        if (input.legacyKillFails && args.includes("789")) return failed("operation not permitted");
        if (args[0] === "-9" || termStops) {
          if (args[0] === "-9") {
            if (args[1] === "123") running = false;
            if (args[1] === "456") staleMenuRunning = false;
            if (args[1] === "789") legacyRunning = false;
          } else {
            if (args[0] === "123") running = false;
            if (args[0] === "456") staleMenuRunning = false;
            if (args[0] === "789") legacyRunning = false;
          }
        }
        return ok();
      }
      if (command === "open") return input.open ?? ok();
      return failed(`unexpected command: ${command} ${args.join(" ")}`);
    },
  };
}

describe("install command helpers", () => {
  test("documents the hardened install flow without sudo or quarantine clearing", () => {
    const help = renderInstallCommandHelp();
    expect(help).toContain("scout install");
    expect(help).toContain("--check");
    expect(help).toContain("signed + notarized");
    expect(help).toContain("sha256 digest");
    expect(help).toContain("Gatekeeper-assess the DMG");
    expect(help).toContain("Quarantine attributes are not cleared");
    expect(help).toContain("bun add -g @openscout/scout");
    expect(help).not.toContain("sudo");
    expect(help).not.toContain("clears the Gatekeeper quarantine");
  });

  test("pins verified release identity and does not take a Team ID override", () => {
    expect(`${OPENSCOUT_RELEASE_OWNER}/${OPENSCOUT_RELEASE_REPOSITORY}`).toBe(
      "openscout-app/scout",
    );
    expect(DEFAULT_OPENSCOUT_APP_PATH).toBe("/Applications/Scout.app");
    expect(OPENSCOUT_APP_BUNDLE_ID).toBe("app.openscout.scout");
    expect(OPENSCOUT_SIGNING_TEAM_ID).toBe("2U83JFPW66");
    expect(() => parseInstallArgs(["--team-id", "ABCD123456"])).toThrow(/unknown option/);
    expect(() => parseInstallArgs(["--team-id=ABCD123456"])).toThrow(/unknown option/);
    expect(() => parseInstallArgs(["--bundle-id", "com.example.other"])).toThrow(/unknown option/);
  });

  test("defaults to a latest install that relaunches", () => {
    expect(parseInstallArgs([])).toEqual({
      check: false,
      force: false,
      version: null,
      restart: true,
    });
  });

  test("parses flags", () => {
    expect(parseInstallArgs(["--check"]).check).toBe(true);
    expect(parseInstallArgs(["check"]).check).toBe(true);
    expect(parseInstallArgs(["--force"]).force).toBe(true);
    expect(parseInstallArgs(["-f"]).force).toBe(true);
    expect(parseInstallArgs(["--no-restart"]).restart).toBe(false);
    expect(parseInstallArgs(["--version", "v0.2.70"]).version).toBe("v0.2.70");
    expect(parseInstallArgs(["--version=v0.2.70"]).version).toBe("v0.2.70");
    expect(parseInstallArgs(["--tag=v0.2.70"]).version).toBe("v0.2.70");
  });

  test("rejects a bare --version and unknown flags", () => {
    expect(() => parseInstallArgs(["--version"])).toThrow();
    expect(() => parseInstallArgs(["--version", "--force"])).toThrow();
    expect(() => parseInstallArgs(["--version="])).toThrow();
    expect(() => parseInstallArgs(["--tag="])).toThrow();
    expect(() => parseInstallArgs(["--nope"])).toThrow();
  });
});

describe("findAppDmgAsset", () => {
  test("prefers the versioned product DMG over the menu-only DMG", () => {
    const release = {
      tag_name: "v0.2.70",
      name: "OpenScout v0.2.70",
      assets: [
        releaseAsset("OpenScoutMenu-0.2.70.dmg"),
        releaseAsset("OpenScout-0.2.70.dmg"),
        releaseAsset("OpenScout.dmg"),
      ],
    };
    expect(findAppDmgAsset(release).name).toBe("OpenScout-0.2.70.dmg");
  });

  test("falls back to the latest alias when no versioned asset exists", () => {
    const release = {
      tag_name: "v0.2.70",
      name: "OpenScout",
      assets: [releaseAsset("OpenScoutMenu-0.2.70.dmg"), releaseAsset("OpenScout.dmg")],
    };
    expect(findAppDmgAsset(release).name).toBe("OpenScout.dmg");
  });

  test("never selects the standalone menu DMG", () => {
    const release = {
      tag_name: "v0.2.70",
      name: "OpenScout",
      assets: [releaseAsset("OpenScoutMenu-0.2.70.dmg")],
    };
    expect(() => findAppDmgAsset(release)).toThrow();
  });

  test("never accepts an arbitrary leftover DMG", () => {
    const release = {
      tag_name: "v0.2.70",
      name: "OpenScout",
      assets: [
        releaseAsset("OpenScoutMenu-0.2.70.dmg"),
        releaseAsset("RandomApp.dmg"),
        releaseAsset("OpenScout-beta.dmg"),
      ],
    };
    expect(() => findAppDmgAsset(release)).toThrow(/no product DMG/);
  });

  test("does not regex-pick a different versioned OpenScout DMG", () => {
    const release = {
      tag_name: "v0.2.70",
      name: "OpenScout v0.2.70",
      assets: [
        releaseAsset("OpenScout-0.2.71.dmg"),
        releaseAsset("OpenScout-0.2.70-universal.dmg"),
        releaseAsset("OpenScoutMenu-0.2.70.dmg"),
      ],
    };
    expect(() => findAppDmgAsset(release)).toThrow(/no product DMG/);
  });

  test("requires exact publication casing", () => {
    const release = {
      tag_name: "v0.2.70",
      name: "OpenScout v0.2.70",
      assets: [releaseAsset("openscout-0.2.70.dmg"), releaseAsset("openscout.dmg")],
    };
    expect(() => findAppDmgAsset(release)).toThrow(/no product DMG/);
  });

  test("rejects a non-release tag instead of deriving an asset path", () => {
    const release = {
      tag_name: "../latest",
      name: "invalid",
      assets: [releaseAsset("OpenScout.dmg")],
    };
    expect(() => findAppDmgAsset(release)).toThrow(/unsupported Scout release tag/);
  });
});

describe("download asset verification", () => {
  const body = Buffer.from("signed-openscout-dmg");

  test("parses the GitHub sha256 digest form", () => {
    const digest = sha256(body);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(parseGithubAssetDigest(digest)).toEqual({
      algorithm: "sha256",
      hex: createHash("sha256").update(body).digest("hex"),
    });
  });

  test("rejects malformed or non-sha256 digests", () => {
    expect(() => parseGithubAssetDigest("sha256")).toThrow(ScoutCliError);
    expect(() => parseGithubAssetDigest("sha256:zzzz")).toThrow(ScoutCliError);
    expect(() => parseGithubAssetDigest(":abc")).toThrow(ScoutCliError);
    expect(() => parseGithubAssetDigest(`sha1:${"ab".repeat(20)}`)).toThrow(ScoutCliError);
    expect(() => parseGithubAssetDigest(`sha256:${"ab".repeat(31)}`)).toThrow(ScoutCliError);
  });

  test("only publishes a complete, verified response over an existing DMG", async () => {
    const path = join(tempRoot(), "test.dmg");
    const asset = { name: "test.dmg", size: body.length, digest: sha256(body), browser_download_url: "https://example.org/test.dmg" };
    writeFileSync(path, "original");
    for (const response of [new Response(body, { status: 503 }), new Response(body.subarray(1))]) {
      await expect(saveDmgResponse(response, path, asset)).rejects.toThrow(/HTTP 503|size mismatch/);
      expect(readFileSync(path, "utf8")).toBe("original");
      expect(existsSync(path + ".part")).toBe(false);
    }
    const response = new Response(body);
    response.arrayBuffer = async () => { throw new Error("unexpected full-body read"); };
    await saveDmgResponse(response, path, asset);
    expect(readFileSync(path)).toEqual(body);
  });

  test("writes chunks to staging before the response finishes", async () => {
    const path = join(tempRoot(), "stream.dmg");
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const response = new Response(new ReadableStream({
      async pull(controller) {
        if (sent === 64) return controller.close();
        controller.enqueue(chunk);
        sent++;
        // A full-body reader cannot make progress past this checkpoint.
        if (sent % 16 === 0) {
          const deadline = Date.now() + 2000;
          while ((statSync(path + ".part", { throwIfNoEntry: false })?.size ?? 0) < (sent - 1) * chunk.length) {
            if (Date.now() >= deadline) throw new Error("download did not stream to disk");
            await Bun.sleep(5);
          }
          expect(existsSync(path)).toBe(false);
        }
      },
    }));
    const size = 64 * chunk.length;
    await saveDmgResponse(response, path, { name: "stream.dmg", size, browser_download_url: "https://example.org/stream.dmg" });
    expect(statSync(path).size).toBe(size);
  });

  test("requires the exact published byte size", () => {
    expect(() => verifyDownloadedAsset(body, { name: "OpenScout.dmg", size: body.length - 1 })).toThrow(
      /size mismatch/,
    );
    expect(() => verifyDownloadedAsset(body, { name: "OpenScout.dmg", size: Number.NaN })).toThrow(
      /exact byte size/,
    );
  });

  test("verifies the GitHub digest when present and skips it when absent", () => {
    expect(() => verifyDownloadedAsset(body, {
      name: "OpenScout.dmg",
      size: body.length,
      digest: sha256(body),
    })).not.toThrow();

    expect(() => verifyDownloadedAsset(body, {
      name: "OpenScout.dmg",
      size: body.length,
      digest: sha256(Buffer.from("other")),
    })).toThrow(/digest mismatch/);

    expect(() => verifyDownloadedAsset(body, {
      name: "OpenScout.dmg",
      size: body.length,
      digest: null,
    })).not.toThrow();
  });

  test("rejects an empty download even when the published size is zero", () => {
    expect(() => verifyDownloadedAsset(Buffer.alloc(0), { name: "OpenScout.dmg", size: 0 })).toThrow(
      /empty response body/,
    );
  });
});

describe("verifyStagedOpenScoutApp", () => {
  test("requires bundle id, Team ID, deep strict codesign, and Gatekeeper", () => {
    const root = tempRoot();
    const bundlePath = join(root, OPENSCOUT_APP_NAME);
    mkdirSync(join(bundlePath, "Contents"), { recursive: true });
    writeFileSync(join(bundlePath, "Contents", "Info.plist"), "plist");
    const calls: Array<{ command: string; args: string[] }> = [];

    verifyStagedOpenScoutApp(bundlePath, {
      run: (command, args) => {
        calls.push({ command, args: [...args] });
        if (command === "plutil") {
          return ok(args[1] === "CFBundleIdentifier" ? `${OPENSCOUT_APP_BUNDLE_ID}\n` : "0.2.70\n");
        }
        if (command === "codesign" && args[0] === "--verify") {
          expect(args).toEqual(["--verify", "--deep", "--strict", bundlePath]);
          return ok();
        }
        if (command === "codesign" && args[0] === "-dvv") {
          return { status: 0, stdout: "", stderr: codesignDetails() };
        }
        if (command === "spctl") {
          expect(args).toEqual(["--assess", "--type", "execute", "-vv", bundlePath]);
          return ok();
        }
        return failed(`unexpected ${command}`);
      },
    });

    expect(calls.map((call) => call.command)).toEqual([
      "plutil",
      "plutil",
      "codesign",
      "codesign",
      "spctl",
    ]);
    expect(calls[0]?.args).toEqual([
      "-extract",
      "CFBundleIdentifier",
      "raw",
      "-o",
      "-",
      join(bundlePath, "Contents", "Info.plist"),
    ]);
  });

  test("rejects a mismatched Team ID before replacement", () => {
    const root = tempRoot();
    const bundlePath = join(root, OPENSCOUT_APP_NAME);
    mkdirSync(join(bundlePath, "Contents"), { recursive: true });
    writeFileSync(join(bundlePath, "Contents", "Info.plist"), "plist");

    expect(() => verifyStagedOpenScoutApp(bundlePath, {
      run: (command, args) => {
        if (command === "plutil") {
          return ok(args[1] === "CFBundleIdentifier" ? `${OPENSCOUT_APP_BUNDLE_ID}\n` : "0.2.70\n");
        }
        if (command === "codesign" && args[0] === "--verify") return ok();
        if (command === "codesign" && args[0] === "-dvv") {
          return { status: 0, stdout: "", stderr: codesignDetails({ teamId: "NOTATEAMID" }) };
        }
        return failed(`unexpected ${command}`);
      },
    })).toThrow(/Team ID/);
  });

  test("does not invoke stapler", () => {
    const root = tempRoot();
    const bundlePath = join(root, OPENSCOUT_APP_NAME);
    mkdirSync(join(bundlePath, "Contents"), { recursive: true });
    writeFileSync(join(bundlePath, "Contents", "Info.plist"), "plist");
    const commands: string[] = [];

    verifyStagedOpenScoutApp(bundlePath, {
      run: (command, args) => {
        commands.push(command);
        if (command === "plutil") {
          return ok(args[1] === "CFBundleIdentifier" ? `${OPENSCOUT_APP_BUNDLE_ID}\n` : "0.2.70\n");
        }
        if (command === "codesign" && args[0] === "--verify") return ok();
        if (command === "codesign" && args[0] === "-dvv") {
          return { status: 0, stdout: "", stderr: codesignDetails() };
        }
        if (command === "spctl") return ok();
        return failed(`unexpected ${command}`);
      },
    });

    expect(commands).not.toContain("xcrun");
  });

  test("fails closed when codesign details exits nonzero even if it prints a Team ID", () => {
    const root = tempRoot();
    const bundlePath = join(root, OPENSCOUT_APP_NAME);
    mkdirSync(join(bundlePath, "Contents"), { recursive: true });
    writeFileSync(join(bundlePath, "Contents", "Info.plist"), "plist");

    expect(() => verifyStagedOpenScoutApp(bundlePath, {
      run: (command, args) => {
        if (command === "plutil") {
          return ok(args[1] === "CFBundleIdentifier" ? `${OPENSCOUT_APP_BUNDLE_ID}\n` : "0.2.70\n");
        }
        if (command === "codesign" && args[0] === "--verify") return ok();
        if (command === "codesign" && args[0] === "-dvv") {
          return failed(codesignDetails());
        }
        return failed(`unexpected ${command}`);
      },
    })).toThrow(/could not read codesign details/);
  });

  test("binds the verified bundle version to the release version", () => {
    const root = tempRoot();
    const bundlePath = join(root, OPENSCOUT_APP_NAME);
    mkdirSync(join(bundlePath, "Contents"), { recursive: true });
    writeFileSync(join(bundlePath, "Contents", "Info.plist"), "plist");

    expect(() => verifyStagedOpenScoutApp(bundlePath, {
      run: (command, args) => {
        if (command === "plutil") {
          return ok(args[1] === "CFBundleIdentifier" ? `${OPENSCOUT_APP_BUNDLE_ID}\n` : "0.2.71\n");
        }
        return failed(`unexpected ${command}`);
      },
    }, "0.2.70")).toThrow(/version is 0\.2\.71; expected release 0\.2\.70/);
  });
});

describe("verifyDownloadedDmg", () => {
  test("requires built-in codesign and Gatekeeper on the DMG", () => {
    const dmgPath = "/tmp/OpenScout-0.2.70.dmg";
    const calls: Array<{ command: string; args: string[] }> = [];

    verifyDownloadedDmg(dmgPath, {
      run: (command, args) => {
        calls.push({ command, args: [...args] });
        return ok();
      },
    });

    expect(calls).toEqual([
      { command: "codesign", args: ["--verify", "--strict", dmgPath] },
      {
        command: "spctl",
        args: ["--assess", "--type", "open", "--context", "context:primary-signature", "-vv", dmgPath],
      },
    ]);
  });

  test("fails closed when Gatekeeper rejects the DMG", () => {
    expect(() => verifyDownloadedDmg("/tmp/OpenScout.dmg", {
      run: (command, args) => {
        if (command === "codesign") return ok();
        if (command === "spctl") return failed("rejected");
        return failed(`unexpected ${command} ${args.join(" ")}`);
      },
    })).toThrow(/Gatekeeper rejected/);
  });
});

describe("processIdsForInstalledApp", () => {
  test("matches only executables inside the installed app path", () => {
    const appPath = "/Applications/OpenScout.app";
    const output = [
      "  111 /Applications/OpenScout.app/Contents/MacOS/Scout",
      "  222 /Applications/OpenScout.app/Contents/Library/LoginItems/ScoutMenu.app/Contents/MacOS/ScoutMenu",
      "  333 /Users/dev/openscout/.build/release/Scout",
      "  444 /opt/homebrew/bin/Scout",
    ].join("\n");
    expect(processIdsForInstalledApp(output, appPath)).toEqual([111, 222]);
  });
});


describe("processIdsForMenuOutsideApp", () => {
  test("matches only ScoutMenu helpers outside the installed app path", () => {
    const appPath = "/Applications/OpenScout.app";
    const output = [
      "  111 /Applications/OpenScout.app/Contents/MacOS/Scout",
      "  222 /Applications/OpenScout.app/Contents/Library/LoginItems/ScoutMenu.app/Contents/MacOS/ScoutMenu",
      "  333 /Users/dev/openscout/apps/macos/dist/Scout.app/Contents/Library/LoginItems/ScoutMenu.app/Contents/MacOS/ScoutMenu",
      "  444 /opt/homebrew/bin/Scout",
    ].join("\n");
    expect(processIdsForMenuOutsideApp(output, appPath)).toEqual([333]);
  });
});
describe("runInstallCommand", () => {
  test("a local candidate reuses verification and replacement without a network release", async () => {
    const world = createWorld({ installed: true });
    const dmg = join(world.root, "candidate.dmg");
    const receipt = join(world.root, "receipt.json");
    writeFileSync(dmg, world.body);
    const metadata = {
      schema: "openscout-native-candidate-v1", version: "0.2.70",
      source: { repository: "arach/openscout", commit: "a".repeat(40) },
      verification: { release: true, team: OPENSCOUT_SIGNING_TEAM_ID },
      artifact: { size: world.body.length, sha256: sha256(world.body).slice(7) },
    };
    writeFileSync(receipt, JSON.stringify(metadata));
    const deps = createHarness(world);
    deps.fetch = async () => { throw new Error("Candidate must not contact GitHub"); };
    const result = captureContext();
    await runInstallCommand(result.context, ["legacy", "--candidate", receipt, "--dmg", dmg], deps);
    expect(parseJsonOutput(result.stdout).installed).toBe("0.2.70");
    // The bundle it wrote is ledgered as a local candidate, not a release.
    expect(world.recorded).toEqual([expect.objectContaining({
      kind: "app", owner: "openscout", targetPath: world.appPath, source: "local", version: "0.2.70",
    })]);
    expect(world.calls.some(c => c.command === "codesign")).toBe(true);
    expect(world.calls.some(c => c.command === "spctl")).toBe(true);
    // The current repository name is accepted alongside the former one; any other is not.
    writeFileSync(receipt, JSON.stringify({ ...metadata, source: { ...metadata.source, repository: "openscout-app/scout-apps" } }));
    expect(loadInstallCandidate(receipt, dmg).tag_name).toBe("v0.2.70");
    writeFileSync(receipt, JSON.stringify({ ...metadata, source: { ...metadata.source, repository: "someone/else" } }));
    expect(() => loadInstallCandidate(receipt, dmg)).toThrow(/Invalid/);
    writeFileSync(receipt, JSON.stringify(metadata));
    writeFileSync(dmg, "corrupted bytes");
    expect(() => loadInstallCandidate(receipt, dmg)).toThrow(/mismatch/);
    metadata.verification.team = "WRONG";
    writeFileSync(receipt, JSON.stringify(metadata));
    expect(() => loadInstallCandidate(receipt, dmg)).toThrow(/Invalid/);
    expect(() => parseInstallArgs(["--candidate", receipt])).toThrow(/together/);
    expect(() => parseInstallArgs(["--candidate", receipt, "--dmg", dmg, "--version", "v0.2.70"])).toThrow(/either/);
  });
  test("rejects non-macOS hosts", async () => {
    const { context } = captureContext();
    await expect(runInstallCommand(context, ["legacy"], { platform: "linux" })).rejects.toThrow(
      /only supported on macOS/,
    );
  });

  test("prints help without contacting GitHub", async () => {
    const { context, stdout } = captureContext("plain");
    await runInstallCommand(context, ["legacy", "--help"], {
      platform: "linux",
      fetch: async () => {
        throw new Error("should not fetch");
      },
    });
    expect(stdout.join("\n")).toContain("scout install");
  });

  test("reports check JSON for not installed, up to date, and update available", async () => {
    const world = createWorld();
    const deps = createHarness(world);

    const missing = captureContext();
    await runInstallCommand(missing.context, ["legacy", "--check"], deps);
    expect(parseJsonOutput(missing.stdout)).toEqual({
      action: "check",
      status: "not-installed",
      installed: null,
      target: "0.2.70",
      bundlePath: world.appPath,
      message: "Scout.app is not installed — run `scout desktop install legacy`.",
    });

    mkdirSync(join(world.appPath, "Contents"), { recursive: true });
    writeFileSync(join(world.appPath, "Contents", "Info.plist"), "old");
    const update = captureContext();
    await runInstallCommand(update.context, ["legacy", "--check"], deps);
    expect(parseJsonOutput(update.stdout).status).toBe("update-available");

    writeFileSync(join(world.appPath, "Contents", "Info.plist"), "new");
    const current = captureContext();
    await runInstallCommand(current.context, ["legacy", "--check"], deps);
    expect(parseJsonOutput(current.stdout)).toMatchObject({
      action: "check",
      status: "up-to-date",
      installed: "0.2.70",
      target: "0.2.70",
    });
  });

  test("reports repair-needed instead of trusting an invalid current-version bundle", async () => {
    const world = createWorld({ installed: true });
    writeFileSync(join(world.appPath, "Contents", "Info.plist"), "new");
    const { context, stdout } = captureContext();
    await runInstallCommand(context, ["legacy", "--check"], createHarness(world, { failNthDeepVerify: 1 }));
    expect(parseJsonOutput(stdout)).toMatchObject({
      action: "check",
      status: "repair-needed",
      installed: "0.2.70",
      target: "0.2.70",
    });
  });

  test("skips download when the requested version is already installed", async () => {
    const world = createWorld({ installed: true });
    writeFileSync(join(world.appPath, "Contents", "Info.plist"), "new");
    const { context, stdout } = captureContext();
    await runInstallCommand(context, ["legacy"], createHarness(world));
    expect(parseJsonOutput(stdout)).toMatchObject({
      action: "install",
      status: "up-to-date",
      installed: "0.2.70",
      target: "0.2.70",
    });
    expect(world.calls.some((call) => call.command === "hdiutil")).toBe(false);
    // An already-current copy may have been installed by hand: no ownership claimed.
    expect(world.recorded).toEqual([]);
  });

  test("an up-to-date --candidate run claims no ownership and records no provenance", async () => {
    const world = createWorld({ installed: true });
    writeFileSync(join(world.appPath, "Contents", "Info.plist"), "new");
    const dmg = join(world.root, "candidate.dmg");
    const receipt = join(world.root, "receipt.json");
    writeFileSync(dmg, world.body);
    writeFileSync(receipt, JSON.stringify({
      schema: "openscout-native-candidate-v1", version: "0.2.70",
      source: { repository: "arach/openscout", commit: "a".repeat(40) },
      verification: { release: true, team: OPENSCOUT_SIGNING_TEAM_ID },
      artifact: { size: world.body.length, sha256: sha256(world.body).slice(7) },
    }));
    const { context, stdout } = captureContext();
    await runInstallCommand(context, ["legacy", "--candidate", receipt, "--dmg", dmg], createHarness(world));
    expect(parseJsonOutput(stdout).status).toBe("up-to-date");
    expect(world.recorded).toEqual([]);
  });

  test("repairs rather than skipping an invalid current-version bundle", async () => {
    const world = createWorld({ installed: true });
    writeFileSync(join(world.appPath, "Contents", "Info.plist"), "new");
    const { context, stdout, stderr } = captureContext();
    await runInstallCommand(context, ["legacy"], createHarness(world, { failNthDeepVerify: 1 }));
    expect(parseJsonOutput(stdout)).toMatchObject({
      action: "install",
      status: "updated",
      installed: "0.2.70",
    });
    expect(parseJsonOutput(stdout).message).toContain("Repaired Scout.app 0.2.70");
    expect(stderr.join("\n")).toContain("failed verification; repairing");
    expect(world.calls.some((call) => call.command === "hdiutil" && call.args[0] === "attach")).toBe(true);
  });

  test("holds an exclusive destination lock and fails cleanly on contention", async () => {
    const world = createWorld();
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, { lock: failed("lock held") }),
    )).rejects.toThrow(/another scout install is already updating/);
    expect(world.calls.some((call) => (
      call.command === "/usr/bin/shlock"
      && call.args[0] === "-f"
      && call.args[1] === `${world.appPath}.openscout-install.lock`
      && call.args[2] === "-p"
    ))).toBe(true);
    expect(world.calls.some((call) => call.command === "hdiutil")).toBe(false);
    expect(existsSync(world.appPath)).toBe(false);
  });

  test("installs a verified Scout.app transactionally and preserves JSON output", async () => {
    const world = createWorld();
    const { context, stdout } = captureContext();
    await runInstallCommand(context, ["legacy"], createHarness(world));

    expect(parseJsonOutput(stdout)).toEqual({
      action: "install",
      status: "installed",
      installed: "0.2.70",
      target: "0.2.70",
      bundlePath: world.appPath,
      message: `Installed Scout.app 0.2.70 → ${world.appPath}`,
    });
    expect(existsSync(join(world.appPath, "Contents", "Info.plist"))).toBe(true);
    expect(existsSync(`${world.appPath}.openscout-install.lock`)).toBe(false);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("new");
    expect(world.calls.some((call) => call.command === "xattr")).toBe(false);
    expect(world.calls.some((call) => call.args.includes("-noverify"))).toBe(false);
    expect(world.calls.some((call) => call.command === "xcrun")).toBe(false);
    expect(world.calls.some((call) => call.command === "pgrep" || call.command === "pkill")).toBe(false);
    const dmgVerifyIndex = world.calls.findIndex((call) => (
      call.command === "codesign" && call.args[0] === "--verify" && !call.args.includes("--deep")
    ));
    const dmgSpctlIndex = world.calls.findIndex((call) => (
      call.command === "spctl" && call.args.includes("open")
    ));
    const attachIndex = world.calls.findIndex((call) => call.command === "hdiutil" && call.args[0] === "attach");
    expect(dmgVerifyIndex).toBeGreaterThanOrEqual(0);
    expect(dmgSpctlIndex).toBeGreaterThanOrEqual(0);
    expect(attachIndex).toBeGreaterThan(dmgSpctlIndex);
    expect(attachIndex).toBeGreaterThan(dmgVerifyIndex);
  });

  test("falls back to gh when the GitHub API fetch fails", async () => {
    const world = createWorld();
    const { context, stdout } = captureContext();
    await runInstallCommand(context, ["legacy"], createHarness(world, { fetchRelease: "fail" }));
    expect(world.calls.some((call) => call.command === "gh")).toBe(true);
    expect(parseJsonOutput(stdout).status).toBe("installed");
    expect(world.recorded).toEqual([expect.objectContaining({ kind: "app", targetPath: world.appPath, source: "release" })]);
  });

  test("rejects a Gatekeeper-failed DMG before mounting", async () => {
    const world = createWorld();
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, { dmgSpctl: failed("DMG rejected") }),
    )).rejects.toThrow(/Gatekeeper rejected/);
    expect(world.calls.some((call) => call.command === "hdiutil")).toBe(false);
    expect(existsSync(world.appPath)).toBe(false);
  });

  test("rejects a digest mismatch before mounting", async () => {
    const world = createWorld();
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, { downloadBody: Buffer.alloc(world.body.length, 7) }),
    )).rejects.toThrow(/digest mismatch/);
    expect(world.calls.some((call) => call.command === "hdiutil")).toBe(false);
    expect(existsSync(world.appPath)).toBe(false);
  });

  test("installs a pre-rename DMG payload under the current bundle name", async () => {
    const world = createWorld();
    const { context } = captureContext();

    // Every release up to 0.2.105 ships `OpenScout.app`; `--version v0.2.103`
    // must still work, and must land as Scout.app like any other install.
    await runInstallCommand(context, ["legacy"], createHarness(world, { attachAppName: "OpenScout.app" }));

    expect(world.appPath.endsWith("/Scout.app")).toBe(true);
    expect(existsSync(world.appPath)).toBe(true);
    expect(existsSync(world.legacyAppPath)).toBe(false);
  });

  test("retires the pre-rename bundle once the new one is installed", async () => {
    const world = createWorld({ legacyInstalled: true });
    const { context } = captureContext();

    await runInstallCommand(context, ["legacy"], createHarness(world));

    expect(existsSync(world.appPath)).toBe(true);
    // Both carry app.openscout.scout, so leaving it behind gives
    // LaunchServices two candidates and the operator two menu helpers.
    expect(existsSync(world.legacyAppPath)).toBe(false);
  });

  test("stops and relaunches when the pre-rename bundle was the running copy", async () => {
    const world = createWorld({ legacyInstalled: true });
    const { context } = captureContext();

    // `stopRunningApp` only knows the new path, so without the retirement pass
    // this install would leave the old app running and never relaunch.
    await runInstallCommand(context, ["legacy"], createHarness(world, { legacyRunning: true }));

    expect(world.calls.some((call) => call.command === "kill" && call.args.includes("789"))).toBe(true);
    expect(existsSync(world.legacyAppPath)).toBe(false);
    expect(world.calls.some((call) => call.command === "open" && call.args[0] === world.appPath)).toBe(true);
  });

  test("retains a legacy app that survives KILL and skips relaunch", async () => {
    const world = createWorld({ legacyInstalled: true });
    const { context, stdout, stderr } = captureContext();
    await runInstallCommand(context, ["legacy"], createHarness(world, {
      legacyRunning: true, legacyKillFails: true,
    }));
    expect(existsSync(world.appPath)).toBe(true);
    expect(existsSync(world.legacyAppPath)).toBe(true);
    expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "-9" && call.args[1] === "789")).toBe(true);
    expect(world.calls.some((call) => call.command === "open")).toBe(false);
    expect(stderr.join("\n")).toContain("automatic relaunch skipped");
    expect(parseJsonOutput(stdout).message).toContain("cleanup incomplete");
  });

  test("keeps the pre-rename bundle when the install fails", async () => {
    const world = createWorld({ legacyInstalled: true });
    const { context } = captureContext();

    await expect(runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, { spctl: failed("Gatekeeper rejected") }),
    )).rejects.toThrow();

    // Retirement runs only after the replacement is staged, moved and
    // verified — a failed install must never cost the operator their app.
    expect(existsSync(world.legacyAppPath)).toBe(true);
  });

  test("still enforces exact size when GitHub omits the digest", async () => {
    const world = createWorld({ digest: null });
    world.release.assets = world.release.assets.map((asset) => ({
      ...asset,
      digest: null,
      size: world.body.length + 4,
    }));
    const { context } = captureContext();
    await expect(runInstallCommand(context, ["legacy"], createHarness(world))).rejects.toThrow(/size mismatch/);
  });

  test("requires a Scout.app or legacy OpenScout.app in the mounted image", async () => {
    const world = createWorld();
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, { attachAppName: "Other.app" }),
    )).rejects.toThrow(/no Scout\.app or OpenScout\.app found/);
    expect(existsSync(world.appPath)).toBe(false);
  });

  test("does not replace an installed app when verification fails", async () => {
    const world = createWorld({ installed: true });
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy", "--force"],
      createHarness(world, { codesignVerify: failed("signature invalid") }),
    )).rejects.toThrow(/codesign --verify --deep --strict/);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("old");
    expect(world.calls.some((call) => call.command === "osascript")).toBe(false);
  });

  test("rejects a signed bundle whose version does not match the release tag", async () => {
    const world = createWorld({ installed: true });
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy", "--force"],
      createHarness(world, { mountedPlistBody: "wrong-version" }),
    )).rejects.toThrow(/version is 0\.2\.71; expected release 0\.2\.70/);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("old");
    expect(world.calls.some((call) => call.command === "ps")).toBe(false);
  });

  test("stops a running app before replacing it and relaunches afterwards", async () => {
    const world = createWorld({ installed: true });
    let destMoved = false;
    const { context, stdout } = captureContext();
    await runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, {
        running: true,
        renameSync: (from, to) => {
          if (from === world.appPath) {
            expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "123")).toBe(true);
            expect(world.calls.some((call) => call.command === "codesign")).toBe(true);
            destMoved = true;
          }
          renameSync(from, to);
        },
      }),
    );
    expect(destMoved).toBe(true);
    expect(parseJsonOutput(stdout).message).toContain("(relaunched)");
    expect(world.calls.some((call) => call.command === "open" && call.args[0] === world.appPath)).toBe(true);
    expect(world.calls.some((call) => call.command === "osascript")).toBe(false);
    expect(world.calls.some((call) => call.command === "pgrep" || call.command === "pkill")).toBe(false);
    expect(world.calls.some((call) => call.command === "ps")).toBe(true);
    const verifyIndex = world.calls.findIndex((call) => (
      call.command === "codesign" && call.args.includes("--deep")
    ));
    const termIndex = world.calls.findIndex((call) => call.command === "kill");
    expect(verifyIndex).toBeGreaterThanOrEqual(0);
    expect(termIndex).toBeGreaterThan(verifyIndex);
  });

  test("stops stale menu helpers outside the installed app before replacing it", async () => {
    const world = createWorld({ installed: true });
    const { context, stdout } = captureContext();
    await runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, { staleMenuRunning: true }),
    );
    expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "456")).toBe(true);
    expect(world.calls.some((call) => call.command === "open")).toBe(false);
    expect(parseJsonOutput(stdout).message).not.toContain("(relaunched)");
  });

  test("stops stale menu helpers alongside a running installed app", async () => {
    const world = createWorld({ installed: true });
    const { context, stdout } = captureContext();
    await runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, { running: true, staleMenuRunning: true }),
    );
    expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "123")).toBe(true);
    expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "456")).toBe(true);
    expect(parseJsonOutput(stdout).message).toContain("(relaunched)");
  });



  test("force-stops remaining processes by installed-app pid, not process name", async () => {
    const world = createWorld({ installed: true });
    const { context } = captureContext();
    await runInstallCommand(
      context,
      ["legacy", "--no-restart"],
      createHarness(world, { running: true, termStops: false }),
    );
    expect(world.calls.some((call) => call.command === "pkill")).toBe(false);
    expect(world.calls.some((call) => call.command === "pgrep")).toBe(false);
    expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "123")).toBe(true);
    expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "-9")).toBe(true);
  });

  test("fails closed when initial process inspection fails", async () => {
    const world = createWorld({ installed: true });
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy", "--force"],
      createHarness(world, { running: true, psFailuresAt: [1] }),
    )).rejects.toThrow(/could not inspect running Scout processes/);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("old");
  });

  test("fails closed when process inspection fails after TERM", async () => {
    const world = createWorld({ installed: true });
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy", "--force"],
      createHarness(world, { running: true, psFailuresAt: [2] }),
    )).rejects.toThrow(/could not inspect running Scout processes/);
    expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "123")).toBe(true);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("old");
  });

  test("leaves a running app stopped without relaunching when --no-restart is set", async () => {
    const world = createWorld({ installed: true });
    const { context, stdout } = captureContext();
    await runInstallCommand(context, ["legacy", "--no-restart"], createHarness(world, { running: true }));
    expect(world.calls.some((call) => call.command === "kill" && call.args[0] === "123")).toBe(true);
    expect(world.calls.some((call) => call.command === "osascript")).toBe(false);
    expect(world.calls.some((call) => call.command === "open")).toBe(false);
    expect(parseJsonOutput(stdout).message).toContain("restart Scout");
  });

  test("opens only the installed path and reports no relaunch when open fails", async () => {
    const world = createWorld({ installed: true });
    const { context, stdout } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, { running: true, open: failed("LaunchServices failed") }),
    )).rejects.toThrow(/could not relaunch/);
    expect(stdout).toHaveLength(0);
    expect(world.calls.filter((call) => call.command === "open")).toEqual([
      { command: "open", args: [world.appPath] },
    ]);
    expect(world.calls.some((call) => call.command === "osascript" || call.args.includes("-b"))).toBe(false);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("new");
  });

  test("rolls back to the previous app when replacement fails", async () => {
    const world = createWorld({ installed: true });
    const stagedPath = join(world.workDir, OPENSCOUT_APP_NAME);
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy", "--force"],
      createHarness(world, {
        renameSync: (from, to) => {
          if (from === stagedPath) {
            const error = new Error("cross-device link") as NodeJS.ErrnoException;
            error.code = "EXDEV";
            throw error;
          }
          renameSync(from, to);
        },
        ditto: (source, destination, count) => {
          if (count === 1) {
            cpSync(source, destination, { recursive: true });
            return ok();
          }
          return failed("ditto failed");
        },
      }),
    )).rejects.toThrow(/ditto failed/);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("old");
    expect(existsSync(`${world.appPath}.openscout-previous`)).toBe(false);
  });

  test("keeps a verified destination and removes a crash-left backup", async () => {
    const world = createWorld({ installed: true });
    const backupPath = `${world.appPath}.openscout-previous`;
    writeFileSync(join(world.appPath, "Contents", "Info.plist"), "new");
    mkdirSync(join(backupPath, "Contents"), { recursive: true });
    writeFileSync(join(backupPath, "Contents", "Info.plist"), "old");
    const { context, stdout } = captureContext();

    await runInstallCommand(context, ["legacy"], createHarness(world));

    expect(parseJsonOutput(stdout).status).toBe("up-to-date");
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("new");
    expect(existsSync(backupPath)).toBe(false);
    expect(world.calls.some((call) => call.command === "hdiutil")).toBe(false);
  });

  test("restores a verified backup when a crash-left destination is invalid", async () => {
    const world = createWorld({ installed: true });
    const backupPath = `${world.appPath}.openscout-previous`;
    writeFileSync(join(world.appPath, "Contents", "Info.plist"), "partial");
    mkdirSync(join(backupPath, "Contents"), { recursive: true });
    writeFileSync(join(backupPath, "Contents", "Info.plist"), "old");
    world.release = {
      tag_name: "v0.2.69",
      name: "OpenScout v0.2.69",
      assets: [releaseAsset("OpenScout-0.2.69.dmg", {
        size: world.body.length,
        digest: sha256(world.body),
      })],
    };
    const { context, stdout } = captureContext();

    await runInstallCommand(context, ["legacy"], createHarness(world, { failNthDeepVerify: 1 }));

    expect(parseJsonOutput(stdout).status).toBe("up-to-date");
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("old");
    expect(existsSync(backupPath)).toBe(false);
    expect(world.calls.some((call) => call.command === "hdiutil")).toBe(false);
  });

  test("removes a partial destination when there was no prior app", async () => {
    const world = createWorld();
    const stagedPath = join(world.workDir, OPENSCOUT_APP_NAME);
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy"],
      createHarness(world, {
        renameSync: (from, to) => {
          if (from === stagedPath) {
            const error = new Error("cross-device link") as NodeJS.ErrnoException;
            error.code = "EXDEV";
            throw error;
          }
          renameSync(from, to);
        },
        ditto: (source, destination, count) => {
          if (count === 1) {
            cpSync(source, destination, { recursive: true });
            return ok();
          }
          mkdirSync(join(destination, "Contents"), { recursive: true });
          writeFileSync(join(destination, "Contents", "Info.plist"), "partial");
          return failed("ditto failed");
        },
      }),
    )).rejects.toThrow(/ditto failed/);
    expect(existsSync(world.appPath)).toBe(false);
  });

  test("verifies the final copied app before deleting the previous backup", async () => {
    const world = createWorld({ installed: true });
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy", "--force"],
      createHarness(world, { failNthDeepVerify: 2 }),
    )).rejects.toThrow(/codesign --verify --deep --strict/);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("old");
    expect(existsSync(`${world.appPath}.openscout-previous`)).toBe(false);
  });

  test("does not roll back a verified new app when post-commit backup cleanup fails", async () => {
    const world = createWorld({ installed: true });
    const backupPath = `${world.appPath}.openscout-previous`;
    const { context } = captureContext();
    await expect(runInstallCommand(
      context,
      ["legacy", "--force"],
      createHarness(world, {
        rmSync: (path, options) => {
          if (path === backupPath) throw new Error("backup cleanup denied");
          rmSync(path, options);
        },
      }),
    )).rejects.toThrow(/backup cleanup denied/);
    expect(readFileSync(join(world.appPath, "Contents", "Info.plist"), "utf8")).toBe("new");
    expect(readFileSync(join(backupPath, "Contents", "Info.plist"), "utf8")).toBe("old");
  });

  test("does not suggest running the CLI with sudo on a permission error", async () => {
    const world = createWorld({ installed: true });
    const { context } = captureContext();
    try {
      await runInstallCommand(
        context,
        ["legacy", "--force"],
        createHarness(world, {
          renameSync: (from, to) => {
            if (from === world.appPath) {
              const error = new Error("EACCES") as NodeJS.ErrnoException;
              error.code = "EACCES";
              throw error;
            }
            renameSync(from, to);
          },
        }),
      );
      throw new Error("expected permission failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ScoutCliError);
      expect((error as Error).message).toContain("permission denied");
      expect((error as Error).message).not.toContain("sudo");
    }
  });

  test("never clears quarantine attributes", async () => {
    const world = createWorld();
    const { context } = captureContext();
    await runInstallCommand(context, ["legacy"], createHarness(world));
    expect(world.calls.map((call) => call.command)).not.toContain("xattr");
    expect(JSON.stringify(world.calls)).not.toContain("com.apple.quarantine");
    expect(JSON.stringify(world.calls)).not.toContain("stapler");
  });
});

const DESKTOP_DMG = "Scout-Desktop-0.2.70-arm64.dmg";

type DesktopWorld = World & {
  /** `<Applications>/Scout.app`: where Scout Desktop installs. */
  desktopPath: string;
  /** `<Applications>/Scout Desktop.app`: Scout Desktop's earlier filename. */
  legacyDesktopPath: string;
};

/**
 * Scout Desktop at `<root>/Applications/Scout.app`. The retired Swift app,
 * which used the same path, is placed at `<root>/Legacy/Scout.app` so both can
 * be installed in one world; a bundle's id comes from an `id:<bundle id>`
 * marker in its Info.plist, else from where it is (see desktopHarness).
 */
function desktopWorld(input: Parameters<typeof createWorld>[0] = {}): DesktopWorld {
  const body = Buffer.from("signed-openscout-dmg");
  const digest = sha256(body);
  const world = createWorld({
    ...input,
    installed: false,
    assets: input.assets ?? [
      releaseAsset("OpenScout-0.2.70.dmg", { size: body.length, digest }),
      releaseAsset("OpenScout.dmg", { size: body.length, digest }),
      releaseAsset(DESKTOP_DMG, { size: body.length, digest }),
    ],
  });
  const legacyAppPath = join(world.root, "Legacy", OPENSCOUT_APP_NAME);
  if (input.installed) {
    mkdirSync(join(legacyAppPath, "Contents"), { recursive: true });
    writeFileSync(join(legacyAppPath, "Contents", "Info.plist"), "old");
  }
  return {
    ...world,
    appPath: legacyAppPath,
    desktopPath: join(world.root, "Applications", SCOUT_DESKTOP_APP_NAME),
    legacyDesktopPath: join(world.root, "Applications", "Scout Desktop.app"),
  };
}

function writeBundle(path: string, body: string) {
  mkdirSync(join(path, "Contents"), { recursive: true });
  writeFileSync(join(path, "Contents", "Info.plist"), body);
}

function installDesktop(world: DesktopWorld, version = "old", path = world.desktopPath) {
  writeBundle(path, version);
}

const FEED_PREFIX = "https://github.com/openscout-app/scout/releases/download/";

function feedFor(version = "0.2.70", asset = DESKTOP_DMG, extra: Record<string, unknown> = {}) {
  return { version, url: `${FEED_PREFIX}v${version}/${asset}`, ...extra };
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/**
 * The Scout.app harness, with Scout Desktop's bundle id and signature for the
 * Desktop paths and the staging area, and the Desktop release feed.
 */
function desktopHarness(
  world: DesktopWorld,
  input: Parameters<typeof createHarness>[1] & {
    desktopIdentifier?: string;
    /** The feed body: an object (served as JSON), a raw string, or an HTTP failure. */
    feed?: unknown;
  } = {},
): ScoutInstallDependencies {
  const base = createHarness(world, { attachAppName: SCOUT_DESKTOP_APP_NAME, ...input });
  const identifier = input.desktopIdentifier ?? SCOUT_DESKTOP_BUNDLE_ID;
  const feed = input.feed === undefined ? feedFor() : input.feed;
  const idFor = (bundlePath: string): string | null => {
    const plist = join(bundlePath, "Contents", "Info.plist");
    const marker = existsSync(plist) ? /id:(\S+)/.exec(readFileSync(plist, "utf8"))?.[1] : undefined;
    if (marker) return marker;
    if ([world.desktopPath, world.legacyDesktopPath, world.workDir].some((root) => isUnder(bundlePath, root))) {
      return identifier;
    }
    return null;
  };
  return {
    ...base,
    appPath: undefined,
    appPaths: { desktop: world.desktopPath, legacy: world.appPath },
    arch: "arm64",
    fetch: async (url, init) => {
      const href = String(url);
      if (href === SCOUT_DESKTOP_RELEASE_FEED_URL) {
        world.fetched.push(href);
        if (feed === "http-503") return new Response("unavailable", { status: 503 });
        return new Response(typeof feed === "string" ? feed : JSON.stringify(feed), { status: 200 });
      }
      if (href.startsWith(FEED_PREFIX)) {
        world.fetched.push(href);
        return new Response(Uint8Array.from(input.downloadBody ?? world.body), { status: 200 });
      }
      return required(base.fetch, "base.fetch")(url, init);
    },
    run: (command, args) => {
      const target = args.at(-1) ?? "";
      const bundle = target.endsWith("/Contents/Info.plist") ? target.slice(0, -"/Contents/Info.plist".length) : target;
      if (command === "plutil" && args[1] === "CFBundleIdentifier" && existsSync(target)
        && readFileSync(target, "utf8").includes("id:unreadable")) {
        return failed("Could not extract value");
      }
      const id = (command === "plutil" && args[1] === "CFBundleIdentifier") || (command === "codesign" && args[0] === "-dvv")
        ? idFor(bundle)
        : null;
      if (id && command === "plutil") {
        if (!existsSync(target)) return required(base.run, "base.run")(command, args);
        world.calls.push({ command, args: [...args] });
        return ok(`${id}\n`);
      }
      if (id && command === "codesign") {
        world.calls.push({ command, args: [...args] });
        return { status: 0, stdout: "", stderr: codesignDetails({ identifier: id }) };
      }
      return required(base.run, "base.run")(command, args);
    },
  };
}

function downloaded(world: World): string[] {
  return world.calls
    .filter((call) => call.command === "hdiutil" && call.args[0] === "attach")
    .map((call) => required(call.args[1].split("/").at(-1), "call.args"));
}

describe("Desktop helper handoff during CLI installation", () => {
  const desk = "ScoutDesk.app/Contents/MacOS/scout-desk";
  const computer = "ScoutComputer.app/Contents/MacOS/ScoutComputerAgent";

  for (const [name, relative, previous] of [
    ["Desk", desk, false],
    ["Computer agent", computer, false],
    ["Desk at the previous path", desk, true],
    ["Computer at the previous path", computer, true],
  ] as const) {
    test(`defers without signaling ${name}, even with --force`, async () => {
      const world = desktopWorld();
      const path = previous ? world.legacyDesktopPath : world.desktopPath;
      installDesktop(world, "old", path);
      const deps = desktopHarness(world);
      const run = required(deps.run, "deps.run");
      const signals: string[] = [];
      deps.run = (command, args) => {
        if (command === "ps") return ok(signals.length ? "" : `  701 ${path}/Contents/Library/LoginItems/${relative}\n`);
        if (command === "kill") { signals.push(args.join(" ")); return ok(); }
        return run(command, args);
      };
      const error = await runAppInstallCommand(captureContext().context, ["--force"], deps)
        .then(() => "", (cause: Error) => cause.message);
      expect(signals).toEqual([]);
      expect(error).toContain("Scout helper");
      expect(readFileSync(join(path, "Contents", "Info.plist"), "utf8")).toBe("old");
      if (previous) expect(existsSync(world.desktopPath)).toBe(false);
      expect(downloaded(world)).toEqual([]);
    });
  }

  test("a helper starting during staging prevents replacement", async () => {
    const world = desktopWorld();
    installDesktop(world);
    const deps = desktopHarness(world);
    const run = required(deps.run, "deps.run");
    const signals: string[] = [];
    deps.run = (command, args) => {
      if (command === "ps" && downloaded(world).length) {
        return ok(signals.length ? "" : `  702 ${world.desktopPath}/Contents/Library/LoginItems/${desk}\n`);
      }
      if (command === "kill") { signals.push(args.join(" ")); return ok(); }
      return run(command, args);
    };
    await expect(runAppInstallCommand(captureContext().context, [], deps)).rejects.toThrow("Scout helper");
    expect(signals).toEqual([]);
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("old");
  });

  test("a helper starting while the app quits is never signaled on retry", async () => {
    const world = desktopWorld();
    installDesktop(world);
    const deps = desktopHarness(world);
    const run = required(deps.run, "deps.run");
    const signals: string[] = [];
    deps.run = (command, args) => {
      if (command === "ps") {
        return ok(signals.length
          ? `  702 ${world.desktopPath}/Contents/Library/LoginItems/${desk}\n`
          : `  701 ${world.desktopPath}/Contents/MacOS/Scout\n`);
      }
      if (command === "kill") { signals.push(args.join(" ")); return ok(); }
      return run(command, args);
    };
    await expect(runAppInstallCommand(captureContext().context, [], deps)).rejects.toThrow("Scout helper");
    expect(signals).toEqual(["701"]);
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("old");
  });

  test("a live helper in the backup prevents crash recovery from removing its bundle", async () => {
    const world = desktopWorld();
    const backup = world.desktopPath + ".openscout-previous";
    installDesktop(world);
    installDesktop(world, "old", backup);
    const deps = desktopHarness(world);
    const run = required(deps.run, "deps.run");
    deps.run = (command, args) => command === "ps"
      ? ok(`  704 ${backup}/Contents/Library/LoginItems/${computer}\n`)
      : run(command, args);
    await expect(runAppInstallCommand(captureContext().context, [], deps)).rejects.toThrow("Scout helper");
    expect(existsSync(backup)).toBe(true);
    expect(world.calls.some(call => call.command === "kill")).toBe(false);
  });

  for (const [phase, failVerification, inspectFails] of [
    ["rollback", true, false],
    ["backup cleanup", false, false],
    ["rollback with unavailable process list", true, true],
    ["backup cleanup with unavailable process list", false, true],
  ] as const) {
    test(`preserves both bundles during ${phase} when final verification races a helper`, async () => {
      const world = desktopWorld();
      const backup = world.desktopPath + ".openscout-previous";
      installDesktop(world);
      const deps = desktopHarness(world);
      const run = required(deps.run, "deps.run");
      let verifying = false;
      deps.run = (command, args) => {
        if (command === "codesign" && args.includes("--deep") && args.at(-1) === world.desktopPath) {
          verifying = true;
          if (failVerification) return failed("signature invalid");
        }
        if (command === "ps" && verifying) {
          const bundle = failVerification ? world.desktopPath : backup;
          return inspectFails ? failed("ps unavailable")
            : ok(`  703 ${bundle}/Contents/Library/LoginItems/${desk}\n`);
        }
        return run(command, args);
      };
      const { context, stdout, stderr } = captureContext();
      const detail = inspectFails ? "could not inspect" : "Scout helper";
      const install = runAppInstallCommand(context, ["--force"], deps);
      if (failVerification) {
        await expect(install).rejects.toThrow(detail);
        expect(world.recorded).toHaveLength(0);
      } else {
        await install;
        expect(parseJsonOutput(stdout).message).toContain("backup cleanup deferred");
        expect(stderr.join("\n")).toContain(detail);
        expect(world.recorded).toEqual([expect.objectContaining({ targetPath: world.desktopPath })]);
      }
      expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("new");
      expect(readFileSync(join(backup, "Contents", "Info.plist"), "utf8")).toBe("old");
      expect(world.calls.some(call => call.command === "kill" || call.command === "open")).toBe(false);
      if (!failVerification) {
        const retry = captureContext();
        await runAppInstallCommand(retry.context, [], desktopHarness(world));
        expect(parseJsonOutput(retry.stdout).status).toBe("up-to-date");
        expect(existsSync(backup)).toBe(false);
        expect(world.recorded).toHaveLength(1);
      }
    });
  }

  test("an unknown process list after staging leaves the installed app in place", async () => {
    const world = desktopWorld();
    installDesktop(world);
    const deps = desktopHarness(world, { psFailuresAt: [2] });
    await expect(runAppInstallCommand(captureContext().context, [], deps)).rejects.toThrow("could not inspect");
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("old");
    expect(world.calls.some(call => call.command === "kill")).toBe(false);
  });

  test("a verified up-to-date app needs no helper check", async () => {
    const world = desktopWorld();
    installDesktop(world, "new");
    const deps = desktopHarness(world, { psFailuresAt: [1] });
    const { context, stdout } = captureContext();
    await runAppInstallCommand(context, [], deps);
    expect(parseJsonOutput(stdout).status).toBe("up-to-date");
    expect(downloaded(world)).toEqual([]);
  });

  test("a foreign helper at the previous Desktop filename is left alone", async () => {
    const world = desktopWorld();
    installDesktop(world, "id:com.example.other", world.legacyDesktopPath);
    const deps = desktopHarness(world);
    const run = required(deps.run, "deps.run");
    deps.run = (command, args) => command === "ps"
      ? ok(`  705 ${world.legacyDesktopPath}/Contents/Library/LoginItems/${desk}\n`)
      : run(command, args);
    await runAppInstallCommand(captureContext().context, [], deps);
    expect(world.calls.some(call => call.command === "kill")).toBe(false);
    expect(existsSync(world.legacyDesktopPath)).toBe(true);
    expect(existsSync(world.desktopPath)).toBe(true);
  });

  test("an unrelated helper in a different bundle does not block installation", async () => {
    const world = desktopWorld();
    const deps = desktopHarness(world);
    const run = required(deps.run, "deps.run");
    deps.run = (command, args) => command === "ps"
      ? ok(`  703 ${world.root}/Other/Scout.app/Contents/Library/LoginItems/${desk}\n`)
      : run(command, args);
    await runAppInstallCommand(captureContext().context, [], deps);
    expect(world.calls.some(call => call.command === "kill")).toBe(false);
    expect(existsSync(world.desktopPath)).toBe(true);
  });
});

describe("Scout Desktop install target", () => {
  test("installs as /Applications/Scout.app under app.openscout.desktop", () => {
    expect(SCOUT_DESKTOP_APP.bundleName).toBe("Scout.app");
    expect(SCOUT_DESKTOP_BUNDLE_ID).toBe("app.openscout.desktop");
    expect(DEFAULT_SCOUT_DESKTOP_APP_PATH).toBe("/Applications/Scout.app");
    expect(SCOUT_DESKTOP_APP.mountedBundleNames).toEqual(["Scout.app", "Scout Desktop.app"]);
    expect(SCOUT_DESKTOP_APP.previousBundleNames).toEqual(["Scout Desktop.app"]);
    expect(SCOUT_DESKTOP_APP.replaceableBundleIds).toEqual([OPENSCOUT_APP_BUNDLE_ID]);
  });

  test("picks only the exact versioned arm64 Desktop DMG", () => {
    const release: GithubRelease = {
      tag_name: "v0.2.70",
      name: "Scout v0.2.70",
      assets: [releaseAsset("OpenScout.dmg"), releaseAsset("Scout-Desktop-0.2.69-arm64.dmg"), releaseAsset(DESKTOP_DMG)],
    };
    expect(findAppDmgAsset(release, SCOUT_DESKTOP_APP, "arm64").name).toBe(DESKTOP_DMG);
    expect(() => findAppDmgAsset(release, SCOUT_DESKTOP_APP, "x64")).toThrow(/no product DMG for Scout Desktop \(x64\)/);

    const renamedRelease: GithubRelease = {
      tag_name: "v0.8.4",
      name: "Scout v0.8.4",
      assets: [
        releaseAsset("Scout-Desktop-0.8.4-arm64.dmg"),
        releaseAsset("Scout-0.8.4-arm64.dmg"),
      ],
    };
    expect(findAppDmgAsset(renamedRelease, SCOUT_DESKTOP_APP, "arm64").name).toBe("Scout-0.8.4-arm64.dmg");
  });

  test("installs Scout Desktop from the renamed Scout-<version>-arm64.dmg carrying Scout.app", async () => {
    const body = Buffer.from("signed-openscout-dmg");
    const digest = sha256(body);
    const renamedDmg = "Scout-0.2.70-arm64.dmg";
    const world = desktopWorld({
      assets: [releaseAsset(renamedDmg, { size: body.length, digest })],
    });
    const { context, stdout } = captureContext();
    await runAppInstallCommand(
      context,
      [],
      desktopHarness(world, { attachAppName: OPENSCOUT_APP_NAME, feed: feedFor("0.2.70", renamedDmg) }),
    );
    expect(parseJsonOutput(stdout)).toMatchObject({
      action: "install",
      status: "installed",
      installed: "0.2.70",
      bundlePath: world.desktopPath,
    });
    expect(downloaded(world)).toEqual([renamedDmg]);
    expect(existsSync(world.desktopPath)).toBe(true);
    expect(existsSync(world.appPath)).toBe(false);
  });

  test("accepts a DMG that carries the bundle as Scout Desktop.app and installs it as Scout.app", async () => {
    const world = desktopWorld();
    const { context, stdout } = captureContext();
    await runAppInstallCommand(context, [], desktopHarness(world, { attachAppName: "Scout Desktop.app" }));
    expect(parseJsonOutput(stdout)).toMatchObject({ status: "installed", bundlePath: world.desktopPath });
    expect(existsSync(world.desktopPath)).toBe(true);
    expect(existsSync(world.legacyDesktopPath)).toBe(false);
  });

  test("`scout app install` with no app name installs Scout Desktop, verified, and never Scout.app", async () => {
    const world = desktopWorld();
    const { context, stdout } = captureContext();
    await runAppInstallCommand(context, [], desktopHarness(world));
    expect(parseJsonOutput(stdout)).toMatchObject({
      action: "install",
      status: "installed",
      installed: "0.2.70",
      bundlePath: world.desktopPath,
    });
    expect(downloaded(world)).toEqual([DESKTOP_DMG]);
    expect(existsSync(world.desktopPath)).toBe(true);
    expect(existsSync(world.appPath)).toBe(false);
    // Same gates as Scout.app: DMG signature, Gatekeeper on the DMG and the app.
    const commands = world.calls.map((call) => `${call.command} ${call.args.join(" ")}`);
    expect(commands.some((line) => line.startsWith("codesign --verify --strict") && line.endsWith(DESKTOP_DMG))).toBe(true);
    expect(commands.some((line) => line.startsWith("spctl --assess --type open"))).toBe(true);
    expect(commands.some((line) => line.startsWith("spctl --assess --type execute") && line.includes(SCOUT_DESKTOP_APP_NAME))).toBe(true);
  });

  test("refuses a Desktop bundle that carries another bundle id", async () => {
    const world = desktopWorld();
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, ["desktop"], desktopHarness(world, {
      desktopIdentifier: OPENSCOUT_APP_BUNDLE_ID,
    }))).rejects.toThrow(`Scout Desktop bundle id is ${OPENSCOUT_APP_BUNDLE_ID}; expected ${SCOUT_DESKTOP_BUNDLE_ID}`);
    expect(existsSync(world.desktopPath)).toBe(false);
  });

  test("a signed candidate is a Scout.app build and never targets Scout Desktop", async () => {
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, ["desktop", "--candidate", "r.json", "--dmg", "a.dmg"], {
      platform: "darwin",
    })).rejects.toThrow("--candidate installs a signed Scout.app build");
  });

  test("replaces the retired Swift Scout.app at /Applications/Scout.app", async () => {
    const world = desktopWorld();
    installDesktop(world, `old id:${OPENSCOUT_APP_BUNDLE_ID}`);
    const { context, stdout } = captureContext();
    await runAppInstallCommand(context, [], desktopHarness(world));
    expect(parseJsonOutput(stdout)).toMatchObject({ status: "updated", installed: "0.2.70", bundlePath: world.desktopPath });
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("new");
    expect(existsSync(`${world.desktopPath}.openscout-previous`)).toBe(false);
  });

  test("refuses to replace a foreign bundle at /Applications/Scout.app", async () => {
    const world = desktopWorld();
    installDesktop(world, "old id:com.example.other");
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, [], desktopHarness(world)))
      .rejects.toThrow(`refusing to replace ${world.desktopPath}: it is bundle id com.example.other, not Scout Desktop`);
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("old id:com.example.other");
    expect(downloaded(world)).toEqual([]);
  });

  test("refuses to overwrite a foreign Scout.app during incomplete-install recovery", async () => {
    const world = desktopWorld();
    installDesktop(world, "old id:com.example.other");
    const backupPath = `${world.desktopPath}.openscout-previous`;
    mkdirSync(join(backupPath, "Contents"), { recursive: true });
    writeFileSync(join(backupPath, "Contents", "Info.plist"), "old");
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, [], desktopHarness(world)))
      .rejects.toThrow(`refusing to replace ${world.desktopPath}: it is bundle id com.example.other, not Scout Desktop`);
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("old id:com.example.other");
    expect(existsSync(backupPath)).toBe(true);
    expect(downloaded(world)).toEqual([]);
  });

  test("refuses to replace a Scout.app whose bundle id cannot be read", async () => {
    for (const setup of [
      (world: DesktopWorld) => mkdirSync(join(world.desktopPath, "Contents"), { recursive: true }),
      (world: DesktopWorld) => installDesktop(world, "old id:unreadable"),
    ]) {
      const world = desktopWorld();
      setup(world);
      const { context } = captureContext();
      await expect(runAppInstallCommand(context, [], desktopHarness(world))).rejects.toThrow(
        `refusing to replace ${world.desktopPath}: its bundle id cannot be read, so it is not known to be Scout Desktop. `
          + "Move it aside and retry, or rerun with --force to replace it.",
      );
      expect(existsSync(world.desktopPath)).toBe(true);
      expect(downloaded(world)).toEqual([]);
    }
  });

  test("--force replaces a bundle whose id cannot be read, but never a foreign one", async () => {
    const world = desktopWorld();
    installDesktop(world, "old id:unreadable");
    const { context, stdout } = captureContext();
    await runAppInstallCommand(context, ["--force"], desktopHarness(world));
    expect(parseJsonOutput(stdout)).toMatchObject({ installed: "0.2.70", bundlePath: world.desktopPath });
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("new");

    const foreign = desktopWorld();
    installDesktop(foreign, "old id:com.example.other");
    await expect(runAppInstallCommand(captureContext().context, ["--force"], desktopHarness(foreign)))
      .rejects.toThrow(`refusing to replace ${foreign.desktopPath}: it is bundle id com.example.other, not Scout Desktop`);
    expect(readFileSync(join(foreign.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("old id:com.example.other");
  });

  test("the retired Swift app never replaces Scout Desktop", async () => {
    const world = desktopWorld();
    installDesktop(world, "old");
    const { context } = captureContext();
    const harness = desktopHarness(world);
    await expect(runAppInstallCommand(context, ["legacy"], { ...harness, appPaths: { legacy: world.desktopPath } }))
      .rejects.toThrow(`refusing to replace ${world.desktopPath}: it is Scout Desktop, not Scout.app`);
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("old");
  });

  test("retires Scout Desktop under its earlier filename once Scout.app is installed", async () => {
    const world = desktopWorld();
    installDesktop(world, "old", world.legacyDesktopPath);
    const { context, stdout, stderr } = captureContext();
    await runAppInstallCommand(context, [], desktopHarness(world));
    expect(parseJsonOutput(stdout)).toMatchObject({ status: "installed", bundlePath: world.desktopPath });
    expect(existsSync(world.desktopPath)).toBe(true);
    expect(existsSync(world.legacyDesktopPath)).toBe(false);
    expect(stderr).toContain(`Removed the pre-rename bundle at ${world.legacyDesktopPath}.`);
  });

  test("keeps a foreign bundle named Scout Desktop.app", async () => {
    const world = desktopWorld();
    installDesktop(world, "old id:com.example.other", world.legacyDesktopPath);
    const { context, stderr } = captureContext();
    await runAppInstallCommand(context, [], desktopHarness(world));
    expect(existsSync(world.legacyDesktopPath)).toBe(true);
    expect(stderr.some((line) => line.startsWith(`Kept ${world.legacyDesktopPath}: its bundle id is com.example.other`))).toBe(true);
  });
});

describe("Scout Desktop release feed", () => {
  test("reads desktop-release.json instead of GitHub's latest release", async () => {
    const world = desktopWorld();
    const { context, stdout, stderr } = captureContext();
    await runAppInstallCommand(context, [], desktopHarness(world));
    expect(parseJsonOutput(stdout)).toMatchObject({ installed: "0.2.70", bundlePath: world.desktopPath });
    expect(world.fetched[0]).toBe(SCOUT_DESKTOP_RELEASE_FEED_URL);
    expect(world.fetched).toContain(
      `https://api.github.com/repos/${OPENSCOUT_RELEASE_OWNER}/${OPENSCOUT_RELEASE_REPOSITORY}/releases/tags/v0.2.70`,
    );
    expect(world.fetched.some((url) => url.endsWith("/releases/latest"))).toBe(false);
    expect(stderr[0]).toContain(SCOUT_DESKTOP_RELEASE_FEED_URL);
  });

  test("the feed's version decides the target, not GitHub's latest release", async () => {
    const world = desktopWorld();
    installDesktop(world, "new");
    const { context, stdout } = captureContext();
    const harness = desktopHarness(world, { feed: feedFor("0.2.70") });
    const newerLatest = { ...world.release, tag_name: "v0.2.71" };
    await runAppInstallCommand(context, ["--check"], {
      ...harness,
      fetch: async (url, init) => String(url).endsWith("/releases/latest")
        ? new Response(JSON.stringify(newerLatest), { status: 200 })
        : required(harness.fetch, "harness.fetch")(url, init),
    });
    expect(parseJsonOutput(stdout)).toMatchObject({ status: "up-to-date", target: "0.2.70" });
  });

  test("installs from the feed alone when GitHub is unreachable and the feed carries a sha256", async () => {
    const world = desktopWorld();
    const hex = createHash("sha256").update(world.body).digest("hex");
    const { context, stdout } = captureContext();
    await runAppInstallCommand(context, [], desktopHarness(world, {
      fetchRelease: "fail",
      ghRelease: "fail",
      feed: feedFor("0.2.70", DESKTOP_DMG, { sha256: hex }),
    }));
    expect(parseJsonOutput(stdout)).toMatchObject({ status: "installed", installed: "0.2.70", bundlePath: world.desktopPath });
    expect(world.fetched).toContain(`${FEED_PREFIX}v0.2.70/${DESKTOP_DMG}`);
  });

  test("rejects a feed-only download whose bytes do not match the feed's sha256", async () => {
    const world = desktopWorld();
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, [], desktopHarness(world, {
      fetchRelease: "fail",
      ghRelease: "fail",
      feed: feedFor("0.2.70", DESKTOP_DMG, { sha256: "0".repeat(64) }),
    }))).rejects.toThrow(`download digest mismatch for ${DESKTOP_DMG}`);
    expect(existsSync(world.desktopPath)).toBe(false);
  });

  test("needs a size or digest: no sha256 in the feed and no GitHub release fails clearly", async () => {
    const world = desktopWorld();
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, [], desktopHarness(world, {
      fetchRelease: "fail",
      ghRelease: "fail",
    }))).rejects.toThrow("the release feed carries no sha256");
    expect(downloaded(world)).toEqual([]);
  });

  test("keeps the feed's sha256 when GitHub lists the asset without a digest", async () => {
    const body = Buffer.from("signed-openscout-dmg");
    const hex = createHash("sha256").update(body).digest("hex");
    const undigested = () => [releaseAsset(DESKTOP_DMG, { size: body.length, digest: null })];

    const tampered = desktopWorld({ assets: undigested() });
    await expect(runAppInstallCommand(captureContext().context, [], desktopHarness(tampered, {
      feed: feedFor("0.2.70", DESKTOP_DMG, { sha256: "0".repeat(64) }),
    }))).rejects.toThrow(`download digest mismatch for ${DESKTOP_DMG}`);
    expect(existsSync(tampered.desktopPath)).toBe(false);

    const world = desktopWorld({ assets: undigested() });
    const { context, stdout } = captureContext();
    await runAppInstallCommand(context, [], desktopHarness(world, {
      feed: feedFor("0.2.70", DESKTOP_DMG, { sha256: hex }),
    }));
    expect(parseJsonOutput(stdout)).toMatchObject({ status: "installed", installed: "0.2.70" });
  });

  test("a feed sha256 that disagrees with GitHub's digest fails the install", async () => {
    const world = desktopWorld();
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, [], desktopHarness(world, {
      feed: feedFor("0.2.70", DESKTOP_DMG, { sha256: "f".repeat(64) }),
    }))).rejects.toThrow(`the release feed's sha256 for ${DESKTOP_DMG} does not match`);
  });

  test("an unreachable feed is a clear error that names it", async () => {
    const world = desktopWorld();
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, [], desktopHarness(world, { feed: "http-503" })))
      .rejects.toThrow(`could not read the Scout Desktop release feed ${SCOUT_DESKTOP_RELEASE_FEED_URL} (HTTP 503)`);
    expect(world.fetched.some((url) => url.includes("api.github.com"))).toBe(false);
  });

  test("a feed naming a download outside the trusted release prefix is refused", async () => {
    const world = desktopWorld();
    const { context } = captureContext();
    await expect(runAppInstallCommand(context, [], desktopHarness(world, {
      feed: { version: "0.2.70", url: `https://example.test/v0.2.70/${DESKTOP_DMG}` },
    }))).rejects.toThrow("names no release Scout can install");
    expect(downloaded(world)).toEqual([]);
  });

  test("--version bypasses the feed and reads that GitHub release", async () => {
    const world = desktopWorld();
    const { context } = captureContext();
    await runAppInstallCommand(context, ["--version", "0.2.70"], desktopHarness(world));
    expect(world.fetched).not.toContain(SCOUT_DESKTOP_RELEASE_FEED_URL);
  });

  test("a sha256 pins the bytes when the asset carries no size", () => {
    const body = Buffer.from("dmg");
    expect(() => verifyDownloadedAsset(body, { name: "a.dmg", size: Number.NaN, digest: sha256(body) })).not.toThrow();
    expect(() => verifyDownloadedAsset(body, { name: "a.dmg", size: Number.NaN, digest: null }))
      .toThrow("release asset a.dmg is missing an exact byte size");
  });
});

describe("scout install alias", () => {
  test("says it is `scout desktop install` and installs Scout Desktop", async () => {
    const world = desktopWorld();
    const { context, stdout, stderr } = captureContext();
    await runInstallCommand(context, [], desktopHarness(world));
    expect(stderr[0]).toBe("`scout install` is now `scout desktop install`; `scout update` updates the CLI and runtime.");
    expect(parseJsonOutput(stdout)).toMatchObject({ action: "install", bundlePath: world.desktopPath });
  });

  test("keeps the `--check --json` shape that remote probes read", async () => {
    const world = desktopWorld();
    installDesktop(world);
    const { context, stdout } = captureContext();
    await runInstallCommand(context, ["--check"], desktopHarness(world));
    expect(parseJsonOutput(stdout)).toEqual({
      action: "check",
      status: "update-available",
      installed: "0.2.69",
      target: "0.2.70",
      bundlePath: world.desktopPath,
      message: "Update available: Scout Desktop 0.2.69 → 0.2.70. Run `scout desktop install`.",
    });
    expect(downloaded(world)).toEqual([]);
  });
});

describe("scout app update", () => {
  test("updates only the apps already installed: Scout.app alone stays Scout.app", async () => {
    const world = desktopWorld({ installed: true });
    const { context, stdout } = captureContext();
    const result = await runAppUpdateCommand(context, [], desktopHarness(world, {
      attachAppName: OPENSCOUT_APP_NAME,
      mountedPlistBody: `new id:${OPENSCOUT_APP_BUNDLE_ID}`,
    }));
    expect(result.apps.map((entry) => entry.bundlePath)).toEqual([world.appPath]);
    expect(result.apps[0]).toMatchObject({ status: "updated", installed: "0.2.70" });
    expect(downloaded(world)).toEqual(["OpenScout-0.2.70.dmg"]);
    expect(existsSync(world.desktopPath)).toBe(false);
    // The Swift app's release comes from GitHub, not the Desktop feed.
    expect(world.fetched).not.toContain(SCOUT_DESKTOP_RELEASE_FEED_URL);
    expect(JSON.parse(stdout[0]).action).toBe("app-update");
  });

  test("updates Scout Desktop when only it is installed, from the Desktop feed", async () => {
    const world = desktopWorld();
    installDesktop(world);
    const { context } = captureContext();
    const result = await runAppUpdateCommand(context, [], desktopHarness(world));
    expect(result.apps.map((entry) => [entry.bundlePath, entry.status])).toEqual([[world.desktopPath, "updated"]]);
    expect(result.target).toBe("0.2.70");
    expect(downloaded(world)).toEqual([DESKTOP_DMG]);
    expect(world.fetched[0]).toBe(SCOUT_DESKTOP_RELEASE_FEED_URL);
    expect(world.fetched.some((url) => url.endsWith("/releases/latest"))).toBe(false);
    expect(existsSync(world.appPath)).toBe(false);
  });

  test("finds Scout Desktop under its earlier filename and moves it to Scout.app", async () => {
    const world = desktopWorld();
    installDesktop(world, "old", world.legacyDesktopPath);
    const { context } = captureContext();
    const result = await runAppUpdateCommand(context, [], desktopHarness(world));
    expect(result.apps.map((entry) => [entry.bundlePath, entry.status])).toEqual([[world.desktopPath, "installed"]]);
    expect(existsSync(world.desktopPath)).toBe(true);
    expect(existsSync(world.legacyDesktopPath)).toBe(false);
  });

  test("Scout Desktop under its earlier name and the Swift app at Scout.app: Desktop replaces it once", async () => {
    const world = desktopWorld();
    installDesktop(world, `old id:${OPENSCOUT_APP_BUNDLE_ID}`);
    installDesktop(world, "old", world.legacyDesktopPath);
    const harness = desktopHarness(world);
    const shared = { ...harness, appPaths: { desktop: world.desktopPath, legacy: world.desktopPath } };
    expect(findInstalledApps(shared).map((entry) => [entry.app, entry.bundlePath])).toEqual([
      ["desktop", world.legacyDesktopPath],
      ["legacy", world.desktopPath],
    ]);

    const checked = captureContext();
    const check = await runAppUpdateCommand(checked.context, ["--check"], shared);
    expect(check.apps.map((entry) => [entry.bundlePath, entry.status])).toEqual([
      [world.legacyDesktopPath, "update-available"],
    ]);

    const { context, stderr } = captureContext();
    const result = await runAppUpdateCommand(context, [], shared);
    expect(result.apps.map((entry) => [entry.bundlePath, entry.status])).toEqual([[world.desktopPath, "updated"]]);
    expect(stderr).toContain(
      `Scout Desktop replaces the retired Scout.app at ${world.desktopPath}; it is not updated separately.`,
    );
    expect(readFileSync(join(world.desktopPath, "Contents", "Info.plist"), "utf8")).toBe("new");
    expect(existsSync(world.legacyDesktopPath)).toBe(false);
    expect(downloaded(world)).toEqual([DESKTOP_DMG]);
  });

  test("tells Scout Desktop and the retired Swift app apart by bundle id at the same path", async () => {
    const world = desktopWorld();
    installDesktop(world, `old id:${OPENSCOUT_APP_BUNDLE_ID}`);
    const harness = desktopHarness(world);
    const shared = { ...harness, appPaths: { desktop: world.desktopPath, legacy: world.desktopPath } };
    expect(findInstalledApps(shared).map((entry) => [entry.app, entry.bundlePath])).toEqual([["legacy", world.desktopPath]]);

    installDesktop(world, "old");
    expect(findInstalledApps(shared).map((entry) => [entry.app, entry.bundlePath])).toEqual([["desktop", world.desktopPath]]);

    installDesktop(world, "old id:com.example.other");
    expect(findInstalledApps(shared)).toEqual([]);
  });

  test("with no app installed it fetches and installs nothing", async () => {
    const world = desktopWorld();
    const { context, stdout } = captureContext();
    const result = await runAppUpdateCommand(context, [], desktopHarness(world));
    expect(result.apps).toEqual([]);
    expect(result.message).toContain("Run `scout desktop install` to install Scout Desktop.");
    expect(world.calls).toEqual([]);
    expect(world.fetched).toEqual([]);
    expect(JSON.parse(stdout[0])).toMatchObject({ action: "app-update", apps: [] });
  });

  test("--check reports each installed app and installs nothing", async () => {
    const world = desktopWorld({ installed: true });
    installDesktop(world, "new");
    const { context } = captureContext();
    const result = await runAppUpdateCommand(context, ["--check"], desktopHarness(world));
    expect(result.apps.map((entry) => [entry.bundlePath, entry.status])).toEqual([
      [world.desktopPath, "up-to-date"],
      [world.appPath, "update-available"],
    ]);
    expect(downloaded(world)).toEqual([]);
  });
});
