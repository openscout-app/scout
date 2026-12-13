import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  findDispatchedRun,
  normalizeGithubRemote,
  parseArgs,
  parseLsRemoteTagCommit,
  PUBLIC_PACKAGES,
  resolveNpmTag,
  verifyRefLockstep,
  VERSION_MANIFESTS,
} from "./publish-npm.mjs";

const scriptPath = fileURLToPath(new URL("./publish-npm.mjs", import.meta.url));

function makeLockstepFiles(version, overrides = {}) {
  const pkgByDir = new Map(PUBLIC_PACKAGES.map((pkg) => [pkg.dir, pkg.name]));
  const files = {};
  for (const dir of VERSION_MANIFESTS) {
    const manifestPath = dir === "." ? "package.json" : `${dir}/package.json`;
    const name = dir === "." ? "openscout" : (pkgByDir.get(dir) ?? `@openscout/${path.basename(dir)}`);
    files[manifestPath] = JSON.stringify({ name, version }, null, 2);
  }
  files["packages/cli/src/lib/shared/product.ts"] =
    `export const SCOUT_APP_VERSION = process.env.SCOUT_APP_VERSION?.trim() || "${version}";\n`;
  files["docs.json"] = JSON.stringify({ version }, null, 2);
  files["packages/cli/server.json"] = JSON.stringify(
    {
      version,
      packages: [{ identifier: "@openscout/scout", version }],
    },
    null,
    2,
  );
  const workspaces = VERSION_MANIFESTS.filter((dir) => dir !== ".")
    .map((dir) => `    "${dir}": {\n      "version": "${version}"\n    }`)
    .join(",\n");
  files["bun.lock"] = `{\n  "workspaces": {\n${workspaces}\n  }\n}\n`;
  return { ...files, ...overrides };
}

test("parseArgs accepts defaults, optional version, and valid flags", () => {
  assert.deepEqual(parseArgs([]), {
    version: null,
    dryRun: false,
    yes: false,
    watch: true,
    remote: "origin",
    recoveryRunId: "",
    help: false,
  });

  const parsed = parseArgs(["v0.9.0", "--dry-run", "-y", "--no-watch", "--remote=upstream", "--recovery-run-id", "42"]);
  assert.equal(parsed.version, "0.9.0");
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.yes, true);
  assert.equal(parsed.watch, false);
  assert.equal(parsed.remote, "upstream");
  assert.equal(parsed.recoveryRunId, "42");
});

test("parseArgs rejects invalid versions, pre-0.2.91 versions, bad recovery ids, and unknown flags", () => {
  assert.throws(() => parseArgs(["0.2.90"]), /v0\.2\.91 or later/);
  assert.throws(() => parseArgs(["0.9.0-beta.1"]), /Invalid release version/);
  assert.throws(() => parseArgs(["--recovery-run-id", "abc"]), /positive integer/);
  assert.throws(() => parseArgs(["--bogus"]), /Unsupported option/);
  assert.throws(() => parseArgs(["0.9.0", "0.9.1"]), /Unexpected extra argument/);
});

test("resolveNpmTag maps stable versions to latest and dev prereleases to dev", () => {
  assert.equal(resolveNpmTag("0.9.0"), "latest");
  assert.equal(resolveNpmTag("1.2.3-dev.0"), "dev");
  assert.equal(resolveNpmTag("1.2.3-dev.12"), "dev");
  assert.throws(() => resolveNpmTag("1.2.3-dev.01"), /Invalid release version/);
});

test("normalizeGithubRemote normalizes ssh, https, git+https, and .git URLs", () => {
  const canonical = "https://github.com/openscout-app/scout";
  assert.equal(normalizeGithubRemote("git@github.com:openscout-app/scout.git"), canonical);
  assert.equal(normalizeGithubRemote("ssh://git@github.com/openscout-app/scout.git"), canonical);
  assert.equal(normalizeGithubRemote("git+https://github.com/openscout-app/scout.git"), canonical);
  assert.equal(normalizeGithubRemote("https://github.com/openscout-app/scout"), canonical);
});

test("parseLsRemoteTagCommit prefers peeled annotated tag commit SHA", () => {
  const stdout = [
    "1111111111111111111111111111111111111111\trefs/tags/v0.9.0",
    "2222222222222222222222222222222222222222\trefs/tags/v0.9.0^{}",
  ].join("\n");
  assert.equal(parseLsRemoteTagCommit(stdout, "v0.9.0"), "2222222222222222222222222222222222222222");
  assert.equal(
    parseLsRemoteTagCommit("3333333333333333333333333333333333333333\trefs/tags/v0.9.0\n", "v0.9.0"),
    "3333333333333333333333333333333333333333",
  );
  assert.equal(parseLsRemoteTagCommit("", "v0.9.0"), null);
});

