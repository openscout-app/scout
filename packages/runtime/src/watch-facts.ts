/**
 * What a watcher's scope looks like now, compared with what the last look
 * saw. Code reads the records, git and the transcripts here; no model is
 * asked. No change means no pass.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";

import type {
  AgentEndpoint,
  CollaborationRecord,
  InvocationRequest,
  ScoutId,
  ScoutRoleAssignmentScope,
  ScoutShow,
  WatchBinding,
  WorkItemRecord,
} from "@openscout/protocol";
import { isWatchRemoteRef, rolePassAssignmentId } from "@openscout/protocol";

import { isPersonTurnHarness } from "./harness-adapter/transcript-descriptors.js";
import { execSystemFile } from "./system-probes/exec.js";
import type { DiscoveredTranscript } from "./tail/types.js";
import { canonicalPath, isInside } from "./watch-paths.js";
import { deliveredTasks, readHumanTurns, type HumanTurn, type TranscriptPosition } from "./watch-turns.js";

export interface WatchStamp {
  at: number;
  /** Checkout path to the commit it was on. */
  lanes: Record<string, string>;
  /** Card id to a digest of what a reader would notice. A leading `-` marks a closed card. */
  cards: Record<ScoutId, string>;
  cardsAt?: number;
  showsAt: number;
  anchors: Record<string, string>;
  turns: Record<string, TranscriptPosition>;
  turnsAt?: number;
}

export interface WatchLaneChange {
  path: string;
  name: string;
  branch: string | null;
  /** The commit the last look saw, or where a new lane left the root. Null when it is gone. */
  from: string | null;
  to: string;
  commits: Array<{ id: string; subject: string }>;
  files: Array<{ path: string; added: number | null; removed: number | null }>;
  filesTotal: number;
}

export interface WatchCard {
  id: ScoutId;
  title: string;
  state: string;
  owner?: string;
  nextMove?: string;
  waitingOn?: string;
  checkpoint?: string;
  summary?: string;
}

export interface WatchTurn extends HumanTurn {
  sessionId: string;
  harness: string;
  where: string;
}

export interface WatchObservation {
  stamp: WatchStamp;
  digest: string;
  /** Digest of the anchors alone: the baseline a point is told against. */
  baseline: string;
  changed: boolean;
  lanes: WatchLaneChange[];
  cards: Array<WatchCard & { was: "new" | "changed" }>;
  openCards: WatchCard[];
  shows: Array<{ id: string; title: string; agentId: string; at: number }>;
  anchors: Array<{ ref: string; sha: string; changed: boolean }>;
  turns: WatchTurn[];
  /** Checkouts and sessions in scope, for the session summaries. */
  scope: { lanes: string[]; sessionIds: string[] };
  /** Sources this look could not read. Their part of the stamp stays as it was. */
  unread: string[];
}

export interface WatchSources {
  records(): Iterable<CollaborationRecord>;
  record(id: ScoutId): CollaborationRecord | undefined;
  invocations(): Iterable<InvocationRequest>;
  endpoints(): Iterable<AgentEndpoint>;
  shows(since: number): Promise<ScoutShow[]>;
  transcripts(): Promise<DiscoveredTranscript[]>;
}

/** Bounds on one look. What is over a bound waits for the next look. */
export const WATCH_FACT_LIMITS = {
  laneDiffsMax: 40, commitsMax: 20, filesMax: 60, cardsMax: 400, transcriptsMax: 40, positionsMax: 1_000, textMax: 280, anchorBytesMax: 4 * 1024 * 1024,
} as const;

const SHA = /^[0-9a-f]{40,64}$/;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const clip = (value: string | undefined | null) => value?.replace(/\s+/g, " ").trim().slice(0, WATCH_FACT_LIMITS.textMax) || undefined;

/** Git that writes nothing and runs none of the repository's own programs. */
async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execSystemFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args], {
    timeoutMs: 15_000,
    maxStdoutBytes: 8 * 1024 * 1024,
  });
  return stdout;
}

