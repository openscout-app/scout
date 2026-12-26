// @openscout/adapters — Harness #1 (Claude Code) provider.
// Respects CLAUDE_CONFIG_DIR, uses bounded 32KB head reads (never loads 184MB JSONL files!),
// distinguishes Scout-owned PIDs from external interactive Claude TUIs, verifies PID reuse via procStart,
// and blocks cold `--resume` whenever an external live Claude process holds the session.

import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HarnessIdentity, HarnessProvider, NormalizedDeliveryRequest, Session } from "@openscout/core";
import { isExecutableAvailable } from "../bridge/agent-session-transport.js";

const execFileAsync = promisify(execFile);

const HEAD_READ_BYTES = 32 * 1024;

export interface ClaudeLiveRecord {
  readonly pid: number;
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly status: "idle" | "busy" | "waiting" | "shell" | "unknown";
  readonly procStart?: string | null;
}

export interface ClaudeProviderOptions {
  readonly claudeDir?: string;
  readonly isPidAlive?: (pid: number, procStart?: string | null) => boolean | Promise<boolean>;
  readonly isOwnedPid?: (pid: number) => boolean;
}

export class ClaudeProvider implements HarnessProvider {
  readonly harness = "claude";
  private readonly claudeDir: string;
  private readonly isPidAlive: (pid: number, procStart?: string | null) => boolean | Promise<boolean>;
  private readonly isOwnedPid: (pid: number) => boolean;

  constructor(options: ClaudeProviderOptions = {}) {
    this.claudeDir = options.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    this.isPidAlive = options.isPidAlive ?? defaultVerifyPid;
    this.isOwnedPid = options.isOwnedPid ?? (() => false);
  }

  async isInstalled(): Promise<boolean> {
    return isExecutableAvailable({
      command: "claude",
      envOverrides: ["OPENSCOUT_CLAUDE_BIN", "SCOUT_CLAUDE_BIN", "CLAUDE_BIN"],
    });
  }

  async identify(session: Session, _req?: NormalizedDeliveryRequest): Promise<HarnessIdentity | null> {
    if (session.harness && session.harness !== "claude") return null;

    // Brand-new session (no nativeId yet).
    if (!session.nativeId && !session.id) {
      if (session.harness !== "claude") return null;
      return {
        harness: "claude",
        confidence: "explicit",
        nativeId: null,
        nativeHome: this.claudeDir,
        resumable: false,
        livePids: [],
        externalLivePids: [],
        runtimeHints: { liveRecords: [] },
      };
    }

    const lookupId = session.nativeId ?? session.id;
    const scan = lookupId ? await this.scanLiveRecords(lookupId) : { records: [], unreadableError: null };
    const liveRecords = scan.records;
    const transcript = lookupId ? this.findTranscript(lookupId) : null;

    // If harness was unspecified, require concrete Claude evidence on disk or in live records.
    if (!session.harness && liveRecords.length === 0 && !transcript) {
      return null;
    }

    const livePids = liveRecords.map((r) => r.pid);
    const externalLivePids = livePids.filter((pid) => !this.isOwnedPid(pid));
    const waiting = liveRecords.find((r) => r.status === "waiting");

    // Fail closed (I9): if Claude's sessions directory had an unreadable/half-written record
    // while checking an existing session, refuse cold resume rather than assuming no live owner!
    const blockedReason = waiting
      ? {
          code: "session_waiting" as const,
          message: `Claude session is waiting on a permission or question prompt (pid ${waiting.pid}).`,
          location: `Claude Code (pid ${waiting.pid})`,
        }
      : scan.unreadableError && (transcript || session.nativeId)
        ? {
            code: "surface_unavailable" as const,
            message: `Could not verify live Claude session ownership (${scan.unreadableError}); failing closed.`,
          }
        : undefined;

    return {
      harness: "claude",
      confidence: liveRecords.length > 0 || transcript ? "verified" : "explicit",
      nativeId: session.nativeId ?? (liveRecords.length > 0 || transcript ? lookupId : null),
      nativeHome: this.claudeDir,
      // CRITICAL: NEVER allow cold `--resume` when an external interactive Claude PID holds the session
      // or when ownership could not be verified!
      resumable: !scan.unreadableError && externalLivePids.length === 0 && Boolean(transcript || session.nativeId),
      livePids,
      externalLivePids,
      blockedReason,
      runtimeHints: {
        liveRecords,
        transcriptPath: transcript?.file ?? null,
        transcriptCwd: transcript?.cwd ?? null,
      },
    };
  }

