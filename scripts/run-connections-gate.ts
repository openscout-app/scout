#!/usr/bin/env bun
/**
 * Permanent cross-language compatibility gate for the direct Tailscale Muse → MacBook journey.
 *
 * Runs both:
 *  1. Runtime TypeScript journey gate (real broker-daemon, mesh-bind-controller, ingress gate)
 *  2. Python scout-tailscale 0.4.0 connector journey gate against the real TypeScript guest gate
 *
 * Fails loudly if a required Python >=3.11 interpreter with `cryptography>=48,<51` and
 * ML-DSA-65 support is unavailable — never reports a false green by silently skipping
 * the connector suite or matching zero test files.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const connectorDir = join(root, "packages", "scout-tailscale");
const journeyTestFile = join(connectorDir, "tests", "test_journey_gate.py");

const PYTHON_PREREQ_PROBE = [
  "import sys, cryptography",
  "from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PrivateKey",
  "assert sys.version_info >= (3, 11)",
  "major = int(cryptography.__version__.split('.')[0])",
  "assert 48 <= major < 51",
  "assert MLDSA65PrivateKey is not None",
].join("; ");

function runOrExit(cmd: string[], env: Record<string, string | undefined> = process.env): void {
  const proc = Bun.spawnSync({
    cmd,
    cwd: root,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    process.exit(proc.exitCode ?? 1);
  }
}

function resolveExecutable(candidate: string): string | null {
  if (candidate.includes("/")) {
    return existsSync(candidate) ? candidate : null;
  }
  return Bun.which(candidate);
}

function findConnectorPython(): string {
  const candidates = [
    process.env.SCOUT_TAILSCALE_PYTHON?.trim(),
    join(connectorDir, ".venv", "bin", "python"),
    "python3.14",
    "python3.13",
    "python3.12",
    "python3.11",
    "python3",
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    const resolved = resolveExecutable(candidate);
    if (!resolved) continue;
    try {
      const probe = Bun.spawnSync({
        cmd: [resolved, "-c", PYTHON_PREREQ_PROBE],
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (probe.exitCode === 0) {
        return resolved;
      }
    } catch {
      // Missing or unexecutable candidate; keep walking the list.
    }
  }

  console.error(
    "connections-gate: no Python >=3.11 interpreter with cryptography>=48,<51 and ML-DSA-65 support found.\n"
    + "Set SCOUT_TAILSCALE_PYTHON=/path/to/python (or create packages/scout-tailscale/.venv with "
    + "`uv venv --python 3.14 packages/scout-tailscale/.venv && uv pip install --python packages/scout-tailscale/.venv/bin/python 'cryptography>=48,<51'`).",
  );
  process.exit(1);
}

if (!existsSync(journeyTestFile)) {
  console.error(`connections-gate: required connector journey test missing at ${journeyTestFile}`);
  process.exit(1);
}

runOrExit([
  "bun",
  "test",
  "packages/runtime/src/muse-direct-journey.test.ts",
  "packages/runtime/src/guest-transport-bind.test.ts",
  "packages/runtime/src/broker-daemon-guest.test.ts",
]);

const python = findConnectorPython();
const existingPythonPath = process.env.PYTHONPATH?.trim();
const pythonPath = existingPythonPath
  ? `${join(connectorDir, "src")}:${existingPythonPath}`
  : join(connectorDir, "src");

runOrExit(
  [
    python,
    "-m",
    "unittest",
    "-v",
    journeyTestFile,
  ],
  {
    ...process.env,
    PYTHONPATH: pythonPath,
    SCOUT_CONNECTIONS_GATE_REQUIRED: "1",
  },
);
