/**
 * Secret-filtered, read-only file snapshot collector for Gear 2 (`just-bash`).
 *
 * Mounts ONLY explicitly globbed, non-secret text files from a configured lane's
 * projectRoot into an in-memory map. Never includes `.env*`, private keys,
 * credentials, symlinks escaping projectRoot, or oversized/binary files.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { WORKSPACE_SUGGESTION_LIMITS, type WorkspaceLane } from "@openscout/protocol";
import { secretTarget } from "../continuation/shell.js";

const ALWAYS_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".deriveddata",
  "target",
  "__pycache__",
  ".venv",
]);

function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  out += "$";
  return new RegExp(out);
}

function isWithinRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

export function collectSafeLaneFiles(lane: WorkspaceLane): Record<string, string> {
  const ctx = lane.justBashContext;
  if (!ctx || !existsSync(ctx.projectRoot)) return {};

  let realRoot: string;
  try {
    realRoot = realpathSync(ctx.projectRoot);
  } catch {
    return {};
  }

  const matchers = ctx.includeGlobs.map(globToRegExp);
  const maxTotal = Math.min(
    ctx.maxTotalBytes ?? WORKSPACE_SUGGESTION_LIMITS.maxLaneContextBytes,
    WORKSPACE_SUGGESTION_LIMITS.maxLaneContextBytes,
  );
  const files: Record<string, string> = {};
  let totalBytes = 0;

  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || totalBytes >= maxTotal) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (totalBytes >= maxTotal) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      const absPath = resolve(dir, entry.name);
      if (!isWithinRoot(absPath, realRoot)) continue;

      // Reject any recognized secret target (`.env`, private keys, credentials, auth files).
      if (secretTarget(absPath, realRoot)) continue;
      const lowerName = basename(absPath).toLowerCase();
      if (lowerName === ".env" || lowerName.startsWith(".env.") || /\.(?:pem|key|p12|pfx|keystore)$/.test(lowerName)) {
        continue;
      }

      const relPath = relative(realRoot, absPath).split(sep).join("/");
      if (!matchers.some((re) => re.test(relPath))) continue;

      try {
        const stat = lstatSync(absPath);
        if (!stat.isFile() || stat.size === 0 || stat.size > WORKSPACE_SUGGESTION_LIMITS.maxLaneFileBytes) continue;
        if (totalBytes + stat.size > maxTotal) continue;
        const buf = readFileSync(absPath);
        if (looksBinary(buf)) continue;
        files[relPath] = buf.toString("utf8");
        totalBytes += buf.byteLength;
      } catch {
        // Skip unreadable files quietly.
      }
    }
  };

  walk(realRoot, 0);
  return files;
}