export interface WatchLane {
  path: string;
  head: string;
  branch: string | null;
}

/** The project's checkout and, when it is the main one, every worktree linked to it. */
export async function readWatchLanes(projectRoot: string): Promise<{ lanes: WatchLane[]; root: WatchLane; prefix: string } | null> {
  let inside: string;
  try {
    inside = await git(projectRoot, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  } catch {
    return null;
  }
  const [toplevel = "", prefix = ""] = inside.split("\n");
  const lanes = (await git(projectRoot, ["worktree", "list", "--porcelain", "-z"])).split("\0\0").flatMap((block): WatchLane[] => {
    const fields = new Map(block.split("\0").filter(Boolean).map((line) => {
      const space = line.indexOf(" ");
      return space < 0 ? [line, ""] as const : [line.slice(0, space), line.slice(space + 1)] as const;
    }));
    const path = fields.get("worktree");
    const head = fields.get("HEAD") ?? "";
    if (!path || !SHA.test(head) || /^0+$/.test(head) || fields.has("bare") || fields.has("prunable")) return [];
    return [{ path: canonicalPath(path), head, branch: fields.get("branch")?.replace(/^refs\/heads\//, "") ?? null }];
  });
  const top = canonicalPath(toplevel);
  const root = lanes.find((lane) => lane.path === top);
  if (!root) return null;
  return { lanes: lanes[0] === root ? lanes : [root], root, prefix };
}

/** Pathspecs for the watched paths, from the top of a checkout. A plain path also covers everything under it. */
export function watchPathspecs(paths: readonly string[], prefix: string): string[] {
  if (!paths.length || paths.includes(".")) return prefix ? [`:(top,literal)${prefix.replace(/\/$/, "")}`] : [];
  return paths.flatMap((path) => /[*?]/.test(path)
    ? [`:(top,glob)${prefix}${path}`, `:(top,glob)${prefix}${path}/**`]
    : [`:(top,literal)${prefix}${path}`]);
}

async function laneChange(root: WatchLane, lane: WatchLane, prior: string | undefined, specs: string[]): Promise<WatchLaneChange | null> {
  const change: WatchLaneChange = {
    path: lane.path, name: basename(lane.path), branch: lane.branch, from: prior ?? null, to: lane.head, commits: [], files: [], filesTotal: 0,
  };
  const known = prior && SHA.test(prior)
    ? await git(lane.path, ["cat-file", "-e", `${prior}^{commit}`]).then(() => prior, () => null) : null;
  // A lane the last look did not see starts where it left the root.
  const from = known ?? await git(lane.path, ["merge-base", root.head, lane.head]).then((out) => out.trim(), () => null);
  if (!from || !SHA.test(from)) return prior ? { ...change, from: null } : null;
  if (from === lane.head) return null;
  const scope = specs.length ? ["--", ...specs] : ["--"];
  const numstat = await git(lane.path, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, lane.head, ...scope]);
  const files = numstat.split("\0").filter(Boolean).map((line) => {
    const [added, removed, ...path] = line.split("\t");
    return { path: path.join("\t"), added: added === "-" ? null : Number(added), removed: removed === "-" ? null : Number(removed) };
  });
  if (!files.length) return null;
  const log = await git(lane.path, ["log", `--max-count=${WATCH_FACT_LIMITS.commitsMax}`, "--format=%H%x1f%s", `${from}..${lane.head}`, ...scope]);
  return {
    ...change,
    from,
    commits: log.split("\n").filter(Boolean).map((line) => {
      const [id = "", subject = ""] = line.split("\x1f");
      return { id: id.slice(0, 12), subject: clip(subject) ?? "" };
    }),
    files: files.slice(0, WATCH_FACT_LIMITS.filesMax),
    filesTotal: files.length,
  };
}

/** A bounded patch of one lane's change, for a seat that cannot run git itself. */
export async function readLanePatch(lane: WatchLaneChange, paths: readonly string[], prefix: string, maxChars: number): Promise<string | null> {
  if (!lane.from) return null;
  const specs = watchPathspecs(paths, prefix);
  try {
    const patch = await git(lane.path, ["diff", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "-U2", lane.from, lane.to, "--", ...specs]);
    return patch.length <= maxChars ? patch : null;
  } catch {
    return null;
  }
}

/** The card and everything under it. */
function missionCards(missionId: ScoutId, records: Iterable<CollaborationRecord>): Set<ScoutId> {
  const children = new Map<ScoutId, ScoutId[]>();
  for (const record of records) {
    if (record.parentId) children.set(record.parentId, [...(children.get(record.parentId) ?? []), record.id]);
  }
  const ids = new Set<ScoutId>([missionId]);
  for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
  return ids;
}

const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The card an ask was made for. */
function cardOf(invocation: InvocationRequest): ScoutId | undefined {
  return invocation.collaborationRecordId ?? text(invocation.metadata?.collaborationRecordId) ?? text(invocation.metadata?.workPlanRootWorkId);
}

/** What a reader of the card would notice. Heartbeats, percentages and timestamps are left out. */
function cardDigest(record: WorkItemRecord): string {
  return sha(JSON.stringify([
    record.state, record.acceptanceState, record.title, record.summary ?? null, record.ownerId ?? null, record.nextMoveOwnerId ?? null,
    record.waitingOn?.label ?? null, record.progress?.checkpoint ?? null, record.progress?.completedSteps ?? null, record.labels ?? [],
  ])).slice(0, 16);
}

const isClosed = (record: WorkItemRecord) => record.state === "done" || record.state === "cancelled";

function cardView(record: WorkItemRecord): WatchCard {
  const optional = {
    owner: record.ownerId, nextMove: record.nextMoveOwnerId, waitingOn: clip(record.waitingOn?.label),
    checkpoint: clip(record.progress?.checkpoint), summary: clip(record.summary),
  };
  return {
    id: record.id, title: clip(record.title) ?? record.id, state: record.state,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value)),
  };
}

async function hashFileStream(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex").slice(0, 16);
}

async function anchorDigest(projectRoot: string, ref: string): Promise<string> {
  // A URL or a Studio ref names its own revision. Nothing is fetched.
  if (isWatchRemoteRef(ref)) return sha(ref).slice(0, 16);
  const path = canonicalPath(join(projectRoot, ref));
  if (!isInside(projectRoot, path)) return "outside the project";
  try {
    const file = await stat(path);
    if (!file.isFile()) return "not a file";
    return file.size > WATCH_FACT_LIMITS.anchorBytesMax ? await hashFileStream(path) : sha(await readFile(path)).slice(0, 16);
  } catch {
    return "missing";
  }
}

/** Look at the scope and compare it with `prior`. With no prior stamp this records a baseline and reports no change. */
export async function observeWatch(input: {
  binding: Pick<WatchBinding, "projectRoot" | "paths" | "anchors">;
  scope: ScoutRoleAssignmentScope;
  prior: WatchStamp | null;
  priorDigest: string;
  sources: WatchSources;
  now: number;
}): Promise<WatchObservation> {
  const { binding, prior, sources, now } = input;
  const projectRoot = canonicalPath(binding.projectRoot);
  const unread: string[] = [];
  const records = [...sources.records()];
  const invocations = [...sources.invocations()];
  const endpoints = [...sources.endpoints()];
  const missionId = input.scope.kind === "mission" ? input.scope.missionId : null;
  const mission = missionId ? missionCards(missionId, records) : null;

  // Who works in the scope. A watcher's own asks are never part of what it watches.
  const byAgent = new Map<ScoutId, AgentEndpoint[]>();
  for (const endpoint of endpoints) byAgent.set(endpoint.agentId, [...(byAgent.get(endpoint.agentId) ?? []), endpoint]);
  const watcherAsks = new Set<ScoutId>();
  const missionAgents = new Set<ScoutId>();
  const cardAgents = new Map<ScoutId, ScoutId>();
  for (const invocation of invocations) {
    if (rolePassAssignmentId(invocation.metadata)) {
      watcherAsks.add(invocation.id);
      continue;
    }
    const card = cardOf(invocation);
    if (!card) continue;
    cardAgents.set(card, invocation.targetAgentId);
    if (mission?.has(card)) missionAgents.add(invocation.targetAgentId);
  }
  const endpointPath = (endpoint: AgentEndpoint) => endpoint.cwd ?? endpoint.projectRoot;
  const missionEndpoints = [...missionAgents].flatMap((agentId) => byAgent.get(agentId) ?? []);

  // Git.
  const nextLanes: Record<string, string> = {};
  const lanes: WatchLaneChange[] = [];
  let lanePaths = [projectRoot];
  let repo: Awaited<ReturnType<typeof readWatchLanes>> = null;
  try {
    repo = await readWatchLanes(projectRoot);
  } catch {
    unread.push("git");
    Object.assign(nextLanes, prior?.lanes);
  }
  if (repo) {
    const { root, prefix } = repo;
    const missionPaths = missionEndpoints.flatMap((endpoint) => endpointPath(endpoint) ? [canonicalPath(endpointPath(endpoint)!)] : []);
    const watched = mission
      ? repo.lanes.filter((lane) => lane === root || missionPaths.some((path) => isInside(lane.path, path)))
      : repo.lanes;
    lanePaths = watched.map((lane) => prefix ? join(lane.path, prefix) : lane.path);
    const specs = watchPathspecs(binding.paths, prefix);
    let diffs = 0;
    for (const lane of watched) {
      const seen = prior?.lanes[lane.path];
      if (!prior || seen === lane.head) {
        nextLanes[lane.path] = lane.head;
        continue;
      }
      if (diffs++ >= WATCH_FACT_LIMITS.laneDiffsMax) {
        if (seen) nextLanes[lane.path] = seen;
        unread.push(`git in ${basename(lane.path)}`);
        continue;
      }
      try {
        const change = await laneChange(root, lane, seen, specs);
        if (change) lanes.push(change);
        nextLanes[lane.path] = lane.head;
      } catch {
        if (seen) nextLanes[lane.path] = seen;
        unread.push(`git in ${basename(lane.path)}`);
      }
    }
  }
  const inside = new Map<string, boolean>();
  const inLanes = (path: string | null | undefined): boolean => {
    if (!path) return false;
    if (!inside.has(path)) {
      const real = canonicalPath(path);
      inside.set(path, lanePaths.some((lane) => isInside(lane, real)));
    }
    return inside.get(path)!;
  };

  // Cards.
  const inScope = (record: CollaborationRecord): record is WorkItemRecord => {
    if (record.kind !== "work_item") return false;
    if (mission) return mission.has(record.id);
    const own = text(record.metadata?.projectRoot) ?? text(record.metadata?.cwd);
    if (own) return inLanes(own);
    const agent = cardAgents.get(record.id) ?? record.ownerId;
    return Boolean(agent && byAgent.get(agent)?.some((endpoint) => inLanes(endpointPath(endpoint))));
  };
  const seenCards = prior?.cards ?? {};
  const priorCardsAt = prior ? (prior.cardsAt ?? prior.at) : null;
  const scoped = records.filter(inScope);
  const present = new Set(scoped.map((record) => record.id));
  for (const [id, was] of Object.entries(seenCards)) {
    // An open card can close and leave memory between two looks.
    if (present.has(id) || was.startsWith("-")) continue;
    const record = sources.record(id);
    if (record?.kind === "work_item") scoped.push(record);
  }
  const nextCards: Record<ScoutId, string> = {};
  const cards: WatchObservation["cards"] = [];
  let closedRemembered = 0;
  let deferredCardsAt: number | null = null;
  let cardsOverflowed = false;
  scoped.sort((a, b) => b.updatedAt - a.updatedAt);
  for (const record of scoped) {
    const was = seenCards[record.id];
    const closed = isClosed(record);
    const mark = `${closed ? "-" : ""}${cardDigest(record)}`;
    if (!was && closed && (!prior || record.updatedAt <= priorCardsAt!)) continue;
    const cardChanged = Boolean(prior && was !== mark);
    if (cardChanged) {
      if (cards.length < WATCH_FACT_LIMITS.cardsMax) {
        cards.push({ ...cardView(record), was: was ? "changed" : "new" });
        if (!closed || closedRemembered < WATCH_FACT_LIMITS.cardsMax) {
          nextCards[record.id] = mark;
          if (closed) closedRemembered += 1;
        }
      } else {
        cardsOverflowed = true;
        if (was) nextCards[record.id] = was;
        else if (closed) deferredCardsAt = Math.min(deferredCardsAt ?? Infinity, Math.floor(record.updatedAt) - 1);
      }
      continue;
    }
    if (!closed) {
      nextCards[record.id] = mark;
    } else if (closedRemembered < WATCH_FACT_LIMITS.cardsMax) {
      nextCards[record.id] = mark;
      closedRemembered += 1;
    }
  }
  if (cardsOverflowed) unread.push("cards");
  const cardsAt = deferredCardsAt !== null && priorCardsAt !== null ? Math.max(priorCardsAt, deferredCardsAt) : now;
  const openCards = scoped.filter((record) => !isClosed(record)).slice(0, WATCH_FACT_LIMITS.cardsMax).map(cardView);

  // Shows.
  let showsAt = prior?.showsAt ?? now;
  let shows: WatchObservation["shows"] = [];
  if (prior) {
    try {
      const agents = new Set(missionAgents);
      const published = (await sources.shows(prior.showsAt)).filter((show) => !(show.invocationId && watcherAsks.has(show.invocationId))
        && (mission ? agents.has(show.agentId) : inLanes(show.worktree) || inLanes(show.projectRoot)));
      shows = published.map((show) => ({ id: show.id, title: clip(show.title) ?? basename(show.sourcePath), agentId: show.agentId, at: show.createdAt }));
      showsAt = Math.max(showsAt, ...shows.map((show) => show.at));
    } catch {
      unread.push("shows");
    }
  }

  // Anchors.
  const anchors = await Promise.all(binding.anchors.map(async (ref) => {
    const digest = await anchorDigest(projectRoot, ref);
    return { ref, sha: digest, changed: Boolean(prior && prior.anchors[ref] !== digest) };
  }));

  // What people typed.
  const priorTurnsAt = prior ? (prior.turnsAt ?? prior.at) : null;
  let turnsAt = now;
  const readTurns: Record<string, TranscriptPosition> = {};
  const turns: WatchTurn[] = [];
  const nativeIds = new Set(missionEndpoints.flatMap((endpoint) => [
    endpoint.sessionId, text(endpoint.metadata?.nativeSessionId), text(endpoint.metadata?.externalSessionId), text(endpoint.metadata?.threadId),
  ].filter((id): id is string => Boolean(id))));
  const sessionIds = new Set<string>(mission ? nativeIds : []);
  try {
    const scopedTranscripts = (await sources.transcripts()).filter((transcript) => transcript.sessionId
      && !transcript.subagentId && !transcript.parentSessionId
      && (mission ? nativeIds.has(transcript.sessionId) : inLanes(transcript.cwd)));
    const delivered = deliveredTasks(invocations);
    const candidates: DiscoveredTranscript[] = [];
    for (const transcript of scopedTranscripts) {
      if (!isPersonTurnHarness(transcript.source)) continue;
      const sessionId = transcript.sessionId!;
      sessionIds.add(sessionId);
      const from = prior?.turns[sessionId];
      if (from && from.offset === transcript.size) continue;
      if (prior && !from && transcript.mtimeMs <= priorTurnsAt!) continue;
      candidates.push(transcript);
    }
    candidates.sort((a, b) => prior ? a.mtimeMs - b.mtimeMs : b.mtimeMs - a.mtimeMs);
    let reads = 0;
    let deferredUnpositioned = false;
    let deferredTurnsAt: number | null = null;
    for (const transcript of candidates) {
      if (!isPersonTurnHarness(transcript.source)) continue;
      const sessionId = transcript.sessionId!;
      const from = prior?.turns[sessionId];
      if (prior && reads++ >= WATCH_FACT_LIMITS.transcriptsMax) {
        unread.push(`session ${sessionId.slice(0, 8)}`);
        if (!from) {
          deferredUnpositioned = true;
          deferredTurnsAt = Math.min(deferredTurnsAt ?? Infinity, Math.floor(transcript.mtimeMs) - 1);
        }
        continue;
      }
      try {
        const read = await readHumanTurns({
          path: transcript.transcriptPath, sessionId, harness: transcript.source, from, since: priorTurnsAt, delivered,
        });
        readTurns[sessionId] = read.position;
        turns.push(...read.turns.map((turn) => ({
          ...turn, sessionId, harness: transcript.source, where: transcript.cwd ? basename(transcript.cwd) : transcript.project,
        })));
      } catch {
        unread.push(`session ${sessionId.slice(0, 8)}`);
      }
    }
    if (deferredUnpositioned && priorTurnsAt !== null) {
      const trackedCount = new Set([...Object.keys(prior?.turns ?? {}), ...Object.keys(readTurns)]).size;
      turnsAt = trackedCount < WATCH_FACT_LIMITS.positionsMax || deferredTurnsAt === null
        ? priorTurnsAt
        : Math.max(priorTurnsAt, deferredTurnsAt);
    }
  } catch {
    unread.push("sessions");
    if (priorTurnsAt !== null) turnsAt = priorTurnsAt;
  }
  turns.sort((a, b) => a.at - b.at);

  const mergedTurnEntries = [
    ...Object.entries(readTurns),
    ...Object.entries(prior?.turns ?? {}).filter(([id]) => !(id in readTurns)),
  ].slice(0, WATCH_FACT_LIMITS.positionsMax);
  const stamp: WatchStamp = {
    at: now,
    lanes: nextLanes,
    cards: nextCards,
    cardsAt,
    showsAt,
    anchors: Object.fromEntries(anchors.map((anchor) => [anchor.ref, anchor.sha])),
    // Newly read sessions stay first, so the sessions over the bound are the ones longest at rest.
    turns: Object.fromEntries(mergedTurnEntries),
    turnsAt,
  };
  const facts = [
    ...lanes.map((lane) => ["lane", lane.path, lane.to]),
    ...cards.map((card) => ["card", card.id, nextCards[card.id]]),
    ...shows.map((show) => ["show", show.id]),
    ...anchors.filter((anchor) => anchor.changed).map((anchor) => ["anchor", anchor.ref, anchor.sha]),
    ...turns.map((turn) => ["turn", turn.id]),
  ].map((fact) => JSON.stringify(fact)).sort();
  return {
    stamp,
    // The digest moves only with a change, so the same change has the same digest on every look.
    digest: facts.length ? sha(`${input.priorDigest}\n${facts.join("\n")}`) : input.priorDigest,
    baseline: sha(JSON.stringify(anchors.map((anchor) => [anchor.ref, anchor.sha]))).slice(0, 16),
    changed: facts.length > 0,
    lanes, cards, openCards, shows, anchors, turns,
    scope: { lanes: lanePaths, sessionIds: [...sessionIds] },
    unread,
  };
}
