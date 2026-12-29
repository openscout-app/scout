import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isWatchRemoteRef, type WatchAttachment, type WatchBinding } from "@openscout/protocol";

function canonicalizePath(inputPath: string): string {
  let current = resolve(inputPath);
  const tail: string[] = [];
  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(inputPath);
      tail.push(basename(current));
      current = parent;
    }
  }
}

/** Watcher settings given as flags. Each one replaces the same setting of the named setup. */
export interface WatchFlags {
  setup?: string;
  every?: string;
  session?: string;
  executionMode?: string;
  anchors: string[];
  paths: string[];
}

/** The runtime checks the values, so every client gets the same answer. */
export function watchRequestFromFlags(flags: WatchFlags, projectRoot: string | undefined): WatchAttachment {
  // A setup names files relative to the project. An absolute path is what a shell completes to.
  const canonicalRoot = projectRoot ? canonicalizePath(projectRoot) : undefined;
  const inProject = (value: string) => canonicalRoot && isAbsolute(value) ? relative(canonicalRoot, canonicalizePath(value)) || "." : value;
  return {
    ...(flags.setup ? { setup: flags.setup } : {}),
    ...(flags.every ? { every: flags.every } : {}),
    ...(flags.session ? { session: flags.session } : {}),
    ...(flags.executionMode ? { executionMode: flags.executionMode } : {}),
    ...(flags.anchors.length ? { anchors: flags.anchors.map((ref) => isWatchRemoteRef(ref) ? ref : inProject(ref)) } : {}),
    ...(flags.paths.length ? { paths: flags.paths.map(inProject) } : {}),
  } as WatchAttachment;
}

/** One line on what a watcher reads and when. */
export function formatWatch(watch: WatchBinding & { assignmentId?: string | null }): string {
  return [
    `watcher   ${watch.setup} · every ${watch.every} · ${watch.runtime} · ${watch.session} session · ${watch.executionMode}`,
    ...(watch.paths.length ? [`paths ${watch.paths.join(", ")}`] : []),
    ...(watch.anchors.length ? [`anchors ${watch.anchors.join(", ")}`] : []),
    ...(watch.assignmentId ? [watch.assignmentId] : []),
  ].join(" · ");
}
