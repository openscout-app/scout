#!/usr/bin/env bash
# Build, sign, verify, and publish @openscout/scoutd-darwin-arm64.
#
# Independent from the JS/TS @openscout/scout release stream: run only when
# crates/scoutd changes and its version is bumped.

set -euo pipefail
cd "$(dirname "$0")/.."

MODE="${1:---prepare}"
if [[ "$#" -gt 1 ]]; then
  echo "ERROR: unexpected extra arguments: ${*:2}" >&2
  exit 1
fi

case "$MODE" in
  --prepare) MODE="prepare" ;;
  --publish) MODE="publish" ;;
  -h|--help)
    echo "Usage: scripts/ship-scoutd-npm.sh [--prepare|--publish]"
    exit 0
    ;;
  *)
    echo "ERROR: unknown mode: $MODE" >&2
    exit 1
    ;;
esac

export OPENSCOUT_REQUIRE_SCOUTD_SIGN=1
export npm_config_cache="${npm_config_cache:-${TMPDIR:-/tmp}/openscout-npm-cache}"
mkdir -p "$npm_config_cache"

PACKAGE_DIR="packages/scoutd-darwin-arm64"
PACKAGE_NAME=$(node -p "require('./${PACKAGE_DIR}/package.json').name")
PACKAGE_VERSION=$(node -p "require('./${PACKAGE_DIR}/package.json').version")
EXPECTED_REPOSITORY="https://github.com/openscout-app/scout"
RELEASE_SHA=$(git rev-parse HEAD^{commit})
OUTPUT_DIR="${SCOUTD_RELEASE_OUT_DIR:-$(git rev-parse --path-format=absolute --git-common-dir)/scout-release/scoutd/${PACKAGE_VERSION}-${RELEASE_SHA}}"
TARBALL_NAME="openscout-scoutd-darwin-arm64-${PACKAGE_VERSION}.tgz"
TARBALL_PATH="${OUTPUT_DIR}/${TARBALL_NAME}"

mkdir -p "$OUTPUT_DIR"

echo "Building and signing ${PACKAGE_NAME}@${PACKAGE_VERSION} (${RELEASE_SHA})…"
node "${PACKAGE_DIR}/scripts/build.mjs"

BINARY="${PACKAGE_DIR}/bin/scoutd"
if ! file "$BINARY" | grep -q "Mach-O 64-bit executable arm64"; then
  echo "ERROR: ${BINARY} is not a macOS arm64 Mach-O binary" >&2
  exit 1
fi
codesign --verify --strict --verbose=2 "$BINARY"
SIGNATURE_DETAILS="$(codesign -dv --verbose=4 "$BINARY" 2>&1)"
if ! printf '%s\n' "$SIGNATURE_DETAILS" | grep -q '^Authority=Developer ID Application:'; then
  echo "ERROR: ${BINARY} is not signed with Developer ID Application" >&2
  exit 1
fi

STAGE_DIR=$(mktemp -d "${TMPDIR:-/tmp}/scoutd-npm-pack.XXXXXX")
cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

PACK_ROOT="${STAGE_DIR}/pack"
mkdir -p "$PACK_ROOT"
cp -R "${PACKAGE_DIR}/." "$PACK_ROOT/"
node scripts/prepare-publish-manifest.mjs "$PACK_ROOT" "$PWD"
node -e '
  const { readFileSync, writeFileSync } = require("node:fs");
  const manifestPath = process.argv[1];
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.gitHead = process.argv[2];
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
' "$PACK_ROOT/package.json" "$RELEASE_SHA"

(
  cd "$PACK_ROOT"
  npm pack --ignore-scripts --pack-destination "$OUTPUT_DIR" >/dev/null
)

if [[ ! -f "$TARBALL_PATH" ]]; then
  echo "ERROR: npm pack did not produce ${TARBALL_PATH}" >&2
  exit 1
fi

node scripts/check-packed-manifests.mjs --tarball "$TARBALL_PATH"

PACKED_REPO=$(tar -xOf "$TARBALL_PATH" package/package.json | node -e '
  const pkg = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  process.stdout.write((pkg.repository?.url || "").replace(/^git\+/, "").replace(/\.git$/, ""));
')
if [[ "$PACKED_REPO" != "$EXPECTED_REPOSITORY" ]]; then
  echo "ERROR: packed repository is ${PACKED_REPO:-missing}, expected ${EXPECTED_REPOSITORY}" >&2
  exit 1
fi

echo "✓ Verified signed candidate: ${TARBALL_PATH}"

if [[ "$MODE" == "prepare" ]]; then
  echo "To publish:"
  echo "  npm publish \"${TARBALL_PATH}\" --access public --registry https://registry.npmjs.org"
  exit 0
fi

NPM_PUBLISH_ARGS=(--access public --registry https://registry.npmjs.org)
if [[ "${NPM_CONFIG_PROVENANCE:-}" == "true" ]]; then
  NPM_PUBLISH_ARGS+=(--provenance)
fi

npm publish "$TARBALL_PATH" "${NPM_PUBLISH_ARGS[@]}"
echo "✓ Published ${PACKAGE_NAME}@${PACKAGE_VERSION} from ${RELEASE_SHA}."
