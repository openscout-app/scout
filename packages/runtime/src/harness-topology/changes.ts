import { watch, type FSWatcher } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { onTranscriptChange } from "../tail/transcript-changes.js";
import { observeOpenWrites } from "../tail/darwin-file-events.js";

/** Keep directory discovery separate from open log updates. On Darwin
 * a directory change for an appended file can wait until close. Watch
 * the inodes used by the current page, never every historical transcript.
 * No path from a filesystem event is ever passed to a reader. */
export function observeTopology(roots: readonly { base: string; path: string }[], changed: (selectedWrite?: boolean) => void) {
  const directories = new Map<string, { recursive: boolean; children: Set<string> }>();
  const observers: FSWatcher[] = [];
  const logs = new Map<string, { key: string; stop: () => void }>();
  let selected: ReadonlySet<string> = new Set();
  let live = true;
  let complete = true;

  // Include the first missing component. For example, a new Codex
  // installation must wake an observer that started before ~/.codex existed.
  function entry(dir: string) {
    let current = directories.get(dir);
    if (!current) directories.set(dir, current = { recursive: false, children: new Set<string>() });
    return current;
  }
  for (const root of roots) {
    let dir = resolve(root.path);
    const boundary = resolve(root.base);
    if (!dir.startsWith(boundary + sep)) { complete = false; continue; }
    entry(dir).recursive = true;
    while (dir !== boundary && dir !== dirname(dir)) {
      const parent = dirname(dir);
      entry(parent).children.add(dir.slice(parent.length + 1).normalize().toLowerCase());
      dir = parent;
    }
  }

  function lost() {
    if (!live || !complete) return;
    complete = false;
    changed();
  }

  function start() {
    // Install each parent before its children so no creation can be missed
    // between finding a missing directory and starting observation.
    for (const [dir, { recursive, children }] of [...directories].sort(([a], [b]) => a.length - b.length)) {
      try {
        const handle = watch(dir, { persistent: false, recursive }, (event, name) => {
          if (!live) return;
          if (!name || children.has(name.normalize().toLowerCase())) lost();
          else if (recursive) changed(event === "change" && selected.has(join(dir, name)));
        });
        observers.push(handle);
        handle.on("error", lost);
        handle.on("close", lost);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !directories.has(dirname(dir))) complete = false;
      }
    }
  }

  start();
  const detach = onTranscriptChange(path => {
    if (!live || selected.has(path)) return;
    if (roots.some(root => path.startsWith(root.path + sep))) changed();
  });
  return {
    healthy: () => live && complete,
    async select(paths: ReadonlySet<string>) {
      selected = paths;
      if (!live || !complete || process.platform !== "darwin") return;
      if (!process.versions.bun) { complete = false; return; }
      for (const [path, log] of logs) {
        if (paths.has(path)) continue;
        log.stop();
        logs.delete(path);
      }
      for (const path of paths) {
        if (!live || !complete) return;
        const previous = logs.get(path);
        try {
          const stat = await lstat(path, { bigint: true });
          if (!stat.isFile() || await realpath(path) !== path) { complete = false; return; }
          const key = stat.dev + ":" + stat.ino;
          if (previous?.key === key) continue;
          const release = await observeOpenWrites(path, () => { if (live) changed(true); });
          if (!live) { release(); return; }
          previous?.stop();
          logs.set(path, { key, stop: release });
        } catch (error) {
          previous?.stop();
          logs.delete(path);
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            complete = false;
            return;
          }
          // The parent is still watched for creation or replacement.
        }
      }
    },
    stop() {
      live = false;
      detach();
      for (const handle of observers.splice(0)) handle.close();
      for (const log of logs.values()) log.stop();
      logs.clear();
    },
  };
}
