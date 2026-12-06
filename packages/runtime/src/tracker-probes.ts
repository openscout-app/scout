import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { ScoutTrackerProbe, ScoutTrackerProbeResult } from "@openscout/protocol";

const execFileAsync = promisify(nodeExecFile);
const PROBE_TIMEOUT_MS = 10_000;
const MAX_HTTP_BODY_BYTES = 16_384;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NPM_PKG_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;

export type TrackerExecFile = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export type TrackerFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface TrackerProbeDeps {
  execFile?: TrackerExecFile;
  fetch?: TrackerFetch;
}

const defaultExecFile: TrackerExecFile = async (file, args, options) => {
  const result = await execFileAsync(file, args, {
    encoding: "utf8",
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

function digestOf(...parts: Array<string | undefined>): string {
  return createHash("sha256").update(parts.filter(Boolean).join("\n")).digest("hex").slice(0, 16);
}

export function validateTrackerProbe(probe: ScoutTrackerProbe): string | null {
  switch (probe.kind) {
    case "gh-run":
      if (!REPO_PATTERN.test(probe.repo)) return "tracker_invalid_repo";
      if (probe.runId === undefined && !probe.workflow?.trim()) return "tracker_run_or_workflow_required";
      if (probe.runId !== undefined && (!Number.isSafeInteger(probe.runId) || probe.runId <= 0)) return "tracker_invalid_run_id";
      return null;
    case "gh-pr":
      if (!REPO_PATTERN.test(probe.repo)) return "tracker_invalid_repo";
      if (!Number.isSafeInteger(probe.pr) || probe.pr <= 0) return "tracker_invalid_pr";
      return null;
    case "npm":
      if (!NPM_PKG_PATTERN.test(probe.package)) return "tracker_invalid_package";
      if (!probe.version?.trim() || probe.version.length > 64) return "tracker_invalid_version";
      return null;
    case "http":
      try {
        const parsed = new URL(probe.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "tracker_invalid_url";
      } catch {
        return "tracker_invalid_url";
      }
      return null;
  }
}

export function defaultTrackerTitle(probe: ScoutTrackerProbe): string {
  switch (probe.kind) {
    case "gh-run":
      return probe.runId
        ? `GitHub run ${probe.repo}#${probe.runId}`
        : `GitHub workflow ${probe.repo} (${probe.workflow})`;
    case "gh-pr":
      return `PR checks ${probe.repo}#${probe.pr}`;
    case "npm":
      return `npm ${probe.package}@${probe.version}`;
    case "http": {
      try {
        const u = new URL(probe.url);
        return `HTTP ${u.host}${u.pathname}`.slice(0, 120);
      } catch {
        return `HTTP check`;
      }
    }
  }
}

async function probeGhRun(
  probe: Extract<ScoutTrackerProbe, { kind: "gh-run" }>,
  exec: TrackerExecFile,
): Promise<ScoutTrackerProbeResult> {
  if (probe.runId !== undefined) {
    let stdout: string;
    try {
      ({ stdout } = await exec(
        "gh",
        ["run", "view", String(probe.runId), "--repo", probe.repo, "--json", "status,conclusion,url,name,displayTitle,jobs"],
        { timeout: PROBE_TIMEOUT_MS, maxBuffer: 512 * 1024 },
      ));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/not found|404|could not find/i.test(msg)) {
        return { state: "pending", summary: `Waiting for run #${probe.runId} to appear`, notFound: true };
      }
      throw error;
    }
    const data = JSON.parse(stdout) as {
      status?: string;
      conclusion?: string | null;
      url?: string;
      name?: string;
      displayTitle?: string;
      jobs?: Array<{ name?: string; conclusion?: string | null; steps?: Array<{ name?: string; conclusion?: string | null }> }>;
    };
    const label = data.displayTitle || data.name || `run #${probe.runId}`;
    const status = (data.status ?? "unknown").toLowerCase();
    const conclusion = (data.conclusion ?? "").toLowerCase();
    if (status !== "completed") {
      return {
        state: "pending",
        summary: `${label}: ${status}`,
        url: data.url,
        digest: digestOf("gh-run", String(probe.runId), status),
      };
    }
    if (conclusion === "success") {
      return {
        state: "succeeded",
        summary: `${label} succeeded`,
        url: data.url,
        digest: digestOf("gh-run", String(probe.runId), "success"),
      };
    }
    if (conclusion === "cancelled") {
      return {
        state: "cancelled",
        summary: `${label} was cancelled`,
        url: data.url,
        digest: digestOf("gh-run", String(probe.runId), "cancelled"),
      };
    }
    const failedSteps = (data.jobs ?? [])
      .filter((job) => job.conclusion && job.conclusion !== "success" && job.conclusion !== "skipped")
      .flatMap((job) => {
        const bad = (job.steps ?? []).filter((s) => s.conclusion && s.conclusion !== "success" && s.conclusion !== "skipped");
        return bad.length ? bad.map((s) => `${job.name ?? "job"} › ${s.name ?? "step"}`) : [job.name ?? "job"];
      })
      .slice(0, 5);
    const detail = failedSteps.length ? `Failed: ${failedSteps.join("; ")}` : `Conclusion: ${conclusion || "failure"}`;
    return {
      state: "failed",
      summary: `${label} failed (${conclusion || "failure"})`,
      url: data.url,
      detail,
      digest: digestOf("gh-run", String(probe.runId), conclusion || "failure", detail),
    };
  }

  // Workflow lookup when runId was not provided at registration time.
  const args = [
    "run", "list",
    "--repo", probe.repo,
    "--workflow", probe.workflow!,
    "--limit", "10",
    "--json", "databaseId,status,conclusion,url,displayTitle,headBranch",
  ];
  if (probe.branch) args.push("--branch", probe.branch);
  const { stdout } = await exec("gh", args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 512 * 1024 });
  const runs = JSON.parse(stdout) as Array<{
    databaseId: number;
    status?: string;
    conclusion?: string | null;
    url?: string;
    displayTitle?: string;
    headBranch?: string;
  }>;
  const match = probe.tag
    ? runs.find((r) => r.headBranch === probe.tag || r.displayTitle?.includes(probe.tag!))
    : runs[0];
  if (!match) {
    return {
      state: "pending",
      summary: `Waiting for ${probe.workflow} run on ${probe.repo}`,
      notFound: true,
    };
  }
  return probeGhRun({ ...probe, runId: match.databaseId }, exec);
}

async function probeGhPr(
  probe: Extract<ScoutTrackerProbe, { kind: "gh-pr" }>,
  exec: TrackerExecFile,
): Promise<ScoutTrackerProbeResult> {
  let stdout: string;
  try {
    ({ stdout } = await exec(
      "gh",
      ["pr", "checks", String(probe.pr), "--repo", probe.repo, "--json", "name,state,bucket,link"],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 512 * 1024 },
    ));
  } catch (error) {
    // `gh pr checks` exits 8 when checks are pending or 1 when checks fail, even with `--json`,
    // while still writing valid JSON to stdout.
    const withOut = error as { stdout?: string; message?: string };
    if (withOut.stdout && withOut.stdout.trim().startsWith("[")) {
      stdout = withOut.stdout;
    } else if (/no checks reported|not found|404/i.test(withOut.message ?? "")) {
      return { state: "pending", summary: `Waiting for PR #${probe.pr} checks`, notFound: true };
    } else {
      throw error;
    }
  }
  const checks = JSON.parse(stdout) as Array<{ name?: string; state?: string; bucket?: string; link?: string }>;
  const prUrl = `https://github.com/${probe.repo}/pull/${probe.pr}`;
  if (checks.length === 0) {
    return { state: "pending", summary: `No checks reported yet on ${probe.repo}#${probe.pr}`, url: prUrl, notFound: true };
  }
  const failing = checks.filter((c) => {
    const b = (c.bucket ?? "").toLowerCase();
    return b === "fail" || b === "cancel";
  });
  const pending = checks.filter((c) => {
    const b = (c.bucket ?? "").toLowerCase();
    const s = (c.state ?? "").toLowerCase();
    return b === "pending" || s === "queued" || s === "in_progress" || s === "pending";
  });
  if (pending.length > 0) {
    return {
      state: "pending",
      summary: `${probe.repo}#${probe.pr}: ${checks.length - pending.length}/${checks.length} checks finished${failing.length ? ` (${failing.length} failing)` : ""}`,
      url: prUrl,
      digest: digestOf("gh-pr", String(probe.pr), "pending", String(pending.length), String(failing.length)),
    };
  }
  if (failing.length > 0) {
    const names = failing.map((c) => c.name ?? "check").slice(0, 6);
    const detail = `Failing checks: ${names.join(", ")}`;
    return {
      state: "failed",
      summary: `${probe.repo}#${probe.pr}: ${failing.length} check${failing.length === 1 ? "" : "s"} failed`,
      url: failing[0]?.link || prUrl,
      detail,
      digest: digestOf("gh-pr", String(probe.pr), "failed", names.join(",")),
    };
  }
  return {
    state: "succeeded",
    summary: `${probe.repo}#${probe.pr}: all ${checks.length} checks passed`,
    url: prUrl,
    digest: digestOf("gh-pr", String(probe.pr), "succeeded", String(checks.length)),
  };
}

async function probeNpm(
  probe: Extract<ScoutTrackerProbe, { kind: "npm" }>,
  fetchFn: TrackerFetch,
): Promise<ScoutTrackerProbeResult> {
  const pkg = probe.package.startsWith("@")
    ? `@${encodeURIComponent(probe.package.slice(1)).replace("%2F", "/")}`
    : encodeURIComponent(probe.package);
  const url = `https://registry.npmjs.org/${pkg}/${encodeURIComponent(probe.version)}`;
  const res = await fetchFn(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const pkgUrl = `https://www.npmjs.com/package/${probe.package}/v/${probe.version}`;
  if (res.status === 404) {
    return { state: "pending", summary: `Waiting for ${probe.package}@${probe.version} on npm`, url: pkgUrl, notFound: true };
  }
  if (!res.ok) {
    return { state: "pending", summary: `npm registry returned HTTP ${res.status}`, url: pkgUrl };
  }
  const body = (await res.json()) as { version?: string };
  if (body.version === probe.version) {
    return {
      state: "succeeded",
      summary: `${probe.package}@${probe.version} is live on npm`,
      url: pkgUrl,
      digest: digestOf("npm", probe.package, probe.version),
    };
  }
  return { state: "pending", summary: `Waiting for ${probe.package}@${probe.version} on npm`, url: pkgUrl };
}

async function probeHttp(
  probe: Extract<ScoutTrackerProbe, { kind: "http" }>,
  fetchFn: TrackerFetch,
): Promise<ScoutTrackerProbeResult> {
  const expectStatus = probe.expectStatus ?? 200;
  const res = await fetchFn(probe.url, {
    method: "GET",
    redirect: "follow",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  let body = "";
  if (probe.expectBodyContains && res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < MAX_HTTP_BODY_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const take = value.subarray(0, MAX_HTTP_BODY_BYTES - total);
          chunks.push(take);
          total += take.byteLength;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    body = Buffer.concat(chunks).toString("utf8");
  }
  if (probe.failStatus !== undefined && res.status === probe.failStatus) {
    return {
      state: "failed",
      summary: `${probe.url} returned failure status ${res.status}`,
      url: probe.url,
      digest: digestOf("http", probe.url, "failed", String(res.status)),
    };
  }
  const statusOk = res.status === expectStatus;
  const bodyOk = !probe.expectBodyContains || body.includes(probe.expectBodyContains);
  if (statusOk && bodyOk) {
    return {
      state: "succeeded",
      summary: `${probe.url} returned HTTP ${res.status}`,
      url: probe.url,
      digest: digestOf("http", probe.url, "succeeded", String(res.status), probe.expectBodyContains),
    };
  }
  return {
    state: "pending",
    summary: `${probe.url} returned HTTP ${res.status}${statusOk ? " (waiting for expected body)" : ` (waiting for ${expectStatus})`}`,
    url: probe.url,
    digest: digestOf("http", probe.url, "pending", String(res.status)),
  };
}

export async function runTrackerProbe(
  probe: ScoutTrackerProbe,
  deps: TrackerProbeDeps = {},
): Promise<ScoutTrackerProbeResult> {
  const exec = deps.execFile ?? defaultExecFile;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  switch (probe.kind) {
    case "gh-run":
      return probeGhRun(probe, exec);
    case "gh-pr":
      return probeGhPr(probe, exec);
    case "npm":
      return probeNpm(probe, fetchFn);
    case "http":
      return probeHttp(probe, fetchFn);
  }
}
