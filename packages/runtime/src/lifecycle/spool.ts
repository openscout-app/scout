import { chmod, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import type { LifecycleHookMeta } from "./types.js";

/** A spooled event older than this is dropped unread: its session has long moved on. */
export const LIFECYCLE_SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A staging file this old was left by a hook that died while writing it. */
export const LIFECYCLE_SPOOL_STALE_PART_MS = 5 * 60 * 1000;

/** `<epoch seconds>.<hook pid>.<harness>.<hook point>.json`, as the hook writes it. */
const SPOOL_FILE = /^(\d+)\.(\d+)\.([a-z]+)\.([A-Za-z]+)\.json$/;
/** The hook's header line: `v=<version> pid=<harness pid> agent=<Scout agent, possibly empty>`. */
const HEADER = /^v=(\d+) pid=(\d*) agent=(.*)$/;

export type SpooledEvent = {
  harness: string;
  /** The harness's own hook name, such as `PreToolUse`. */
  point: string;
  input: unknown;
  inputError?: unknown;
  /** When the event happened, in milliseconds. */
  at: number;
  meta: LifecycleHookMeta;
};

export type SpoolReplay = { replayed: number; dropped: number };

/** Splits a spool file into the hook's header and the raw input. A file with no header is all input. */
export function parseSpoolFile(text: string, eventId: string): { meta: LifecycleHookMeta; input: unknown; inputError?: unknown } {
  const newline = text.indexOf("\n");
  const header = newline >= 0 ? HEADER.exec(text.slice(0, newline)) : null;
  const body = header ? text.slice(newline + 1) : text;
  const meta: LifecycleHookMeta = { eventId };
  if (header) {
    meta.hookVersion = Number(header[1]);
    if (header[2]) meta.pid = Number(header[2]);
    const agent = header[3]!.trim();
    if (agent) meta.agent = agent.slice(0, 200);
  }
  try { return { meta, input: JSON.parse(body) }; } catch (error) { return { meta, input: null, inputError: error }; }
}

/**
 * Replays the hook spool in the order the events happened: by the second the
 * hook started, then by the hook's pid. Each file is removed only after its
 * event is handed to `dispatch`; a file that cannot be read stays for the next
 * sweep. Events past the age limit, and staging files a dead hook left behind,
 * are removed. Never throws for a missing spool.
 */
export async function replayLifecycleSpool(
  dir: string,
  dispatch: (event: SpooledEvent) => Promise<void>,
  now = Date.now(),
): Promise<SpoolReplay> {
  let names: string[];
  try { names = await readdir(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { replayed: 0, dropped: 0 };
    throw error;
  }
  // The spool holds raw prompts and tool output: keep it private even if an older hook made it.
  await chmod(dir, 0o700).catch(() => undefined);
  const files: Array<{ path: string; id: string; second: number; pid: number; harness: string; point: string }> = [];
  for (const name of names) {
    const path = join(dir, name);
    if (name.endsWith(".part")) {
      try { if (now - (await stat(path)).mtimeMs > LIFECYCLE_SPOOL_STALE_PART_MS) await rm(path, { force: true }); } catch { /* gone already */ }
      continue;
    }
    const match = SPOOL_FILE.exec(name);
    if (!match) continue;
    files.push({ path, id: `${match[1]}.${match[2]}`, second: Number(match[1]), pid: Number(match[2]), harness: match[3]!, point: match[4]! });
  }
  files.sort((a, b) => a.second - b.second || a.pid - b.pid);
  let replayed = 0, dropped = 0;
  for (const file of files) {
    if (now - file.second * 1000 > LIFECYCLE_SPOOL_MAX_AGE_MS) {
      await rm(file.path, { force: true });
      dropped++;
      continue;
    }
    let text: string, written: number;
    try {
      text = await readFile(file.path, "utf8");
      written = (await stat(file.path)).mtimeMs;
    } catch {
      continue; // Unreadable for now: the next sweep tries again.
    }
    const parsed = parseSpoolFile(text, file.id);
    // The id names the second; the write time, kept inside that second, gives finer order.
    const at = Math.min(Math.max(Math.floor(written), file.second * 1000), file.second * 1000 + 999);
    await dispatch({ harness: file.harness, point: file.point, at, ...parsed });
    await rm(file.path, { force: true });
    replayed++;
  }
  return { replayed, dropped };
}