test("verifyRefLockstep passes when all 11 sources agree and fails closed on drift", () => {
  const clean = makeLockstepFiles("0.9.0");
  verifyRefLockstep((rel) => clean[rel], "0.9.0");

  const driftedDocs = makeLockstepFiles("0.9.0", { "docs.json": JSON.stringify({ version: "0.8.4" }) });
  assert.throws(() => verifyRefLockstep((rel) => driftedDocs[rel], "0.9.0"), /docs\.json=0\.8\.4/);

  const driftedServer = makeLockstepFiles("0.9.0", {
    "packages/cli/server.json": JSON.stringify({
      version: "0.9.0",
      packages: [{ identifier: "@openscout/scout", version: "0.8.4" }],
    }),
  });
  assert.throws(
    () => verifyRefLockstep((rel) => driftedServer[rel], "0.9.0"),
    /server\.json:@openscout\/scout=0\.8\.4/,
  );
});

test("findDispatchedRun matches target headSha and recent creation timestamp", () => {
  const now = Date.parse("2026-12-13T17:00:00Z");
  const runs = [
    {
      databaseId: 100,
      url: "https://github.com/openscout-app/scout/actions/runs/100",
      headSha: "aaaa",
      status: "completed",
      createdAt: "2026-12-13T16:50:00Z",
    },
    {
      databaseId: 101,
      url: "https://github.com/openscout-app/scout/actions/runs/101",
      headSha: "bbbb",
      status: "queued",
      createdAt: "2026-12-13T17:00:02Z",
    },
    {
      databaseId: 102,
      url: "https://github.com/openscout-app/scout/actions/runs/102",
      headSha: "aaaa",
      status: "queued",
      createdAt: "2026-12-13T17:00:03Z",
    },
  ];
  assert.equal(findDispatchedRun(runs, "aaaa", now)?.databaseId, 102);
  assert.equal(findDispatchedRun(runs, "cccc", now), null);
});

function setupStubEnv(config) {
  const dir = mkdtempSync(path.join(tmpdir(), "scout-publish-npm."));
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "calls.log");
  const filesJson = path.join(dir, "files.json");
  const stateJson = path.join(dir, "state.json");
  writeFileSync(filesJson, JSON.stringify(makeLockstepFiles(config.version ?? "0.9.0")));
  writeFileSync(
    stateJson,
    JSON.stringify({
      remoteUrl: config.remoteUrl ?? "git@github.com:openscout-app/scout.git",
      fetchShas: config.fetchShas ?? ["25585e2100000000000000000000000000000000"],
      fetchCount: 0,
      localTagSha: config.localTagSha ?? null,
      remoteTagSha: config.remoteTagSha ?? null,
      ghAuthed: config.ghAuthed ?? true,
    }),
  );
  writeFileSync(logFile, "");

  const gitStub = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, "git " + args.join(" ") + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(stateJson)}, "utf8"));
