import { readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { homedir } from "node:os";
import { readSessionFileScan } from "@openscout/runtime/setup";
import { resolveConfig } from "./config.ts";

export function resolveMobileCurrentDirectory(): string {
  try {
    const root = resolveConfig().workspace?.root;
    return root ? resolveWorkspaceRoot(root) : process.cwd();
  } catch {
    return process.cwd();
  }
}

export function resolveWorkspaceRoot(root: string): string {
  const expandedRoot = root.replace(/^~/, homedir());
  return realpathSync(expandedRoot);
}

export function resolveWorkspacePath(root: string, requestedPath?: string): string {
  const normalizedRoot = resolveWorkspaceRoot(root);
  const expandedPath = requestedPath?.replace(/^~/, homedir());
  const candidate = expandedPath
    ? isAbsolute(expandedPath)
      ? expandedPath
      : join(normalizedRoot, expandedPath)
    : normalizedRoot;
  const resolvedCandidate = realpathSync(candidate);
  const rel = relative(normalizedRoot, resolvedCandidate);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return resolvedCandidate;
  }
  throw new Error("Path escapes workspace root");
}

export interface DirectoryEntry {
  name: string;
  path: string;
  markers: string[];
}

const MARKER_FILES: [string, string][] = [
  [".git", "git"],
  ["package.json", "node"],
  ["Package.swift", "swift"],
  ["Cargo.toml", "rust"],
  ["go.mod", "go"],
  ["pyproject.toml", "python"],
  ["setup.py", "python"],
  ["Gemfile", "ruby"],
  ["build.gradle", "java"],
  ["pom.xml", "java"],
  ["CMakeLists.txt", "cpp"],
  ["Makefile", "make"],
  [".xcodeproj", "xcode"],
];

export function listDirectories(dirPath: string): DirectoryEntry[] {
  const entries: DirectoryEntry[] = [];
  for (const name of readdirSync(dirPath)) {
    if (name.startsWith(".")) continue;
    if (name === "node_modules" || name === ".build" || name === "target") continue;
    const fullPath = join(dirPath, name);
    try {
      const stat = statSync(fullPath);
      if (!stat.isDirectory()) continue;
      const children = new Set(readdirSync(fullPath));
      const markers: string[] = [];
      const seen = new Set<string>();
      for (const [file, marker] of MARKER_FILES) {
        const found = file.startsWith(".")
          ? [...children].some((c) => c.endsWith(file))
          : children.has(file);
        if (found && !seen.has(marker)) {
          markers.push(marker);
          seen.add(marker);
        }
      }
      entries.push({ name, path: fullPath, markers });
    } catch {
      continue;
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

export function extractProjectName(filePath: string): string {
  const claudeMatch = filePath.match(/\.claude\/projects\/[^/]*-dev-([^/]+)/);
  if (claudeMatch?.[1]) return claudeMatch[1];
  const parts = filePath.split("/");
  return parts[parts.length - 2] || "unknown";
}

export interface DiscoveredSession {
  path: string;
  project: string;
  agent: string;       // "claude-code" | "codex" | "aider" | "unknown"
  modifiedAt: number;  // epoch ms
  sizeBytes: number;
  lineCount: number;   // approximate, from wc -l
}

/**
 * Discover JSONL session files across known agent log locations.
 * Uses fast POSIX commands (find + stat) — no deep parsing.
 */
export async function discoverSessionFiles(maxAgeDays: number, limit: number): Promise<DiscoveredSession[]> {
  const config = resolveConfig();
  const workspaceRoot = config.workspace?.root
    ? resolveWorkspaceRoot(config.workspace.root)
    : null;
  const sessions = await readSessionFileScan({
    home: homedir(),
    workspaceRoot,
    maxAgeDays,
    limit,
  });
  return sessions.map((session) => ({
    ...session,
    lineCount: 0,
  }));
}
