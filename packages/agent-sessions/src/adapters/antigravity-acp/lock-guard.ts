import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

import { ANTIGRAVITY_APP_DATA_DIRS } from "./app-data-dir.js";

const execFileAsync = promisify(execFile);
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isDesktopLanguageServerCommand(command: string): boolean {
  const base = basename(command.trim()).toLowerCase();
  return base === "language_server" || base.startsWith("language_server_");
}

export type AntigravityPresenceLockCheck = {
  heldByDesktopApp: boolean;
  desktopPids: number[];
  otherPids: number[];
};

/**
 * Inspects `presence/<sessionId>.lock` via `lsof` right before `agy acp` spawns
 * so a headless ACP worker can never open a second SQLite writer against a
 * conversation currently locked by `Antigravity.app` (`language_server`).
 */
export async function checkAntigravityPresenceLock(
  sessionId: string | null | undefined,
  options: {
    home?: string;
    execLsof?: (lockPaths: string[]) => Promise<string>;
  } = {},
): Promise<AntigravityPresenceLockCheck> {
  const empty: AntigravityPresenceLockCheck = {
    heldByDesktopApp: false,
    desktopPids: [],
    otherPids: [],
  };
  const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!trimmed || !SESSION_UUID_RE.test(trimmed)) return empty;

  const home = options.home || homedir();
  const lockPaths: string[] = [];
  for (const dir of ANTIGRAVITY_APP_DATA_DIRS) {
    const candidate = join(home, ".gemini", dir, "presence", `${trimmed}.lock`);
    if (existsSync(candidate)) {
      lockPaths.push(candidate);
    }
  }
  if (lockPaths.length === 0) return empty;

  const runLsof =
    options.execLsof
    ?? (async (paths: string[]) => {
      try {
        const { stdout } = await execFileAsync("lsof", ["-nP", "-Fpc", "--", ...paths], {
          timeout: 3_000,
          maxBuffer: 64 * 1024,
        });
        return String(stdout ?? "");
      } catch (error) {
        const err = error as { code?: number | string; stderr?: string };
        if (err.code === 1 && !String(err.stderr ?? "").trim()) return "";
        throw error;
      }
    });

  const stdout = await runLsof(lockPaths);
  if (!stdout.trim()) return empty;

  const desktopPids = new Set<number>();
  const otherPids = new Set<number>();
  let currentPid: number | null = null;
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      const parsed = Number.parseInt(value, 10);
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (tag === "c" && currentPid !== null && currentPid !== process.pid) {
      if (isDesktopLanguageServerCommand(value)) {
        desktopPids.add(currentPid);
      } else {
        otherPids.add(currentPid);
      }
    }
  }

  return {
    heldByDesktopApp: desktopPids.size > 0,
    desktopPids: [...desktopPids],
    otherPids: [...otherPids],
  };
}

export async function assertAntigravitySessionNotHeldByDesktopApp(
  sessionId: string | null | undefined,
  options: {
    home?: string;
    execLsof?: (lockPaths: string[]) => Promise<string>;
  } = {},
): Promise<void> {
  const lock = await checkAntigravityPresenceLock(sessionId, options);
  if (lock.heldByDesktopApp) {
    throw new Error(
      "This conversation is open in Antigravity App. Enable the Scout plugin in Antigravity App to message it in place, or close it there to resume headlessly.",
    );
  }
}