const files = JSON.parse(readFileSync(${JSON.stringify(filesJson)}, "utf8"));
const cmd = args[0];
if (cmd === "remote" && args[1] === "get-url") {
  console.log(state.remoteUrl);
  process.exit(0);
}
if (cmd === "fetch") {
  state.fetchCount += 1;
  writeFileSync(${JSON.stringify(stateJson)}, JSON.stringify(state));
  process.exit(0);
}
if (cmd === "rev-parse" && args[1] === "FETCH_HEAD^{commit}") {
  const idx = Math.min(Math.max(state.fetchCount - 1, 0), state.fetchShas.length - 1);
  console.log(state.fetchShas[idx]);
  process.exit(0);
}
if (cmd === "rev-parse" && args.includes("--verify")) {
  if (state.localTagSha) { console.log(state.localTagSha); process.exit(0); }
  process.exit(1);
}
if (cmd === "show" && args[1] === "-s") {
  console.log("Bump Scout release version to 0.9.0 (#648)");
  process.exit(0);
}
if (cmd === "show") {
  const colon = args[1].indexOf(":");
  const rel = args[1].slice(colon + 1);
  if (!(rel in files)) process.exit(1);
  process.stdout.write(files[rel]);
  process.exit(0);
}
if (cmd === "ls-remote") {
  if (state.remoteTagSha) {
    console.log(state.remoteTagSha + "\\trefs/tags/v0.9.0^{}");
  }
  process.exit(0);
}
if (cmd === "tag" || cmd === "push") {
  process.exit(0);
}
console.error("Unexpected git invocation:", args);
process.exit(2);
`;

  const ghStub = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, "gh " + args.join(" ") + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(stateJson)}, "utf8"));
if (args[0] === "auth" && args[1] === "status") {
  if (!state.ghAuthed) { console.error("not logged in"); process.exit(1); }
  console.log("Logged in");
  process.exit(0);
}
if (args[0] === "workflow" && args[1] === "run") {
  process.exit(0);
}
if (args[0] === "run" && args[1] === "list") {
  const sha = state.fetchShas[Math.min(Math.max(state.fetchCount - 1, 0), state.fetchShas.length - 1)];
  console.log(JSON.stringify([{
    databaseId: 98765,
    url: "https://github.com/openscout-app/scout/actions/runs/98765",
    headSha: sha,
    status: "queued",
    createdAt: new Date().toISOString(),
  }]));
  process.exit(0);
}
if (args[0] === "run" && args[1] === "watch") {
  console.log("Watching run 98765...");
  process.exit(0);
}
console.error("Unexpected gh invocation:", args);
process.exit(2);
`;

  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(binDir, "git"), gitStub);
  writeFileSync(path.join(binDir, "gh"), ghStub);
  chmodSync(path.join(binDir, "git"), 0o755);
  chmodSync(path.join(binDir, "gh"), 0o755);

  return {
    dir,
    logFile,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("CLI --dry-run verifies lockstep without tagging or dispatching", () => {
  const stub = setupStubEnv({ version: "0.9.0" });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--dry-run"], {
      env: stub.env,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Dry run passed \(all 11 lockstep version sources verified\)/);
    assert.match(res.stdout, /gh workflow run release-package-npm\.yml --repo openscout-app\/scout --ref main -f tag=v0\.9\.0 -f npm_tag=latest/);
    const calls = readFileSync(stub.logFile, "utf8");
    assert.doesNotMatch(calls, /^git tag /m);
    assert.doesNotMatch(calls, /^git push /m);
    assert.doesNotMatch(calls, /^gh workflow run /m);
  } finally {
    stub.cleanup();
  }
});

test("CLI --yes tags, pushes, dispatches release-package-npm.yml, and watches the run", () => {
  const stub = setupStubEnv({ version: "0.9.0" });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--yes"], {
      env: stub.env,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Published Scout v0\.9\.0 \(latest\) with OIDC provenance/);
    const calls = readFileSync(stub.logFile, "utf8");
    assert.match(calls, /^git tag -a v0\.9\.0 25585e2100000000000000000000000000000000 -m Scout 0\.9\.0$/m);
    assert.match(calls, /^git push origin refs\/tags\/v0\.9\.0$/m);
    assert.match(calls, /^gh workflow run release-package-npm\.yml --repo openscout-app\/scout --ref main -f tag=v0\.9\.0 -f npm_tag=latest$/m);
    assert.match(calls, /^gh run watch 98765 --repo openscout-app\/scout --exit-status$/m);
  } finally {
    stub.cleanup();
  }
});

test("CLI refuses remote tag pointing at a different commit before any mutation", () => {
  const stub = setupStubEnv({
    version: "0.9.0",
    remoteTagSha: "deadbeef00000000000000000000000000000000",
  });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--yes"], {
      env: stub.env,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Remote tag v0\.9\.0 already exists on origin at deadbeef/);
    const calls = readFileSync(stub.logFile, "utf8");
    assert.doesNotMatch(calls, /^git tag /m);
    assert.doesNotMatch(calls, /^gh workflow run /m);
  } finally {
    stub.cleanup();
  }
});

test("CLI refuses if origin/main moves between inspection and publish", () => {
  const stub = setupStubEnv({
    version: "0.9.0",
    fetchShas: [
      "25585e2100000000000000000000000000000000",
      "9999999900000000000000000000000000000000",
    ],
  });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--yes"], {
      env: stub.env,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /origin\/main moved from 25585e21 to 99999999/);
    const calls = readFileSync(stub.logFile, "utf8");
    assert.doesNotMatch(calls, /^git tag /m);
    assert.doesNotMatch(calls, /^gh workflow run /m);
  } finally {
    stub.cleanup();
  }
});

test("CLI refuses non-canonical remote and non-TTY execution without --yes", () => {
  const badRemote = setupStubEnv({ remoteUrl: "git@github.com:someone-else/scout.git" });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--dry-run"], {
      env: badRemote.env,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /must point to https:\/\/github\.com\/openscout-app\/scout/);
  } finally {
    badRemote.cleanup();
  }

  const nonTty = setupStubEnv({ version: "0.9.0" });
  try {
    const res = spawnSync(process.execPath, [scriptPath], {
      env: nonTty.env,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Non-interactive terminal/);
  } finally {
    nonTty.cleanup();
  }
});
