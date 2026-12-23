import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "../../..");
for (const wrapper of ["packages/runtime/bin/openscout-runtime.mjs", "packages/cli/bin/openscout-runtime.mjs", "packages/cli/bin/scout.mjs"]) {
  test(`${wrapper}: help never imports/bootstrap runtime or touches state`, () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-help-"));
    try {
      mkdirSync(join(dir, "bin"));
      mkdirSync(join(dir, "home"));
      mkdirSync(join(dir, "dist/runtime"), { recursive: true });
      mkdirSync(join(dir, "dist/node"));
      copyFileSync(join(root, wrapper), join(dir, "bin/entry.mjs"));
      copyFileSync(join(root, "packages/cli/bin/lifecycle-preflight.mjs"), join(dir, "bin/lifecycle-preflight.mjs"));
      copyFileSync(join(root, "packages/cli/bin/bun-preflight.mjs"), join(dir, "bin/bun-preflight.mjs"));
      writeFileSync(join(dir, "package.json"), '{"version":"test"}');
      // An external marker catches imports even when the launcher swallows an
      // entrypoint error and falls back to help.
      const marker = join(dir, "runtime-imported");
      const poison = 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.SCOUT_TEST_IMPORT_MARKER, "imported"); throw new Error("LIFECYCLE ENTRY IMPORTED");';
      for (const command of ["base-daemon", "broker-daemon", "room-listening-daemon", "broker-process-manager", "mesh-discover"]) {
        writeFileSync(join(dir, "dist", command + ".js"), poison);
        writeFileSync(join(dir, "dist/runtime", command + ".mjs"), poison);
      }
      for (const entry of ["main.mjs", "node/main.mjs"]) writeFileSync(join(dir, "dist", entry), poison);
      const runtime = !wrapper.endsWith("/scout.mjs");
      const commands = runtime ? [["broker"], ["listening"], ["base"], ["discover"], ...["install", "start", "stop", "restart", "uninstall", "status"].map(a => ["service", a])]
        : [["setup"], ["up", "."], ...["start", "stop", "restart", "status"].map(a => ["app", a])];
      if (!runtime) {
        const run = args => spawnSync(process.execPath, [join(dir, "bin/entry.mjs"), ...args], {
          cwd: dir, timeout: 3000, encoding: "utf8",
          env: { ...process.env, HOME: join(dir, "home"), PATH: "", OPENSCOUT_RUNTIME_HOST: "node", SCOUT_TEST_IMPORT_MARKER: marker },
        });
        for (const args of [["install", "--help"], ["help", "install"], ["desktop", "help"], ["app", "help"], ["help", "setup"], ["--help", "up"], ["--json", "desktop", "restart", "--help"], ["--json", "app", "restart", "--help"], ["relay", "app", "help"]]) {
          const result = run(args);
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stdout, /Usage:/);
          assert.equal(existsSync(marker), false, JSON.stringify(args));
          if (args.includes("setup") || args.includes("install")) {
            assert.match(result.stdout, /Install & setup: https:\/\/openscout\.app\/install\.md/);
            assert.match(result.stdout, /Quickstart: +https:\/\/openscout\.app\/docs\/quickstart/);
            assert.match(result.stdout, /Troubleshooting: scout doctor/);
          }
        }
        for (const args of [
          ["desktop", "restart", "extra"], ["app", "restart", "extra"], ["app", "restart", "--timeout="], ["setup", "--source-root="],
          ["setup", "--context-root", "--source-root=x"], ["--json", "app", "restart", "--unsupported"],
          ["up", ".", "--name="], ["up", ".", "extra"], ["relay", "app", "restart", "extra"],
          ["setup", "--default-harness=unknown"],
        ]) {
          const result = run(args);
          assert.equal(result.status, 1, JSON.stringify(args));
          assert.doesNotMatch(result.stderr, /LIFECYCLE ENTRY IMPORTED/);
          assert.match(result.stderr, /unexpected|invalid|missing/);
          assert.equal(existsSync(marker), false, JSON.stringify(args));
        }
        for (const args of [["up", ".", "--json"], ["--json", "up", "."], ["setup", "--source-root=.", "--json"], ["desktop", "restart", "--timeout=90s"], ["app", "restart", "--timeout=90s"]]) {
          // Valid inputs reach the poisoned runtime; the test never starts services.
          assert.match(run(args).stderr, /LIFECYCLE ENTRY IMPORTED/);
          assert.equal(existsSync(marker), true, JSON.stringify(args));
          rmSync(marker);
        }
        assert.deepEqual(readdirSync(join(dir, "home")), []);
      }
      for (const args of commands) {
        for (const flag of ["--help", "-h"]) {
          const result = spawnSync(process.execPath, [join(dir, "bin/entry.mjs"), ...args, flag], {
            cwd: dir, timeout: 3000, encoding: "utf8",
            env: { ...process.env, HOME: join(dir, "home"), PATH: "", OPENSCOUT_RUNTIME_HOST: "node", OPENSCOUT_RUNTIME_ENTRYPOINT: "dist", SCOUT_TEST_IMPORT_MARKER: marker },
          });
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stdout, /Usage:/);
          assert.equal(existsSync(marker), false, JSON.stringify(args));
          assert.deepEqual(readdirSync(join(dir, "home")), []);
        }
        {
          for (const flag of ["--unsupported", "-x"]) {
            const result = spawnSync(process.execPath, [join(dir, "bin/entry.mjs"), ...args, flag], { cwd: dir, timeout: 3000, encoding: "utf8", env: { ...process.env, SCOUT_TEST_IMPORT_MARKER: marker } });
            assert.equal(result.status, 1);
            assert.match(result.stderr, /Unsupported arguments|unexpected argument/);
            assert.doesNotMatch(result.stderr, /LIFECYCLE ENTRY IMPORTED/);
            assert.equal(existsSync(marker), false, JSON.stringify(args));
          }
        }
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("packages/cli/bin/scout.mjs: --version, -v, -V, and version never import dist/main.mjs or dist/node/main.mjs", () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-version-preflight-"));
  try {
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "home"));
    mkdirSync(join(dir, "dist/node"), { recursive: true });
    copyFileSync(join(root, "packages/cli/bin/scout.mjs"), join(dir, "bin/scout.mjs"));
    copyFileSync(join(root, "packages/cli/bin/lifecycle-preflight.mjs"), join(dir, "bin/lifecycle-preflight.mjs"));
    copyFileSync(join(root, "packages/cli/bin/bun-preflight.mjs"), join(dir, "bin/bun-preflight.mjs"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
    writeFileSync(join(dir, "dist/build-manifest.json"), JSON.stringify({
      version: "1.2.3",
      commit: "0123456789abcdef0123456789abcdef01234567",
    }));
    const marker = join(dir, "main-imported");
    const poison = 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.SCOUT_TEST_IMPORT_MARKER, "imported"); throw new Error("MAIN ENTRY IMPORTED");';
    for (const entry of ["main.mjs", "node/main.mjs"]) writeFileSync(join(dir, "dist", entry), poison);

    const run = (args, extraEnv = {}) => spawnSync(process.execPath, [join(dir, "bin/scout.mjs"), ...args], {
      cwd: dir,
      timeout: 3000,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: join(dir, "home"),
        PATH: "",
        OPENSCOUT_RUNTIME_HOST: "node",
        SCOUT_TEST_IMPORT_MARKER: marker,
        ...extraEnv,
      },
    });

    for (const args of [["--version"], ["-v"], ["-V"], ["version"], ["--instance", "dev", "--version"]]) {
      const result = run(args, { SCOUT_APP_VERSION: "9.9.9" });
      assert.equal(result.status, 0, `${JSON.stringify(args)}: ${result.stderr}`);
      assert.equal(result.stderr, "");
      assert.equal(result.stdout, "1.2.3\n");
      assert.equal(existsSync(marker), false, JSON.stringify(args));
    }

    for (const args of [
      ["version", "--json"],
      ["--version", "--json"],
      ["--json", "--version"],
      ["-v", "--json"],
      ["-V", "--json"],
    ]) {
      const result = run(args, { SCOUT_APP_VERSION: "9.9.9" });
      assert.equal(result.status, 0, `${JSON.stringify(args)}: ${result.stderr}`);
      assert.equal(result.stderr, "");
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.ok, true);
      assert.equal(payload.schema, "scout.version/v1");
      assert.equal(payload.version, "1.2.3");
      assert.equal(payload.commit, "0123456789abcdef0123456789abcdef01234567");
      assert.equal(payload.source, "package");
      assert.deepEqual(payload.build, {
        version: "1.2.3",
        commit: "0123456789abcdef0123456789abcdef01234567",
        builtAt: null,
        stale: false,
      });
      assert.equal(existsSync(marker), false, JSON.stringify(args));
    }

    const helpResult = run(["version", "--help"]);
    assert.equal(helpResult.status, 0, helpResult.stderr);
    assert.match(helpResult.stdout, /Usage: scout version \[--drift\] \[--json\]/);
    assert.equal(existsSync(marker), false);

    const helpJsonResult = run(["version", "--help", "--json"]);
    assert.equal(helpJsonResult.status, 0, helpJsonResult.stderr);
    const helpPayload = JSON.parse(helpJsonResult.stdout);
    assert.equal(helpPayload.schemaVersion, 1);
    assert.equal(helpPayload.version, "1.2.3");
    assert.equal(helpPayload.name, "version");
    assert.equal(helpPayload.provider, "builtin");
    assert.equal(existsSync(marker), false);

    for (const args of [["version", "extra"], ["--version", "extra"]]) {
      const result = run(args);
      assert.equal(result.status, 1, JSON.stringify(args));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /unexpected arguments for version: extra/);
      assert.doesNotMatch(result.stderr, /MAIN ENTRY IMPORTED/);
      assert.equal(existsSync(marker), false, JSON.stringify(args));
    }

    assert.deepEqual(readdirSync(join(dir, "home")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
