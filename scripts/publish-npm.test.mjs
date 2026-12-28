import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertCanonicalRemoteUrls,
  normalizeGithubRemote,
  parseArgs,
  parseDispatchedRunUrl,
  parseLsRemoteTagCommit,
  PUBLIC_PACKAGES,
  resolveNpmTag,
  verifyRefLockstep,
  VERSION_MANIFESTS,
} from "./publish-npm.mjs";

const scriptPath = fileURLToPath(new URL("./publish-npm.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function makeLockstepFiles(version, overrides = {}) {
  const pkgByDir = new Map(PUBLIC_PACKAGES.map((pkg) => [pkg.dir, pkg.name]));
  const files = {};
  for (const dir of VERSION_MANIFESTS) {
    const manifestPath = dir === "." ? "package.json" : `${dir}/package.json`;
    const name = dir === "." ? "openscout" : (pkgByDir.get(dir) ?? `@openscout/${path.basename(dir)}`);
    files[manifestPath] = JSON.stringify({ name, version }, null, 2);
  }
  files["packages/cli/src/lib/shared/product.ts"] = readFileSync(
    path.join(repoRoot, "packages/cli/src/lib/shared/product.ts"),
    "utf8",
  );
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

test("normalizeGithubRemote and assertCanonicalRemoteUrls verify both fetch and push URLs without echoing rejected URLs", () => {
  const canonical = "https://github.com/openscout-app/scout";
  assert.equal(normalizeGithubRemote("git@github.com:openscout-app/scout.git"), canonical);
  assert.equal(normalizeGithubRemote("ssh://git@github.com/openscout-app/scout.git"), canonical);
  assert.equal(normalizeGithubRemote("git+https://github.com/openscout-app/scout.git"), canonical);
  assert.equal(normalizeGithubRemote("https://github.com/openscout-app/scout"), canonical);

  assertCanonicalRemoteUrls(
    "origin",
    ["git@github.com:openscout-app/scout.git"],
    ["https://github.com/openscout-app/scout.git"],
  );

  assert.throws(
    () =>
      assertCanonicalRemoteUrls(
        "origin",
        ["git@github.com:openscout-app/scout.git"],
        ["https://user:supersecret@github.com/fork/scout.git?token=leakme"],
      ),
    (err) => {
      assert.match(err.message, /push URL does not match canonical repository/);
      assert.doesNotMatch(err.message, /supersecret|leakme|fork/);
      return true;
    },
  );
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

test("parseDispatchedRunUrl extracts exact run ID and refuses ambiguous outputs", () => {
  assert.deepEqual(
    parseDispatchedRunUrl("Created workflow_dispatch event for release-package-npm.yml at main\nhttps://github.com/openscout-app/scout/actions/runs/98765\n"),
    {
      databaseId: "98765",
      url: "https://github.com/openscout-app/scout/actions/runs/98765",
    },
  );
  assert.equal(parseDispatchedRunUrl("Created workflow_dispatch event\n"), null);
  assert.throws(
    () =>
      parseDispatchedRunUrl(
        "https://github.com/openscout-app/scout/actions/runs/111\nhttps://github.com/openscout-app/scout/actions/runs/222\n",
      ),
    /multiple run IDs/,
  );
});

function setupStubEnv(config) {
  const dir = mkdtempSync(path.join(tmpdir(), "scout-publish-npm."));
  const binDir = path.join(dir, "bin");
  const logFile = path.join(dir, "calls.log");
  const filesJson = path.join(dir, "files.json");
  const stateJson = path.join(dir, "state.json");
  const defaultMainSha = "25585e2100000000000000000000000000000000";
  const defaultTagOid = "aaabbbcc00000000000000000000000000000000";

  writeFileSync(filesJson, JSON.stringify(makeLockstepFiles(config.version ?? "0.9.0")));
  writeFileSync(
    stateJson,
    JSON.stringify({
      fetchUrls: config.fetchUrls ?? [config.remoteUrl ?? "git@github.com:openscout-app/scout.git"],
      pushUrls: config.pushUrls ?? [config.remoteUrl ?? "git@github.com:openscout-app/scout.git"],
      fetchShas: config.fetchShas ?? [defaultMainSha],
      fetchCount: 0,
      // Each entry is { oid, commit } or null.
      localTagEntries: config.localTagEntries ?? [config.localTagEntry ?? null],
      localTagChecks: 0,
      createdTagOid: config.createdTagOid ?? defaultTagOid,
      oidToCommit: config.oidToCommit ?? {},
      remoteTagSha: config.remoteTagSha ?? null,
      ghAuthed: config.ghAuthed ?? true,
      dispatchStdout:
        config.dispatchStdout ??
        "Created workflow_dispatch event for release-package-npm.yml at main\nhttps://github.com/openscout-app/scout/actions/runs/98765\n",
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
  const urls = args.includes("--push") ? state.pushUrls : state.fetchUrls;
  console.log(urls.join("\\n"));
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
  const ref = args[args.length - 1];
  if (ref.startsWith("refs/tags/")) {
    const idx = Math.min(state.localTagChecks, state.localTagEntries.length - 1);
    const entry = state.localTagEntries[idx];
    state.localTagChecks += 1;
    if (entry) {
      state.oidToCommit[entry.oid] = entry.commit;
      writeFileSync(${JSON.stringify(stateJson)}, JSON.stringify(state));
      console.log(entry.oid);
      process.exit(0);
    }
    writeFileSync(${JSON.stringify(stateJson)}, JSON.stringify(state));
    process.exit(1);
  }
  if (ref.endsWith("^{commit}")) {
    const oid = ref.slice(0, -("^{commit}".length));
    const commit = state.oidToCommit[oid];
    if (commit) { console.log(commit); process.exit(0); }
    process.exit(1);
  }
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
if (cmd === "tag") {
  const targetSha = args[3];
  const entry = { oid: state.createdTagOid, commit: targetSha };
  state.localTagEntries = [entry];
  state.localTagChecks = 0;
  state.oidToCommit[entry.oid] = entry.commit;
  writeFileSync(${JSON.stringify(stateJson)}, JSON.stringify(state));
  process.exit(0);
}
if (cmd === "push") {
  const refspec = args[args.length - 1];
  const [srcOid] = refspec.split(":");
  state.remoteTagSha = state.oidToCommit[srcOid] ?? null;
  writeFileSync(${JSON.stringify(stateJson)}, JSON.stringify(state));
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
  process.stdout.write(state.dispatchStdout);
  process.exit(0);
}
if (args[0] === "run" && args[1] === "watch") {
  console.log("Watching run " + args[2] + "...");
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
    assert.match(res.stdout, /git push --no-follow-tags origin <tag-oid>:refs\/tags\/v0\.9\.0/);
    assert.match(res.stdout, /gh workflow run release-package-npm\.yml --repo openscout-app\/scout --ref main -f tag=v0\.9\.0 -f npm_tag=latest/);
    const calls = readFileSync(stub.logFile, "utf8");
    assert.doesNotMatch(calls, /^git tag /m);
    assert.doesNotMatch(calls, /^git push /m);
    assert.doesNotMatch(calls, /^gh workflow run /m);
  } finally {
    stub.cleanup();
  }
});

test("CLI --yes creates tag, pushes immutable tag object ID, dispatches, and watches the exact run ID", () => {
  const stub = setupStubEnv({ version: "0.9.0" });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--yes"], {
      env: stub.env,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Published Scout v0\.9\.0 \(latest\) with OIDC provenance/);
    const calls = readFileSync(stub.logFile, "utf8");
    assert.match(calls, /^git remote get-url --push --all origin$/m);
    assert.match(calls, /^git tag -a v0\.9\.0 25585e2100000000000000000000000000000000 -m Scout 0\.9\.0$/m);
    assert.match(calls, /^git push --no-follow-tags origin aaabbbcc00000000000000000000000000000000:refs\/tags\/v0\.9\.0$/m);
    assert.match(calls, /^gh workflow run release-package-npm\.yml --repo openscout-app\/scout --ref main -f tag=v0\.9\.0 -f npm_tag=latest$/m);
    assert.match(calls, /^gh run watch 98765 --repo openscout-app\/scout --exit-status$/m);
    assert.doesNotMatch(calls, /^gh run list /m);
  } finally {
    stub.cleanup();
  }
});

test("CLI fails closed in watch mode when gh workflow run returns no run URL", () => {
  const stub = setupStubEnv({ version: "0.9.0", dispatchStdout: "Dispatched.\n" });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--yes"], {
      env: stub.env,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /gh did not return a workflow run URL to watch/);
    assert.doesNotMatch(res.stderr, /re-run with --no-watch/);
  } finally {
    stub.cleanup();
  }
});

test("CLI refuses divergent pushurl without echoing any part of the rejected URL", () => {
  const stub = setupStubEnv({
    version: "0.9.0",
    fetchUrls: ["git@github.com:openscout-app/scout.git"],
    pushUrls: ["https://token-user:topsecret@github.com/evil/scout.git?access_token=secret2"],
  });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--dry-run"], {
      env: stub.env,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /push URL does not match canonical repository/);
    assert.doesNotMatch(res.stderr, /topsecret|secret2|evil/);
  } finally {
    stub.cleanup();
  }
});

test("CLI refuses if local tag changes to another commit before push", () => {
  const stub = setupStubEnv({
    version: "0.9.0",
    localTagEntries: [
      null,
      {
        oid: "1234567800000000000000000000000000000000",
        commit: "deadbeef00000000000000000000000000000000",
      },
    ],
  });
  try {
    const res = spawnSync(process.execPath, [scriptPath, "--yes"], {
      env: stub.env,
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Local tag v0\.9\.0 already exists at deadbeef/);
    const calls = readFileSync(stub.logFile, "utf8");
    assert.doesNotMatch(calls, /^git tag /m);
    assert.doesNotMatch(calls, /^git push /m);
    assert.doesNotMatch(calls, /^gh workflow run /m);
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

test("CLI refuses non-TTY execution without --yes and bun run forwards arguments", () => {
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

  const bunHelp = spawnSync("bun", ["run", "publish:npm", "--", "--help"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(
    bunHelp.status,
    0,
    bunHelp.error?.message || bunHelp.stderr || bunHelp.stdout || "bun run publish:npm failed",
  );
  assert.match(bunHelp.stdout, /bun run publish:npm \[version\] \[options\]/);
});
