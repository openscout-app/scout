import { watch, type FSWatcher } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ObservedHarnessTopology } from "@openscout/agent-sessions/protocol/primitives";
import { savedFileChanges } from "../tail/saved-file-changes.js";
import { onTranscriptChange } from "../tail/transcript-files.js";
import { observeOpenWrites } from "../tail/darwin-file-events.js";

/** Keep directory discovery separate from open log updates. On Darwin
 * a directory change for an appended file can wait until close. Watch
 * the inodes used by the current page, never every historical transcript.
 * No path from a filesystem event is ever passed to a reader. */
export function observeTopology(
  roots: readonly { base: string; path: string; teams?: boolean }[],
  changed: (kind?: "selected" | "teams") => void,
) {
  const directories = new Map<string, { recursive: boolean; children: Set<string>; teams?: boolean }>();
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
    if (root.teams) entry(dir).teams = true;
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
    for (const [dir, { recursive, children, teams }] of [...directories].sort(([a], [b]) => a.length - b.length)) {
      try {
        const handle = watch(dir, { persistent: false, recursive }, (event, name) => {
          if (!live) return;
          if (!name || children.has(name.normalize().toLowerCase())) lost();
          else if (recursive) {
            if (teams) changed("teams");
            else changed(event === "change" && selected.has(join(dir, name)) ? "selected" : undefined);
          }
        });
        observers.push(handle);
        handle.on("error", lost);
        handle.on("close", lost);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !directories.has(dirname(dir))) complete = false;
      }
    }
  }

  // A recursive directory stream on Darwin can miss a write made just
  // after startup. Close that gap for the current teams with the same
  // registration and inode notices used for an open saved file. Only
  // group configs are selected, never all the historical task files.
  const configs = new Map<string, AbortController>();
  async function followConfig(base: string, path: string, signal: AbortSignal) {
    try {
      const home = await realpath(base);
      if (signal.aborted) return;
      for await (const _ of savedFileChanges(home, relative(base, path), signal)) {
        if (!signal.aborted) changed("teams");
      }
    } catch {
      if (!signal.aborted) lost();
    }
  }

  start();
  const detach = onTranscriptChange(path => {
    if (!live || selected.has(path)) return;
    if (roots.some(root => path.startsWith(root.path + sep))) changed();
  });
  return {
    healthy: () => live && complete,
    watchTeams(team?: ObservedHarnessTopology) {
      if (!live || process.platform !== "darwin") return;
      const ids = new Set(team?.groups.map(group => group.sourceRef));
      const paths = new Set<string>();
      for (const ref of team?.sourceRefs ?? []) {
        if (ref.kind !== "file" || !ids.has(ref.id)) continue;
        const path = resolve(ref.ref);
        const root = roots.find(dir => dir.teams && path.startsWith(resolve(dir.path) + sep));
        if (!root) continue;
        paths.add(path);
        if (configs.has(path)) continue;
        const controller = new AbortController();
        configs.set(path, controller);
        void followConfig(root.base, path, controller.signal);
      }
      for (const [path, controller] of configs) {
        if (paths.has(path)) continue;
        configs.delete(path);
        controller.abort();
      }
    },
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
          const release = await observeOpenWrites(path, () => { if (live) changed("selected"); });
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
      for (const controller of configs.values()) controller.abort();
      configs.clear();
      for (const handle of observers.splice(0)) handle.close();
      for (const log of logs.values()) log.stop();
      logs.clear();
    },
  };
}
