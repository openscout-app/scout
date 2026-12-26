// @openscout/adapters — Harness #2 (Codex) provider.
// Respects CODEX_HOME, uses bounded 32KB head reads, and prevents cold thread/resume
// whenever an external unowned Codex process holds the thread.

import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HarnessIdentity, HarnessProvider, NormalizedDeliveryRequest, Session } from "@openscout/core";
import { isExecutableAvailable } from "../bridge/agent-session-transport.js";
import { readFirstJsonlCwdBounded } from "../claude/provider.js";

const execFileAsync = promisify(execFile);

export interface CodexProviderOptions {
  readonly codexHome?: string;
  readonly isOwnedPid?: (pid: number) => boolean;
  readonly findExternalPids?: (nativeId: string) => readonly number[] | Promise<readonly number[]>;
}

export class CodexProvider implements HarnessProvider {
  readonly harness = "codex";
  private readonly codexHome: string;
  private readonly isOwnedPid: (pid: number) => boolean;
  private readonly findExternalPids: (
    nativeId: string,
    context?: { readonly codexHome: string; readonly rolloutPath: string | null },
  ) => readonly number[] | Promise<readonly number[]>;

  constructor(options: CodexProviderOptions = {}) {
    this.codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
    this.isOwnedPid = options.isOwnedPid ?? (() => false);
    this.findExternalPids = options.findExternalPids ?? defaultFindCodexPids;
  }

  async isInstalled(): Promise<boolean> {
    return isExecutableAvailable({
      command: "codex",
      envOverrides: ["OPENSCOUT_CODEX_BIN", "SCOUT_CODEX_BIN", "CODEX_BIN"],
    });
  }

  async identify(session: Session, _req?: NormalizedDeliveryRequest): Promise<HarnessIdentity | null> {
    if (session.harness && session.harness !== "codex") return null;

    if (!session.nativeId && !session.id) {
      if (session.harness !== "codex") return null;
      return {
        harness: "codex",
        confidence: "explicit",
        nativeId: null,
        nativeHome: this.codexHome,
        resumable: false,
        livePids: [],
        externalLivePids: [],
      };
    }

    const lookupId = session.nativeId ?? session.id;
    const rollout = lookupId ? this.findRollout(lookupId) : null;
    if (!session.harness && !rollout) return null;

    let livePids: number[] = [];
    let probeError: string | null = null;
    if (lookupId) {
      try {
        livePids = [...(await this.findExternalPids(lookupId, { codexHome: this.codexHome, rolloutPath: rollout?.file ?? null }))];
      } catch (err) {
        probeError = err instanceof Error ? err.message : String(err);
      }
    }
    const externalLivePids = livePids.filter((pid) => !this.isOwnedPid(pid));

    return {
      harness: "codex",
      confidence: rollout ? "verified" : "explicit",
      nativeId: session.nativeId ?? (rollout ? lookupId : null),
      nativeHome: this.codexHome,
      // Writer lock (I9): refuse cold thread/resume when external live Codex PIDs exist OR ownership probe failed!
      resumable: !probeError && externalLivePids.length === 0 && Boolean(rollout || session.nativeId),
      livePids,
      externalLivePids,
      blockedReason: probeError
        ? {
            code: "surface_unavailable",
            message: `Could not verify Codex process ownership (${probeError}); failing closed.`,
          }
        : undefined,
      runtimeHints: {
        rolloutPath: rollout?.file ?? null,
        rolloutCwd: rollout?.cwd ?? null,
      },
    };
  }

  findRollout(nativeId: string): { readonly file: string; readonly cwd: string | null } | null {
    const sessionsDir = join(this.codexHome, "sessions");
    if (!existsSync(sessionsDir)) return null;
    return scanDirForRollout(sessionsDir, nativeId, 0);
  }
}

function scanDirForRollout(
  dir: string,
  nativeId: string,
  depth: number,
): { readonly file: string; readonly cwd: string | null } | null {
  if (depth > 4) return null;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = scanDirForRollout(full, nativeId, depth + 1);
      if (found) return found;
    } else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.includes(nativeId)) {
      return { file: full, cwd: readFirstJsonlCwdBounded(full) };
    }
  }
  return null;
}

const CODEX_CANDIDATE_PATTERN = /\bcodex\b|Codex\.app|ChatGPT\.app/iu;

async function defaultFindCodexPids(
  nativeId: string,
  context?: { readonly codexHome: string; readonly rolloutPath: string | null },
): Promise<readonly number[]> {
  const psBin = existsSync("/bin/ps") ? "/bin/ps" : "ps";
  const { stdout } = await execFileAsync(psBin, ["-Ao", "pid=,command="], {
    encoding: "utf8",
    timeout: 4_000,
    maxBuffer: 4 * 1024 * 1024,
  });

  const matched = new Set<number>();
  const candidatePids: number[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(.*)$/u.exec(trimmed);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    const command = match[2] ?? "";
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    if (CODEX_CANDIDATE_PATTERN.test(command)) {
      candidatePids.push(pid);
      if (command.includes(nativeId)) {
        matched.add(pid);
      }
    }
  }

  // Check per-thread writer lock AND open rollout JSONL via scoped lsof (catches Codex Desktop / ChatGPT.app).
  const lockFiles: string[] = [];
  if (context?.codexHome && /^[0-9a-f-]{16,}$/iu.test(nativeId)) {
    const lockPath = join(context.codexHome, "thread-writer-locks", `${nativeId}.lock`);
    if (existsSync(lockPath)) lockFiles.push(lockPath);
  }
  if (context?.rolloutPath && existsSync(context.rolloutPath)) {
    lockFiles.push(context.rolloutPath);
  }

  if (candidatePids.length > 0 && lockFiles.length > 0) {
    const lsofBin = existsSync("/usr/sbin/lsof")
      ? "/usr/sbin/lsof"
      : existsSync("/usr/bin/lsof")
        ? "/usr/bin/lsof"
        : "lsof";
    try {
      const { stdout: lsofOut } = await execFileAsync(
        lsofBin,
        ["-nP", "-a", "-p", candidatePids.join(","), "-t", ...lockFiles],
        { encoding: "utf8", timeout: 3_000, maxBuffer: 64 * 1024 },
      );
      for (const token of lsofOut.split(/\s+/u)) {
        if (!token) continue;
        const pid = Number.parseInt(token, 10);
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
          matched.add(pid);
        }
      }
    } catch (err) {
      const failure = err as { code?: number | string; stderr?: string };
      // lsof exits 1 with empty stderr when no matching process holds any of the files.
      if (failure.code === 1 && !String(failure.stderr ?? "").trim()) {
        // No holders.
      } else {
        throw err;
      }
    }
  }

  return [...matched];
}
