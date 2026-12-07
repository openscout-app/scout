import { randomBytes } from "node:crypto";

/**
 * Qualified process ownership for local runtime locks and claims.
 *
 * A bare PID can be recycled by the OS after a crash or reboot. Combining the
 * PID with a per-process-instance random token guarantees that a newly started
 * process with a recycled PID never mistakes an older process's lock file for
 * its own and deletes it while another instance still relies on the slot.
 */

export const PROCESS_INSTANCE_TOKEN = randomBytes(8).toString("hex");

export type ProcessClaim = {
  pid: number;
  token: string;
};

export function currentProcessClaim(): ProcessClaim {
  return { pid: process.pid, token: PROCESS_INSTANCE_TOKEN };
}

/** Format one lock-file line carrying PID, timestamp, and process-instance token. */
export function formatProcessClaimLine(now: number, claim: ProcessClaim = currentProcessClaim()): string {
  return `${claim.pid} ${now} ${claim.token}\n`;
}

/**
 * True when a lock-file line belongs to `claim`.
 *
 * Lines written with a process token require both PID and token to match, so a
 * recycled PID from another process never matches. Legacy two-field lines
 * (`"<pid> <timestamp>"`) fall back to PID matching so upgrades remain seamless.
 */
export function isProcessClaimOwnedBy(line: string, claim: ProcessClaim = currentProcessClaim()): boolean {
  const parts = line.trim().split(/\s+/u);
  if (parts.length < 2) return false;
  const pid = Number(parts[0]);
  if (!Number.isInteger(pid) || pid !== claim.pid) return false;
  if (parts.length >= 3) return parts[2] === claim.token;
  return true;
}
