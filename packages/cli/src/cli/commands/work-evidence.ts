import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ScoutCliError } from "../errors.ts";

const run = promisify(execFile);

/** Read local objects only. A deployment ref is supplied by the caller, never inferred from a merge. */
export async function workEvidence(cwd: string, workId: string, base: string, deployed?: string) {
  const git = async (...args: string[]) => (await run("git", ["--no-replace-objects", ...args], {
    cwd, timeout: 10_000, maxBuffer: 2_000_000, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  })).stdout.trim();
  const resolve = async (ref: string) => {
    if (!ref || ref.startsWith("-")) throw new ScoutCliError("Expected a local commit or ref.");
    return git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
  };
  const baseSha = await resolve(base);
  const deployedSha = deployed ? await resolve(deployed) : null;
  const shallow = await git("rev-parse", "--is-shallow-repository") === "true";
  const contains = async (sha: string, tip: string) => {
    try {
      await git("merge-base", "--is-ancestor", sha, tip);
      return true;
    } catch (error) {
      if ((error as { code?: number }).code !== 1) throw error;
      return shallow ? null : false;
    }
  };
  // Use Git's trailer parser. Bound the search and expose partial coverage.
  const raw = await git("log", "--topo-order", "--all", "HEAD", baseSha, ...(deployedSha ? [deployedSha] : []),
    "--max-count=201", "--fixed-strings", "--grep=" + workId, "--no-show-signature",
    "--format=%H%x00%(trailers:key=Scout-Work,valueonly)%x00", "--");
  const fields = raw.split("\0");
  const matches: string[] = [];
  for (let i = 0; i + 1 < fields.length && i < 400; i += 2) {
    if (fields[i + 1]!.split("\n").some(line => line.trim() === workId)) matches.push(fields[i]!.trim());
  }
  const commits = [];
  for (const sha of matches.slice(0, 20)) {
    commits.push({ sha, inBase: await contains(sha, baseSha), inDeployment: deployedSha ? await contains(sha, deployedSha) : null });
  }
  return { workId, baseSha, deployedSha, shallow, truncated: fields.length > 401 || matches.length > 20, commits };
}

export function formatWorkEvidence(e: Awaited<ReturnType<typeof workEvidence>>) {
  const label = (found: boolean | null) => found === null ? "unknown" : found ? "included" : "absent";
  return [
    `Git evidence · base ${e.baseSha} · deployment ${e.deployedSha ?? "unspecified"}`,
    ...e.commits.map(c => `  ${c.sha} · base ${label(c.inBase)} · deployment ${label(c.inDeployment)}`),
    ...(!e.commits.length ? [`No matching Scout-Work: ${e.workId} trailer found in searched history.`] : []),
    ...(e.shallow || e.truncated ? ["Partial results · shallow history or search limit reached."] : []),
  ].join("\n");
}
