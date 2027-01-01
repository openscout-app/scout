import { observeOpenWrites } from "./darwin-file-events.js";
import { watch, type FSWatcher } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

type Listener = (name: string | null, lost: boolean) => void;
type Directory = { handle: FSWatcher; listeners: Set<Listener> };

// A directory may have several viewers or several files open. Share only
// change hints. Never pass a name from the OS to the file reader.
const directories = new Map<string, Directory>();

async function observe(dir: string, notify: Listener) {
  const stat = await lstat(dir, { bigint: true });
  if (!stat.isDirectory() || await realpath(dir) !== dir) throw Error("Linked directory");
  // Replacing the directory itself must not rejoin the old inode's watch.
  const key = stat.dev + ":" + stat.ino;
  let entry = directories.get(key);
  if (!entry) {
    const listeners = new Set<Listener>();
    const handle = watch(dir, { persistent: false }, (_, name) => {
      for (const listener of listeners) listener(name, false);
    });
    const lost = () => {
      if (directories.get(key)?.handle !== handle) return;
      directories.delete(key);
      for (const listener of listeners) listener(null, true);
      handle.close();
    };
    handle.on("error", lost);
    handle.on("close", lost);
    entry = { handle, listeners };
    directories.set(key, entry);
  }
  const { handle, listeners } = entry;
  listeners.add(notify);
  return () => {
    if (listeners.delete(notify) && !listeners.size && directories.get(key)?.handle === handle) {
      directories.delete(key);
      handle.close();
    }
  };
}

/** Subscribe before the first read. Remember a change even while the
 * consumer is reading a file, resolving its Git base or sending a frame. */
export async function* savedFileChanges(root: string, path: string, signal: AbortSignal) {
  const parts = path.split("/");
  const stops: (() => void)[] = [];
  let dirty = true;
  let rebind = true;
  let lost = false;
  let wake: (() => void) | undefined;
  const detach = () => {
    for (const stop of stops.splice(0)) stop();
    wake?.();
  };
  signal.addEventListener("abort", detach, { once: true });
  try {
    while (!signal.aborted) {
      if (lost) throw Error("File watch unavailable");
      if (rebind) {
        // Watch each existing parent before descending. A new subdirectory,
        // an editor's atomic rename and a replaced source tree all wake us.
        detach();
        rebind = false;
        let dir = root;
        for (const [index, part] of parts.entries()) {
          try {
            const stop = await observe(dir, (name, failed) => {
              if (name && name.normalize().toLowerCase() !== part.normalize().toLowerCase()) return;
              lost ||= failed;
              // A change of inode needs a fresh direct observer on Darwin.
              rebind ||= index + 1 < parts.length || process.platform === "darwin";
              dirty = true;
              wake?.();
            });
            stops.push(stop);
            if (signal.aborted) return;
          } catch (error) {
            if (index && (error as NodeJS.ErrnoException).code === "ENOENT") break;
            throw error;
          }
          dir = join(dir, part);
        }
        if (!rebind && !lost && dir === join(root, path)) {
          try {
            stops.push(await observeOpenWrites(dir, () => { dirty = true; wake?.(); }));
            if (signal.aborted) return;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            // The parent remains observed until the file is created.
          }
        }
      }
      if (lost || rebind) continue;
      if (dirty) {
        dirty = false;
        yield;
      } else {
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
      }
    }
  } finally {
    signal.removeEventListener("abort", detach);
    detach();
  }
}
