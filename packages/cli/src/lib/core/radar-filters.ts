import { homedir } from "node:os";
import { resolve } from "node:path";

import { ScoutCliError } from "../shared/errors.ts";

export function resolveRadarProjectFilter(rawValue: string, currentDirectory: string, homeDir = homedir()): string {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new ScoutCliError("missing value for --project");
  }
  if (trimmed === "~") {
    return resolve(homeDir);
  }
  if (trimmed.startsWith("~/")) {
    return resolve(homeDir, trimmed.slice(2));
  }
  if (
    trimmed === "."
    || trimmed === ".."
    || trimmed.startsWith("./")
    || trimmed.startsWith("../")
    || trimmed.startsWith("/")
  ) {
    return resolve(currentDirectory, trimmed);
  }
  return trimmed;
}

const RADAR_SINCE_DURATION_RE = /^(\d+(?:\.\d+)?)(s|m|h|d)$/i;
const RADAR_MAX_AGE_SECONDS_CAP = 365 * 86_400;

export function parseRadarSinceSeconds(rawValue: string): number {
  const trimmed = rawValue.trim();
  const match = RADAR_SINCE_DURATION_RE.exec(trimmed);
  if (!match) {
    throw new ScoutCliError(`invalid --since duration: ${rawValue} (expected e.g. 30m, 2h, 24h, 7d)`);
  }
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const multiplier = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3_600 : 86_400;
  const seconds = Math.round(amount * multiplier);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > RADAR_MAX_AGE_SECONDS_CAP) {
    throw new ScoutCliError(`invalid --since duration: ${rawValue} (must be between 1s and 365d)`);
  }
  return seconds;
}
