// Every linked worktree of every repository Scout knows, whoever made it.
//
// Listing is quick: it finds repositories from paths in the runtime's records
// and asks Git once for each. What is slow (Git status, merge checks, disk
// scans) runs in the background, and a list shows what is known so far.
//
// `retire` removes only the exact folders it is given. It trusts nothing from
// the list: it reads Git state and live use again right before each removal.
// The hourly sweep is separate (agent-workspace-retirement.ts) and never
// touches a worktree that Scout did not make.

import type {
  AgentEndpoint,
  WorktreeActiveSession,
  WorktreeInventory,
  WorktreeInventoryEntry,
  WorktreeReclaim,
  WorktreeRetireReport,
  WorktreeRetireRequest,
  WorktreeRetireResult,
} from "@openscout/protocol";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

import {
  agentWorkspaceClaimedAt,
  agentWorkspaceDispatchCount,
  SCOUT_WORKSPACES_DIRNAME,
  withAgentWorkspaceRetirement,
} from "./agent-workspace.js";
import {
  endpointPaths,
  SCOUT_WORKTREE_BRANCH_PREFIX,
  scoutWorktreeUsage,
  type ScoutWorktreeCandidate,
} from "./agent-workspace-retirement.js";
import { isStaleLocalEndpoint } from "./broker-endpoint-selection.js";
import type { RuntimeRegistrySnapshot } from "./registry.js";
import { mapBounded, resolveRoot } from "./repo-watch/progressive.js";
import {
  isSecretPath,
  readWorktreeBases,
  readWorktreeFacts,
  type WorktreeBase,
  type WorktreeFacts,
  type WorktreeMergeCache,
  type WorktreeRepository,
} from "./worktree-facts.js";
import { registeredWorktrees, worktreeGit, worktreeGitError, type RegisteredWorktree } from "./worktree-git.js";
import { readFolderProcesses, type FolderProcess } from "./worktree-processes.js";
import { measureWorktree, type WorktreeMeasurement } from "./worktree-size.js";

const GIT_MAX_AGE_MS = 60_000;
const SIZE_MAX_AGE_MS = 30 * 60_000;
const USE_MAX_AGE_MS = 3_000;
/** How long a list waits for live use before it answers with what it has. */
const USE_WAIT_MS = 1_000;
const BASES_MAX_AGE_MS = 10_000;
/** A workspace just handed to a session may not have its endpoint recorded yet. */
const CLAIM_GRACE_MS = 5 * 60_000;
const REMOVE_TIMEOUT_MS = 10 * 60_000;
const MAX_MERGE_RESULTS = 2_000;

export type WorktreeInventoryOptions = {
  nodeId: string;
  snapshot: () => RuntimeRegistrySnapshot;
  isEndpointAlive: (endpoint: AgentEndpoint) => boolean | Promise<boolean>;
  /** Stops dead endpoints before their folder goes. A throw keeps the worktree. */
  releaseEndpoints: (endpoints: AgentEndpoint[], worktree: ScoutWorktreeCandidate) => Promise<void>;
  /** Project and session folders that the registry does not hold. */
  knownPaths?: () => string[] | Promise<string[]>;
  /** Mutations admitted: retire nothing while the runtime is still restoring. */
  ready?: () => boolean;
  readProcesses?: () => Promise<FolderProcess[]>;
  measure?: (path: string, nested: readonly string[]) => Promise<WorktreeMeasurement>;
};

type Worktree = RegisteredWorktree & {
  /** The path as Git records it. `path` is the real path. */
  registeredPath: string;
  repo: WorktreeRepository;
  origin: WorktreeInventoryEntry["origin"];
};
type Listing = { worktrees: Worktree[]; warnings: string[] };

type WorktreeUse = {
  sessions: WorktreeActiveSession[];
  /** Runtime records that hold the worktree besides a live session. */
  holds: string[];
  /** Dead cardless endpoints that stop when the worktree goes. */
  releasable: AgentEndpoint[];
};

type Scan = {
  /** HEAD and branch the facts are for. */
  key?: string;
  facts?: WorktreeFacts;
  factsError?: string;
  factsAt: number;
  factsPending: boolean;
  size?: WorktreeMeasurement;
  sizeAt: number;
  sizePending: boolean;
};

