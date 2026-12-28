/** Comparing the checkouts, cards and sessions a watcher covers by their real paths. */

import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
