#!/usr/bin/env bun
/**
 * Permanent cross-language compatibility gate for the direct Tailscale Muse → MacBook journey.
 *
 * Runs both:
 *  1. Runtime TypeScript journey gate (real broker-daemon, mesh-bind-controller, ingress gate)
 *  2. Python scout-tailscale 0.4.0 connector journey gate against the real TypeScript guest gate
 *
 * Fails loudly if a required Python interpreter with `cryptography` is unavailable — never
 * reports a false green by silently skipping the connector suite.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const connectorDir = join(root, "packages", "scout-tailscale");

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

function findConnectorPython(): string {
  const candidates = [
    process.env.SCOUT_TAILSCALE_PYTHON?.trim(),
    join(connectorDir, ".venv", "bin", "python"),
    "python3.14",
    "python3.13",
    "python3.12",
    "python3",
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (candidate.includes("/") && !existsSync(candidate)) continue;
    const probe = Bun.spawnSync({
      cmd: [candidate, "-c", "import cryptography; print(cryptography.__version__)"],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (probe.exitCode === 0) {
      return candidate;
    }
  }

  console.error(
    "connections-gate: no Python 3 interpreter with `cryptography` found.\n"
    + "Set SCOUT_TAILSCALE_PYTHON=/path/to/python (or create packages/scout-tailscale/.venv with `uv venv --python 3.14 packages/scout-tailscale/.venv && uv pip install --python packages/scout-tailscale/.venv/bin/python cryptography`).",
  );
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
    "discover",
    "-s",
    join(connectorDir, "tests"),
    "-p",
    "test_journey_gate.py",
    "-v",
  ],
  {
    ...process.env,
    PYTHONPATH: pythonPath,
    SCOUT_CONNECTIONS_GATE_REQUIRED: "1",
  },
);