/** Both paths are real paths. */
const contains = (parent: string, child: string): boolean => child === parent || child.startsWith(`${parent}${sep}`);

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
const tip = (worktree: RegisteredWorktree): string => `${worktree.head} ${worktree.branch ?? ""}`;

/** Runs at most `concurrency` jobs at once, in the order they were added. */
function jobQueue(concurrency: number): (job: () => Promise<void>) => void {
  const waiting: Array<() => Promise<void>> = [];
  let running = 0;
  const next = (): void => {
    while (running < concurrency && waiting.length > 0) {
      running += 1;
      void waiting.shift()!().catch(() => undefined).finally(() => {
        running -= 1;
        next();
      });
    }
  };
  return (job) => {
    waiting.push(job);
    next();
  };
}

/** The sweep's own test: a direct child of `.scout-worktrees/` on `scout/<folder>`. */
function worktreeOrigin(root: string, worktree: RegisteredWorktree): WorktreeInventoryEntry["origin"] {
  return dirname(worktree.path) === join(root, SCOUT_WORKSPACES_DIRNAME)
    && worktree.branch === `${SCOUT_WORKTREE_BRANCH_PREFIX}${basename(worktree.path)}` ? "scout" : "linked";
}

function describeSession(session: WorktreeActiveSession): string {
  if (session.kind === "session") return `live ${session.harness ?? "agent"} session ${session.label}`;
  return `${session.label} (pid ${session.pid}) is running here${session.kind === "terminal" ? " in a terminal" : ""}`;
}

function describeIgnored(files: readonly string[], count: number): string {
  const named = files.filter(isSecretPath).slice(0, 3);
  const rest = count - named.length;
  const others = rest > 0 ? plural(rest, named.length > 0 ? "other ignored path" : "ignored path") : "";
  return [...named, others].filter(Boolean).join(", ");
}

/** Every reason to keep a worktree. Empty means removing it loses nothing Git can see. */
function blockersFor(
  worktree: Worktree,
  state: { facts?: WorktreeFacts; factsError?: string },
  use: WorktreeUse,
  nested: readonly string[],
): string[] {
  const blockers = [...use.sessions.map(describeSession), ...use.holds];
  if (worktree.locked) blockers.push("locked with git worktree lock");
  if (nested.length > 0) blockers.push(`contains ${plural(nested.length, "other checkout")}, such as ${nested[0]}`);
  const { facts } = state;
  if (!facts) return [...blockers, `Git could not read it: ${state.factsError ?? "no result"}`];
  const { git } = facts;
  if (facts.onDefaultBranch) blockers.push(`the default branch ${worktree.branch} is checked out here`);
  if (git.dirty) {
    blockers.push([
      facts.trackedChanges > 0 && plural(facts.trackedChanges, "uncommitted change"),
      git.untracked > 0 && plural(git.untracked, "untracked file"),
    ].filter(Boolean).join(" and "));
  }
  if (facts.hiddenPaths) blockers.push("paths marked assume-unchanged or skip-worktree can hide edits");
  if (!facts.onDefaultBranch && !git.mergedIntoBase) {
    blockers.push(git.baseRef === null
      ? "no main or master branch to check merges against"
      : git.ahead > 0
        ? `${plural(git.ahead, "commit")} not in ${git.baseRef}`
        : "no commits of its own yet");
  }
  return blockers;
}

function reclaimReason(facts: WorktreeFacts): string {
  const merged = `${facts.git.mergeKind === "squash" ? "squash-merged" : "merged"} into ${facts.mergedInto}, no changes and not in use`;
  return facts.git.ignoredFileCount > 0
    ? `${merged}; removal also deletes ${describeIgnored(facts.git.ignoredFiles, facts.git.ignoredFileCount)}`
    : merged;
}

