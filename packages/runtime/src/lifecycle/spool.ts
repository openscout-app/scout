import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

/** A spooled event older than this is dropped unread: its session has long moved on. */
export const LIFECYCLE_SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** `<epoch seconds>.<hook pid>.<harness>.<hook point>.json`, as the hook writes it. */
const SPOOL_FILE = /^\d+\.\d+\.([a-z]+)\.([A-Za-z]+)\.json$/;

export type SpooledEvent = {
  harness: string;
  /** The harness's own hook name, such as `PreToolUse`. */
  point: string;
  input: unknown;
  inputError?: unknown;
  /** When the hook wrote the event, in milliseconds. */
  at: number;
};

export type SpoolReplay = { replayed: number; dropped: number };

/**
 * Replays the hook spool in the order the events happened, removing each file
 * once it is handed to `dispatch`. Files that are not events, still being
 * written, or older than the age limit are skipped or dropped. Never throws for
 * a missing spool.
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
  const files: Array<{ path: string; harness: string; point: string; at: number }> = [];
  for (const name of names) {
    const match = SPOOL_FILE.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    try { files.push({ path, harness: match[1]!, point: match[2]!, at: (await stat(path)).mtimeMs }); } catch { /* gone already */ }
  }
  files.sort((a, b) => a.at - b.at);
  let replayed = 0, dropped = 0;
  for (const file of files) {
    if (now - file.at > LIFECYCLE_SPOOL_MAX_AGE_MS) {
      await rm(file.path, { force: true });
      dropped++;
      continue;
    }
    let input: unknown = null, inputError: unknown;
    try { input = JSON.parse(await readFile(file.path, "utf8")); } catch (error) { inputError = error; }
    // Remove before dispatch: an event that fails once is reported, not replayed forever.
    await rm(file.path, { force: true });
    await dispatch({ harness: file.harness, point: file.point, input, at: Math.floor(file.at), ...(inputError !== undefined ? { inputError } : {}) });
    replayed++;
  }
  return { replayed, dropped };
}