  async findLiveRecords(nativeId: string): Promise<ClaudeLiveRecord[]> {
    return (await this.scanLiveRecords(nativeId)).records;
  }

  private async scanLiveRecords(nativeId: string): Promise<{ readonly records: ClaudeLiveRecord[]; readonly unreadableError: string | null }> {
    const dir = join(this.claudeDir, "sessions");
    if (!existsSync(dir)) return { records: [], unreadableError: null };
    const matches: ClaudeLiveRecord[] = [];
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch (err) {
      return { records: [], unreadableError: err instanceof Error ? err.message : String(err) };
    }

    let unreadableError: string | null = null;
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;
        const pid = Number(parsed.pid ?? file.replace(/\.json$/u, ""));
        const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId.trim() : "";
        if (!Number.isInteger(pid) || pid <= 1 || sessionId !== nativeId) continue;
        // Skip Scout's own flat-* tmux shadow copies — they are never the operator's live surface.
        const tmuxObj = parsed.tmux as { session?: unknown } | undefined;
        if (typeof tmuxObj?.session === "string" && tmuxObj.session.startsWith("flat-")) continue;
        const procStart = typeof parsed.procStart === "string" ? parsed.procStart.trim() : null;
        if (!(await this.isPidAlive(pid, procStart))) continue;

        const rawStatus = typeof parsed.status === "string" ? parsed.status : "unknown";
        const status: ClaudeLiveRecord["status"] =
          rawStatus === "idle" || rawStatus === "busy" || rawStatus === "waiting" || rawStatus === "shell"
            ? rawStatus
            : "unknown";
        matches.push({
          pid,
          sessionId,
          cwd: typeof parsed.cwd === "string" ? parsed.cwd : null,
          status,
          procStart,
        });
      } catch (err) {
        // Record unreadable/half-written session file so caller fails closed instead of assuming no live owner.
        unreadableError = `unreadable session record ${file}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return { records: matches, unreadableError };
  }

  findTranscript(nativeId: string): { readonly file: string; readonly cwd: string | null } | null {
    const projectsDir = join(this.claudeDir, "projects");
    if (!existsSync(projectsDir)) return null;
    try {
      for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = join(projectsDir, entry.name, `${nativeId}.jsonl`);
        if (!existsSync(candidate)) continue;
        return { file: candidate, cwd: readFirstJsonlCwdBounded(candidate) };
      }
    } catch {
      return null;
    }
    return null;
  }
}

/**
 * Bounded 32KB head read using openSync + readSync — never loads a 184MB transcript into RAM.
 */
export function readFirstJsonlCwdBounded(filePath: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(HEAD_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, HEAD_READ_BYTES, 0);
    if (bytesRead <= 0) return null;
    const head = buf.subarray(0, bytesRead).toString("utf8");
    for (const line of head.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as { cwd?: unknown };
        if (typeof obj.cwd === "string" && obj.cwd.trim()) return obj.cwd.trim();
      } catch {
        // Keep scanning lines.
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
  return null;
}

async function defaultVerifyPid(pid: number, expectedProcStart?: string | null): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (!expectedProcStart) return true;
  // Guard against PID reuse asynchronously (never blocks the event loop).
  // Claude records `procStart` in UTC with POSIX C formatting; force TZ=UTC LC_ALL=C so local
  // timezones (e.g. America/New_York) never misclassify live Claude sessions as dead!
  try {
    const psBin = existsSync("/bin/ps") ? "/bin/ps" : "ps";
    const { stdout } = await execFileAsync(psBin, ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      timeout: 1_000,
      env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    });
    const actual = stdout.trim();
    if (!actual) return false;
    return actual === expectedProcStart;
  } catch {
    return true;
  }
}