export class WorktreeInventoryService {
  private readonly scans = new Map<string, Scan>();
  private readonly mergeCache: WorktreeMergeCache = new Map();
  private readonly bases = new Map<string, { at: number; value: Promise<WorktreeBase[]> }>();
  private readonly gitJobs = jobQueue(4);
  private readonly sizeJobs = jobQueue(2);
  private use: { at: number; byPath: Map<string, WorktreeUse> } | null = null;
  private useInFlight: Promise<void> | null = null;
  private retirements: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: WorktreeInventoryOptions) {}

  /** Drops the scans that have not started. */
  stop(): void {
    this.stopped = true;
  }

  /** What is known now. Starts the missing and outdated scans and does not wait for them. */
  async list(projectPaths: readonly string[] = []): Promise<WorktreeInventory> {
    const { worktrees, warnings } = await this.enumerate(projectPaths);
    const paths = worktrees.map((worktree) => worktree.path);
    if (worktrees.length > 0) await this.refreshUse(paths);
    const current = new Set(paths);
    for (const path of this.scans.keys()) {
      const scan = this.scans.get(path)!;
      if (!current.has(path) && !scan.factsPending && !scan.sizePending) this.scans.delete(path);
    }
    const entries = worktrees.map((worktree): WorktreeInventoryEntry => {
      const nested = paths.filter((path) => path !== worktree.path && contains(worktree.path, path));
      const scan = this.scheduleScans(worktree, nested);
      const use = this.use?.byPath.get(worktree.path);
      const facts = scan.key === tip(worktree) ? scan.facts : undefined;
      const factsError = scan.key === tip(worktree) ? scan.factsError : undefined;
      let reclaim: WorktreeReclaim | null = null;
      if (use && (facts || factsError)) {
        const blockers = blockersFor(worktree, { facts, factsError }, use, nested);
        reclaim = blockers.length > 0 || !facts
          ? { reclaimable: false, reason: blockers.join("; ") }
          : { reclaimable: true, reason: reclaimReason(facts) };
      }
      return {
        path: worktree.path,
        canonicalRepoRoot: worktree.repo.root,
        repoName: worktree.repo.name,
        branch: worktree.branch,
        head: worktree.head,
        origin: worktree.origin,
        activeSessions: use?.sessions ?? [],
        git: facts?.git ?? null,
        size: scan.size === null && !scan.sizePending ? null : {
          privateBytes: scan.size?.privateBytes ?? null,
          approxDuBytes: scan.size?.approxDuBytes ?? null,
          scanning: scan.sizePending,
        },
        reclaim,
      };
    });
    const privateBytes = (list: readonly WorktreeInventoryEntry[]): number =>
      list.reduce((total, entry) => total + (entry.size?.privateBytes ?? 0), 0);
    const reclaimable = entries.filter((entry) => entry.reclaim?.reclaimable);
    return {
      generatedAt: Date.now(),
      worktrees: entries,
      totalCount: entries.length,
      activeCount: entries.filter((entry) => entry.activeSessions.length > 0).length,
      reclaimableCount: reclaimable.length,
      totalPrivateBytes: privateBytes(entries),
      reclaimablePrivateBytes: privateBytes(reclaimable),
      sizesReady: paths.every((path) => (this.scans.get(path)?.sizeAt ?? 0) > 0),
      warnings,
    };
  }

  /** Remove the given worktrees, or report what would happen. One call at a time. */
  retire(request: WorktreeRetireRequest): Promise<WorktreeRetireReport> {
    const run = async (): Promise<WorktreeRetireReport> => {
      const dryRun = request.dryRun ?? false;
      const startedAt = Date.now();
      const listing = await this.enumerate(request.paths);
      // A preview may share one reading of live use. A removal never does.
      const requested = new Set(await Promise.all(request.paths.map((path) => realpath(path).catch(() => path))));
      const preview = dryRun ? await this.readUse(listing.worktrees.map((worktree) => worktree.path).filter((path) => requested.has(path))) : null;
      const results = await mapBounded(request.paths, dryRun ? 4 : 1, (path) => this.retireOne(path, listing, preview));
      const retired = results.filter((result) => result.action !== "kept");
      return {
        dryRun,
        startedAt,
        finishedAt: Date.now(),
        worktrees: results,
        retired: retired.length,
        kept: results.length - retired.length,
        privateBytes: retired.reduce((total, result) => total + (result.privateBytes ?? 0), 0),
      };
    };
    const next = this.retirements.then(run, run);
    this.retirements = next.catch(() => undefined);
    return next;
  }

  /** `preview` is live use for a dry run. Null removes the worktree when nothing holds it. */
  private async retireOne(path: string, listing: Listing, preview: ReadonlyMap<string, WorktreeUse> | null): Promise<WorktreeRetireResult> {
    const real = await realpath(path).catch(() => null);
    const worktree = listing.worktrees.find((entry) => entry.path === real);
    const result: WorktreeRetireResult = {
      path: real ?? path,
      canonicalRepoRoot: worktree?.repo.root ?? null,
      repoName: worktree?.repo.name ?? null,
      branch: worktree?.branch ?? null,
      head: worktree?.head ?? null,
      origin: worktree?.origin ?? null,
      activeSessions: [],
      git: null,
      action: "kept",
      reason: "",
      blockers: [],
      ignoredFiles: [],
      ignoredFileCount: 0,
      privateBytes: real ? this.scans.get(real)?.size?.privateBytes ?? null : null,
      branchDeleted: false,
    };
    const keep = (...blockers: string[]): WorktreeRetireResult => ({ ...result, blockers, reason: blockers.join("; ") });
    if (!real) return keep("no folder at this path");
    if (!worktree) return keep("not the folder of a linked Git worktree");
    if (!preview && this.options.ready && !this.options.ready()) return keep("the runtime is still starting; try again");

    /** Reads everything again. Live use comes last, so that it is the newest. */
    const check = async (): Promise<{ facts: WorktreeFacts; use: WorktreeUse } | WorktreeRetireResult> => {
      const registered = (await registeredWorktrees(worktree.repo.root)).find((entry) => entry.path === worktree.registeredPath);
      if (!registered || tip(registered) !== tip(worktree)) return keep("it changed while Scout was checking it");
      const state = await this.readFacts(worktree, preview ? BASES_MAX_AGE_MS : 0).then((facts) => ({ facts }), (error: unknown) => ({ factsError: worktreeGitError(error) }));
      const nested: string[] = [];
      for (const other of listing.worktrees) {
        if (other !== worktree && contains(worktree.path, other.path) && await realpath(other.path).catch(() => null)) nested.push(other.path);
      }
      if (contains(worktree.path, worktree.repo.root)) nested.push(worktree.repo.root);
      const use = (preview ?? await this.readUse([worktree.path])).get(worktree.path)!;
      result.activeSessions = use.sessions;
      if ("facts" in state) {
        result.git = state.facts.git;
        result.ignoredFiles = state.facts.git.ignoredFiles;
        result.ignoredFileCount = state.facts.git.ignoredFileCount;
      }
      const blockers = blockersFor({ ...worktree, locked: registered.locked }, state, use, nested);
      if (blockers.length > 0 || !("facts" in state)) return keep(...blockers);
      result.reason = reclaimReason(state.facts);
      return { facts: state.facts, use };
    };

    try {
      if (preview) {
        const checked = await check();
        return "facts" in checked ? { ...result, action: "would_retire" } : checked;
      }
      // Hold new sessions off the folder from the check until it is gone.
      return await withAgentWorkspaceRetirement(worktree.path, async () => {
        const before = await lstat(worktree.path, { bigint: true });
        const checked = await check();
        if (!("facts" in checked)) return checked;
        if (checked.use.releasable.length > 0) {
          try {
            await this.options.releaseEndpoints(checked.use.releasable, {
              path: worktree.path, projectRoot: worktree.repo.root, branch: worktree.branch ?? "", locked: false,
            });
          } catch (error) {
            return keep(`could not stop the session endpoint first: ${worktreeGitError(error)}`);
          }
        }
        const now = await lstat(worktree.path, { bigint: true });
        if (now.dev !== before.dev || now.ino !== before.ino) return keep("it changed while Scout was checking it");
        try {
          // Never forced: Git itself refuses a worktree with changes.
          await worktreeGit(worktree.repo.root, ["worktree", "remove", "--", worktree.path], { timeoutMs: REMOVE_TIMEOUT_MS });
        } catch (error) {
          return keep(`git worktree remove refused: ${worktreeGitError(error)}`);
        }
        this.scans.delete(worktree.path);
        // Only a branch Scout made, and only when Git agrees that it is merged.
        const branchDeleted = worktree.origin === "scout" && worktree.branch !== null
          && await worktreeGit(worktree.repo.root, ["branch", "-d", "--", worktree.branch]).then(() => true, () => false);
        return { ...result, action: "retired", branchDeleted };
      });
    } catch (error) {
      return keep(worktreeGitError(error));
    }
  }

  /** Find the repositories behind every known path, then ask Git for their worktrees. */
  private async enumerate(extraPaths: readonly string[]): Promise<Listing> {
    const warnings: string[] = [];
    const paths = new Set(extraPaths);
    const snapshot = this.options.snapshot();
    for (const endpoint of Object.values(snapshot.endpoints)) {
      if (endpoint.nodeId === this.options.nodeId) for (const path of endpointPaths(endpoint)) paths.add(path);
    }
    try {
      for (const path of await this.options.knownPaths?.() ?? []) paths.add(path);
    } catch (error) {
      warnings.push(`Some projects may be missing: ${worktreeGitError(error)}`);
    }
    // A retired agent worktree still names its project.
    const marker = `${sep}${SCOUT_WORKSPACES_DIRNAME}${sep}`;
    for (const path of [...paths]) {
      const index = path.indexOf(marker);
      if (index > 0) paths.add(path.slice(0, index));
    }

    const repositories = new Map<string, WorktreeRepository>();
    for (const found of await mapBounded([...paths].filter(isAbsolute), 16, resolveRoot)) {
      if (!found || repositories.has(found.commonGitDir)) continue;
      const { commonGitDir } = found;
      const root = basename(commonGitDir) === ".git" ? dirname(commonGitDir) : commonGitDir;
      repositories.set(commonGitDir, { root, commonGitDir, name: basename(root).replace(/\.git$/, "") });
    }
    const lists = await mapBounded([...repositories.values()], 8, async (repo): Promise<Worktree[]> => {
      try {
        const registered = (await registeredWorktrees(repo.root)).filter((worktree) => !worktree.prunable);
        const present = await Promise.all(registered.map(async (worktree): Promise<Worktree[]> => {
          const path = await realpath(worktree.path).catch(() => null);
          return path ? [{ ...worktree, path, registeredPath: worktree.path, repo, origin: worktreeOrigin(repo.root, { ...worktree, path }) }] : [];
        }));
        return present.flat();
      } catch (error) {
        warnings.push(`${repo.root}: ${worktreeGitError(error)}`);
        return [];
      }
    });
    const worktrees = lists.flat().sort((a, b) =>
      a.repo.name.localeCompare(b.repo.name) || a.repo.root.localeCompare(b.repo.root) || a.path.localeCompare(b.path));
    return { worktrees, warnings };
  }

  private readFacts(worktree: Worktree, maxBasesAgeMs: number): Promise<WorktreeFacts> {
    const { repo } = worktree;
    let bases = this.bases.get(repo.commonGitDir);
    if (!bases || Date.now() - bases.at > maxBasesAgeMs) {
      bases = { at: Date.now(), value: readWorktreeBases(repo) };
      bases.value.catch(() => this.bases.delete(repo.commonGitDir));
      this.bases.set(repo.commonGitDir, bases);
    }
    if (this.mergeCache.size > MAX_MERGE_RESULTS) this.mergeCache.clear();
    return bases.value.then((value) => readWorktreeFacts(worktree, repo, value, this.mergeCache));
  }

  private scheduleScans(worktree: Worktree, nested: readonly string[]): Scan {
    const { path } = worktree;
    let scan = this.scans.get(path);
    if (!scan) {
      scan = { factsAt: 0, factsPending: false, sizeAt: 0, sizePending: false };
      this.scans.set(path, scan);
    }
    const target = scan;
    const now = Date.now();
    if (!target.factsPending && (target.key !== tip(worktree) || now - target.factsAt > GIT_MAX_AGE_MS)) {
      target.factsPending = true;
      this.gitJobs(async () => {
        try {
          if (this.stopped) return;
          const state = await this.readFacts(worktree, BASES_MAX_AGE_MS).then(
            (facts) => ({ facts, factsError: undefined }),
            (error: unknown) => ({ facts: undefined, factsError: worktreeGitError(error) }),
          );
          Object.assign(target, state, { key: tip(worktree), factsAt: Date.now() });
        } finally {
          target.factsPending = false;
        }
      });
    }
    if (!target.sizePending && now - target.sizeAt > SIZE_MAX_AGE_MS) {
      target.sizePending = true;
      this.sizeJobs(async () => {
        try {
          if (this.stopped) return;
          target.size = await (this.options.measure ?? measureWorktree)(path, nested).catch(() => null);
          target.sizeAt = Date.now();
        } finally {
          target.sizePending = false;
        }
      });
    }
    return target;
  }

  /** Bring live use up to date, but give up waiting when the host is slow to answer. */
  private async refreshUse(paths: readonly string[]): Promise<void> {
    const current = this.use && Date.now() - this.use.at <= USE_MAX_AGE_MS && paths.every((path) => this.use!.byPath.has(path));
    if (current) return;
    this.useInFlight ??= this.readUse(paths)
      .then((byPath) => { this.use = { at: Date.now(), byPath }; })
      .finally(() => { this.useInFlight = null; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, USE_WAIT_MS); });
    try {
      await Promise.race([this.useInFlight.catch(() => undefined), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Who uses each worktree now: runtime records first, then every process on this host. */
  private async readUse(paths: readonly string[]): Promise<Map<string, WorktreeUse>> {
    const { nodeId, isEndpointAlive } = this.options;
    const snapshot = this.options.snapshot();
    const wanted = new Set(paths);
    const containing = (folder: string): string[] => {
      const found: string[] = [];
      for (let path = folder; ; path = dirname(path)) {
        if (wanted.has(path)) found.push(path);
        if (dirname(path) === path) return found;
      }
    };

    const realPaths = new Map<string, string>();
    const endpoints = new Map<string, Map<string, AgentEndpoint>>();
    for (const endpoint of Object.values(snapshot.endpoints)) {
      if (endpoint.nodeId !== nodeId) continue;
      for (const path of endpointPaths(endpoint)) {
        let real = realPaths.get(path);
        if (real === undefined) realPaths.set(path, real = await realpath(path).catch(() => path));
        for (const worktree of containing(real)) {
          const inside = endpoints.get(worktree) ?? new Map<string, AgentEndpoint>();
          endpoints.set(worktree, inside.set(endpoint.id, endpoint));
        }
      }
    }

    const processes = new Map<string, FolderProcess[]>();
    let processError: string | null = null;
    try {
      for (const entry of await (this.options.readProcesses ?? readFolderProcesses)()) {
        for (const worktree of containing(entry.cwd)) processes.set(worktree, [...processes.get(worktree) ?? [], entry]);
      }
    } catch (error) {
      processError = `could not check for running processes: ${worktreeGitError(error)}`;
    }

    const alive = new Map<string, Promise<boolean>>();
    const isAlive = (endpoint: AgentEndpoint): Promise<boolean> => {
      const known = alive.get(endpoint.id) ?? Promise.resolve(isEndpointAlive(endpoint));
      alive.set(endpoint.id, known);
      return known;
    };
    const result = new Map<string, WorktreeUse>();
    for (const path of paths) {
      const use: WorktreeUse = { sessions: [], holds: [], releasable: [] };
      result.set(path, use);
      const inside = endpoints.get(path);
      if (inside) {
        const usage = await scoutWorktreeUsage({ ...snapshot, endpoints: Object.fromEntries(inside) }, path, { nodeId, isEndpointAlive: isAlive });
        for (const endpoint of inside.values()) {
          if (isStaleLocalEndpoint(snapshot, endpoint) || !await isAlive(endpoint)) continue;
          use.sessions.push({
            kind: "session",
            id: endpoint.sessionId ?? endpoint.id,
            label: snapshot.agents[endpoint.agentId]?.displayName ?? endpoint.agentId,
            harness: endpoint.harness,
            state: endpoint.state,
            agentId: endpoint.agentId,
          });
        }
        // `sessions` already says this about a live one.
        use.holds.push(...usage.holds.filter((hold) => !hold.startsWith("live session ")));
        use.releasable = usage.releasable;
      }
      if (agentWorkspaceDispatchCount(path) > 0) use.holds.push("a local dispatch holds this worktree");
      if (Date.now() - (agentWorkspaceClaimedAt(path) ?? 0) < CLAIM_GRACE_MS) use.holds.push("handed to a session within the last 5 minutes");
      const running = processes.get(path) ?? [];
      const pids = new Set(running.map((entry) => entry.pid));
      for (const entry of running) {
        // A shell stands for everything it started in the same worktree.
        if (entry.ppid !== null && pids.has(entry.ppid)) continue;
        use.sessions.push({ kind: entry.terminal ? "terminal" : "process", id: `pid:${entry.pid}`, label: entry.command, pid: entry.pid });
      }
      if (processError) use.holds.push(processError);
    }
    return result;
  }
}
