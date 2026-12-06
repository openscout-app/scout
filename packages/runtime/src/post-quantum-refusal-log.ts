/**
 * Post-quantum refusals that happen outside the runtime process.
 *
 * Phone pairing runs in its own process, so a classical Noise handshake that
 * it refuses (close code 4008) would never reach the runtime's in-memory
 * refusal list. The pairing bridge also writes each refusal to
 * `post-quantum-refusals.json` in the pairing directory (0600, at most 64
 * entries), and the runtime merges that file into its post-quantum status,
 * so `scout doctor`, `scout hosts` and `scout mesh doctor` show them.
 */

import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import {
  PEER_NOT_POST_QUANTUM,
  postQuantumStatus,
  type PostQuantumRefusal,
  type PostQuantumStatus,
} from "./post-quantum-policy.js";
import { resolveOpenScoutPairingHome } from "./support-paths.js";

export const POST_QUANTUM_REFUSALS_FILE = "post-quantum-refusals.json";
const MAX_PERSISTED_REFUSALS = 64;

const keyOf = (entry: PostQuantumRefusal) => `${entry.channel}\u0000${entry.peer}`;

function validEntry(value: unknown): value is PostQuantumRefusal {
  const entry = value as PostQuantumRefusal;
  return Boolean(entry) && entry.code === PEER_NOT_POST_QUANTUM
    && typeof entry.channel === "string" && typeof entry.peer === "string"
    && typeof entry.reason === "string" && typeof entry.message === "string"
    && Number.isFinite(entry.firstAt) && Number.isFinite(entry.lastAt) && Number.isFinite(entry.count);
}

/** Refusals other processes on this machine recorded, newest first. */
export function readPersistedPostQuantumRefusals(pairingDir: string = resolveOpenScoutPairingHome()): PostQuantumRefusal[] {
  const path = join(pairingDir, POST_QUANTUM_REFUSALS_FILE);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; refusals?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.refusals)) return [];
    return parsed.refusals.filter(validEntry).sort((a, b) => b.lastAt - a.lastAt).slice(0, MAX_PERSISTED_REFUSALS);
  } catch {
    return [];
  }
}

/** Keep one refusal (as recordPostQuantumRefusal returned it) for the runtime. Best effort. */
export function persistPostQuantumRefusal(entry: PostQuantumRefusal, pairingDir: string = resolveOpenScoutPairingHome()): void {
  try {
    mkdirSync(pairingDir, { recursive: true, mode: 0o700 });
    const others = readPersistedPostQuantumRefusals(pairingDir).filter((existing) => keyOf(existing) !== keyOf(entry));
    const refusals = [entry, ...others].slice(0, MAX_PERSISTED_REFUSALS);
    const path = join(pairingDir, POST_QUANTUM_REFUSALS_FILE);
    const stage = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ version: 1, refusals }, null, 2)}\n`);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      try { unlinkSync(stage); } catch { /* already gone */ }
      throw error;
    }
    closeSync(fd);
    renameSync(stage, path);
    chmodSync(path, 0o600);
  } catch (error) {
    console.warn(`[openscout] could not keep a post-quantum refusal for scout doctor: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** postQuantumStatus with the refusals the pairing bridge recorded merged in. */
export function postQuantumStatusWithPairing(
  env: Record<string, string | undefined> = process.env,
  pairingDir: string = resolveOpenScoutPairingHome(),
): PostQuantumStatus {
  const status = postQuantumStatus(env);
  const merged = new Map<string, PostQuantumRefusal>();
  for (const entry of [...readPersistedPostQuantumRefusals(pairingDir), ...status.refusals]) {
    const existing = merged.get(keyOf(entry));
    if (!existing || entry.lastAt >= existing.lastAt) merged.set(keyOf(entry), entry);
  }
  return { ...status, refusals: [...merged.values()].sort((a, b) => b.lastAt - a.lastAt) };
}
