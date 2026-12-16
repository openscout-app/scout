// The Scout runtime's worktree retirement API and the live sessions that
// protect a worktree. Scout passes OPENSCOUT_BROKER_URL to extensions.
import { homedir } from "node:os";

export const DEFAULT_BROKER_URL = "http://127.0.0.1:43110";

export function brokerUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.OPENSCOUT_BROKER_URL?.trim() || DEFAULT_BROKER_URL).replace(/\/+$/, "");
}

export class BrokerHttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function brokerJson<T>(path: string, init: { method?: string; body?: unknown; timeoutMs: number }): Promise<T> {
  const response = await fetch(`${brokerUrl()}${path}`, {
    method: init.method ?? "GET",
    headers: init.body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    let detail = text.trim();
    try {
      const parsed = JSON.parse(text) as { error?: string | { message?: string }; message?: string };
      detail = (typeof parsed.error === "string" ? parsed.error : parsed.error?.message) ?? parsed.message ?? detail;
    } catch {}
    throw new BrokerHttpError(`Scout runtime answered HTTP ${response.status}${detail ? `: ${detail}` : ""}`, response.status);
  }
  return JSON.parse(text) as T;
}

export type WorktreeVerdict = {
  path: string;
  action: "retired" | "would_retire" | "kept" | "skipped";
  reasons: string[];
  approxBytes?: number;
};
export type WorktreeRetirementReport = {
  trigger?: string;
  dryRun: boolean;
  startedAt: number;
  finishedAt: number;
  projectRoots: string[];
  retired: number;
  kept: number;
  approxBytesReclaimed: number;
  worktrees: WorktreeVerdict[];
  errors: string[];
};
export type WorktreeRetirementStatus = {
  settings: { enabled: boolean; idleHours: number };
  intervalMs: number;
  running: boolean;
  lastSweep: WorktreeRetirementReport | null;
};

function notSupported(error: unknown): never {
  if (error instanceof BrokerHttpError && error.status === 404) {
    throw new Error("This runtime does not retire worktrees yet. Update Scout and restart the runtime (HTTP 404).");
  }
  throw error;
}

export function retirementStatus(): Promise<WorktreeRetirementStatus> {
  return brokerJson<WorktreeRetirementStatus>("/v1/worktrees/retirement", { timeoutMs: 15_000 }).catch(notSupported);
}

export function retirementSweep(dryRun: boolean, projectRoots: string[]): Promise<WorktreeRetirementReport> {
  return brokerJson<WorktreeRetirementReport>("/v1/worktrees/retirement/sweep", {
    method: "POST",
    body: { dryRun, ...(projectRoots.length ? { projectRoots } : {}) },
    timeoutMs: 15 * 60_000,
  }).catch(notSupported);
}

const INACTIVE_STATES = new Set(["offline", "stopped", "failed", "superseded"]);

type EndpointPage = { items?: Array<Record<string, unknown>>; nextCursor?: string | null; hasMore?: boolean };

/** Folders where a live session on this node works. Throws when the runtime cannot be read. */
export async function liveSessionPaths(timeoutMs = 2_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  const head = await brokerJson<{ nodeId?: string }>("/v1/head", { timeoutMs: left() });
  const nodeId = head.nodeId?.trim();
  if (!nodeId) throw new Error("Scout runtime /v1/head returned no nodeId");
  const paths: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ limit: "500", ...(cursor ? { before: cursor } : {}) });
    const result = await brokerJson<EndpointPage>(`/v1/endpoint?${query}`, { timeoutMs: left() });
    for (const endpoint of result.items ?? []) {
      if (endpoint.nodeId !== nodeId) continue;
      if (INACTIVE_STATES.has(String(endpoint.state))) continue;
      const metadata = endpoint.metadata as Record<string, unknown> | undefined;
      const cwd = endpoint.cwd || metadata?.cwd;
      if (typeof cwd === "string" && cwd) paths.push(cwd);
    }
    if (!result.hasMore || !result.nextCursor || result.nextCursor === cursor) break;
    cursor = result.nextCursor;
  }
  return paths;
}

export function formatApproxBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `~${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `~${Math.round(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `~${Math.round(bytes / 1024)} KB`;
  return `~${bytes} B`;
}

function tildePath(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

const ACTION_LABEL: Record<WorktreeVerdict["action"], string> = {
  retired: "retired",
  would_retire: "would retire",
  kept: "kept",
  skipped: "not Scout's",
};

function renderVerdict(verdict: WorktreeVerdict): string {
  const size = verdict.approxBytes !== undefined ? `  ${formatApproxBytes(verdict.approxBytes)}` : "";
  const head = `  ${ACTION_LABEL[verdict.action].padEnd(12)}  ${tildePath(verdict.path)}${size}`;
  return verdict.reasons.length ? `${head}\n${verdict.reasons.map(reason => `                ${reason}`).join("\n")}` : head;
}

export function renderRetirementReport(report: WorktreeRetirementReport): string {
  const scout = report.worktrees.filter(verdict => verdict.action !== "skipped").length;
  const approxNote = process.platform === "darwin"
    ? "by du, approximate (APFS clones share blocks, so du reads high)"
    : "by du, approximate";
  const size = `${formatApproxBytes(report.approxBytesReclaimed)} ${approxNote}`;
  const head = report.dryRun
    ? `Dry run: would retire ${report.retired} of ${scout} agent worktree${scout === 1 ? "" : "s"}, ${size}. Nothing was changed.`
    : `Retired ${report.retired} of ${scout} agent worktree${scout === 1 ? "" : "s"}, ${size}.`;
  const lines = [head];
  if (report.projectRoots.length === 0) lines.push("No project with a .scout-worktrees folder is known to the runtime. Name one with --project.");
  lines.push(...report.worktrees.map(renderVerdict));
  lines.push(...report.errors.map(error => `  note: ${error}`));
  return lines.join("\n");
}

export function renderRetirementStatus(status: WorktreeRetirementStatus): string {
  const { settings, lastSweep } = status;
  const lines = [
    `Worktree retirement: ${settings.enabled ? "on" : "off"}, after ${settings.idleHours}h idle (the runtime sweeps every ${Math.round(status.intervalMs / 60_000)} min${settings.enabled ? "" : " when on"}).`,
  ];
  if (status.running) lines.push("A sweep is running now.");
  if (!lastSweep) {
    lines.push("No sweep has retired anything since the runtime started. Preview one: scout worktree retire --dry-run");
  } else {
    lines.push(
      `Last sweep ${new Date(lastSweep.finishedAt).toLocaleString()} (${lastSweep.trigger}): retired ${lastSweep.retired}, kept ${lastSweep.kept}, ${formatApproxBytes(lastSweep.approxBytesReclaimed)} by du, approximate.`,
      ...lastSweep.worktrees.filter(verdict => verdict.action === "retired").map(renderVerdict),
    );
  }
  return lines.join("\n");
}
