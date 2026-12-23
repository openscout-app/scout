import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const workflow = name => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
test('only stable npm publication records a Production deployment while dev retains signing access', () => {
  const source = workflow('release-package-npm');
  assert.match(source, /runs-on: ubuntu-latest/);
  assert.doesNotMatch(source, /MACOS_DEVELOPER_ID_APPLICATION|dtolnay\/rust-toolchain/);
  assert.match(source, /environment:\s+name: Production\s+#.*\n\s+deployment: \$\{\{ inputs.npm_tag == 'latest' \}\}/);
});
test('scoutd native npm publication is isolated on macOS with explicit scoutd-v tags', () => {
  const source = workflow('release-scoutd-npm');
  assert.match(source, /runs-on: macos-15/);
  assert.match(source, /scoutd-v\*/);
  assert.match(source, /OPENSCOUT_REQUIRE_SCOUTD_SIGN: "1"/);
  assert.match(source, /NPM_CONFIG_PROVENANCE: "true"/);
  assert.match(source, /bash scripts\/ship-scoutd-npm\.sh --publish/);
});
test('production reconciliation is manual, read-only and verifies before reporting success', () => {
  const source = workflow('verify-production-release');
  assert.match(source, /workflow_dispatch:/);
  assert.match(source, /permissions:\s+contents: read/);
  assert.match(source, /group: release-package-npm/);
  assert.ok(source.indexOf('Verify stable release identity') < source.indexOf('Install verified package'));
  assert.ok(source.indexOf('Recheck stable pointers') < source.indexOf('Retain production verification'));
  assert.match(source, /--ignore-scripts/);
  assert.doesNotMatch(source, /npm publish|dist-tag add|deployments: write|id-token: write/);
});
test('TUI-created releases are titled, carry the docs notes, and only dev releases are prereleases', () => {
  const source = workflow('release-scout-tui');
  const snippet = source.slice(source.indexOf('            prerelease=(--prerelease=false)'), source.indexOf('\n          fi', source.indexOf('            prerelease=(--prerelease=false)')));
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const temp = mkdtempSync(join(tmpdir(), 'scout-tui-release.'));
  try {
    // 0.5.1 has a docs/releases.md section; the other two do not.
    for (const [version, prerelease, notes] of [['0.5.1', false, true], ['0.3.8', false, false], ['0.3.6-dev.3', true, false]]) {
      const result = spawnSync('bash', ['-c', `set -euo pipefail; gh() { printf '%s\\n' "$@"; }; VERSION="$1"; TAG="v$1"; SOURCE="$2"; RUNNER_TEMP="$3"; GITHUB_REPOSITORY=openscout-app/scout; ${snippet}`, '--', version, repo, temp], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const args = result.stdout.split('\n');
      assert.equal(args[args.indexOf('--title') + 1], `Scout v${version}`);
      assert.equal(args.includes('--prerelease'), prerelease);
      assert.ok(args.includes('--latest=false'));
      assert.equal(args.includes('--notes-file'), notes, version);
      assert.equal(args.includes('--generate-notes'), !notes, version);
      assert.ok(!args.includes('--notes'));
      if (notes) {
        assert.match(readFileSync(args[args.indexOf('--notes-file') + 1], 'utf8'), /^\* Replace six CLI verbs with ask and reply/m);
      }
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
test('MCP Registry publication lists stable releases only, through GitHub OIDC and a pinned publisher', () => {
  const source = workflow('publish-mcp-registry');
  assert.match(source, /release:\s+types: \[released\]/);
  assert.match(source, /permissions:\s+contents: read\s+id-token: write/);
  assert.match(source, /!github\.event\.release\.prerelease/);
  assert.match(source, /mcp-publisher login github-oidc/);
  assert.match(source, /MCP_PUBLISHER_SHA256: "[0-9a-f]{64}"/);
  assert.match(source, /sha256sum -c -/);
  assert.doesNotMatch(source, /secrets\./);
  assert.ok(source.indexOf('Wait for the npm package') < source.indexOf('Publish to the MCP Registry'));
  const start = source.indexOf('          if [[ ! "$TAG"');
  const snippet = source.slice(start, source.indexOf('>> "$GITHUB_OUTPUT"\n\n', start) + '>> "$GITHUB_OUTPUT"'.length);
  const dir = mkdtempSync(join(tmpdir(), 'scout-registry-workflow.'));
  try {
    const cases = [
      ['v0.4.3', 'released', true], ['v1.0.0', 'released', true],
      ['v0.4.3', 'a prerelease', false], ['v0.4.3', 'a draft', false], ['v0.4.3', 'missing', false],
      ['v0.4.3', 'error', 'fail'],
      ['v0.4.3-dev.1', 'released', false], ['0.4.3', 'released', false], ['v0.4', 'released', false],
    ];
    for (const [tag, state, publish] of cases) {
      const output = join(dir, `${tag}-${state}`);
      // gh reports a missing release as "release not found"; any other error must fail the run.
      const gh = `gh() { case "$STATE" in missing) echo 'release not found' >&2; return 1;; error) echo 'HTTP 401: Bad credentials' >&2; return 1;; esac; printf '%s\\n' "$STATE"; }`;
      const result = spawnSync('bash', ['-c', `set -euo pipefail; ${gh}; TAG="$1"; STATE="$2"; GITHUB_OUTPUT="$3"; GITHUB_REPOSITORY=openscout-app/scout; ${snippet}`, '--', tag, state, output], { encoding: 'utf8' });
      if (publish === 'fail') {
        assert.notEqual(result.status, 0, `${tag} ${state}`);
        assert.match(result.stderr, /Could not read the GitHub release for v0\.4\.3/);
        assert.equal(existsSync(output) && readFileSync(output, 'utf8').includes('publish='), false);
        continue;
      }
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, 'utf8').includes('publish=true'), publish, `${tag} ${state}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('the hosted release path dispatches the MCP Registry listing for stable versions', () => {
  const source = workflow('release-scout-tui');
  const job = source.slice(source.indexOf('\n  publish:'));
  assert.match(job, /permissions:\s+actions: write\s+contents: write/);
  const step = job.slice(job.indexOf('- name: List the release in the MCP Registry'));
  assert.match(step, /if: \$\{\{ !contains\(needs\.resolve\.outputs\.version, '-'\) \}\}/);
  assert.match(step, /gh workflow run publish-mcp-registry\.yml --repo "\$GITHUB_REPOSITORY" --ref main -f tag="\$TAG"/);
});
test('release-scout-tui builds all four target archives using one non-arm64 macOS runner with fail-fast disabled', () => {
  const source = workflow('release-scout-tui');
  assert.match(source, /^run-name:\s+Release scout-tui \$\{\{ inputs\.tag \|\| github\.event\.workflow_run\.head_sha \}\}$/m);
  const buildJob = source.slice(source.indexOf('\n  build:'), source.indexOf('\n  publish:'));
  assert.match(buildJob, /fail-fast: false/);
  assert.match(buildJob, /runner: macos-15-intel/);
  assert.doesNotMatch(buildJob, /runner: macos-15(?:\s|$)/);
  for (const spec of [
    'darwin-x64:x86_64-apple-darwin:true',
    'darwin-arm64:aarch64-apple-darwin:false',
    'linux-x64:x86_64-unknown-linux-musl:true',
    'linux-arm64:aarch64-unknown-linux-musl:true',
  ]) {
    assert.ok(buildJob.includes(spec), `missing build target ${spec}`);
  }
  assert.match(buildJob, /codesign --verify --strict "\$bin"/);
});
test('release-package-npm manifest validator accepts the current SCOUT_APP_VERSION declaration', () => {
  const source = workflow('release-package-npm');
  const startMarker = "          node --input-type=module <<'JS'\n";
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, 'Validate release manifest script missing');
  const end = source.indexOf('\n          JS', start + startMarker.length);
  assert.ok(end > start, 'Validate release manifest heredoc end missing');
  const script = source
    .slice(start + startMarker.length, end)
    .split('\n')
    .map(line => line.replace(/^          /, ''))
    .join('\n');
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repo,
    env: { ...process.env, RELEASE_VERSION: version, RELEASE_TAG: `v${version}` },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
