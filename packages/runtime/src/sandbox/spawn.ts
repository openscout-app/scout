/**
 * Single audited streaming process launcher for sandbox provider `exec()` calls.
 * Keeps `node:child_process` confined to one file in `packages/runtime/src/sandbox/`.
 */

import { spawn } from "node:child_process";
import type { SandboxProcess } from "@openscout/protocol";

export function spawnSandboxProcess(
  binary: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: "pipe" | "ignore";
  } = {},
): SandboxProcess {
  const child = spawn(binary, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: [options.stdin === "ignore" ? "ignore" : "pipe", "pipe", "pipe"],
  });
  const exitCode = new Promise<number>((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("close", (code) => resolveExit(code ?? 1));
  });
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exitCode,
    kill(signal?: string) {
      child.kill((signal as NodeJS.Signals | undefined) ?? "SIGTERM");
    },
  };
}
