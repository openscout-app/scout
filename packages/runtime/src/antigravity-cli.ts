import { spawnSync } from "node:child_process";

/** The oldest agy whose interactive screens Scout's tmux driver was checked against. */
export const ANTIGRAVITY_TMUX_MIN_VERSION = "1.5.19";

type AgyRunner = (args: string[]) => string | null;

function runAgy(executable: string): AgyRunner {
  return (args) => {
    const result = spawnSync(executable, args, { encoding: "utf8", timeout: 5_000 });
    return result.status === 0 ? `${result.stdout ?? ""}` : null;
  };
}

/** Orders dotted versions numerically: 1.5.19 < 1.5.20 < 1.6.0. */
export function compareAntigravityVersions(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** Whether Scout's tmux driver knows this agy's screens. An unknown version is not refused. */
export function antigravityVersionSupportsTmux(version: string | null): boolean {
  return version === null || compareAntigravityVersions(version, ANTIGRAVITY_TMUX_MIN_VERSION) >= 0;
}

let cachedVersion: { executable: string; value: string | null; at: number } | undefined;
const VERSION_CACHE_MS = 10 * 60_000;

/** `agy --version`, read at most every ten minutes. Null when agy cannot say. */
export function readAntigravityVersion(executable = "agy", run?: AgyRunner, now = Date.now()): string | null {
  if (!run && cachedVersion && cachedVersion.executable === executable && now - cachedVersion.at < VERSION_CACHE_MS) {
    return cachedVersion.value;
  }
  const output = (run ?? runAgy(executable))(["--version"]);
  const value = output?.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
  if (!run) cachedVersion = { executable, value, at: now };
  return value;
}
