/**
 * Directed work graph over `work_edge`, and the loop classifier.
 *
 * Storage direction: a row `source needs target` means the source waits on
 * the target. It renders as an arrow `target → source` (work flows from the
 * prerequisite to its dependant). A row `source feedsBackTo target` renders
 * as `source → target` and never blocks.
 *
 * Classification runs a depth-first search over the `needs` arrows in root
 * task order (`metadata.workSwarm.taskWorkIds`), falling back to sorted ids
 * for legacy groups without a root order. An arrow `dep → source` that
 * closes a cycle in that search is a back-edge: the source lists `dep` in
 * `loopTargets` and does not wait on it. Every other prerequisite that is
 * missing or not `done` (including `cancelled`) blocks. A `feedsBackTo`
 * target is a loop target too, but it never erases a forward `needs` edge to
 * the same work: that prerequisite still blocks until it is `done`.
 */
import { requireSpineValue } from "./types.js";
import {
  WORK_REVISION_METADATA_KEY,
  workRevisionOf,
  type CollaborationAcceptanceState,
  type WorkItemRecord,
} from "@openscout/protocol";
import { WorkCommitError } from "./work-codec.js";

export type WorkGraphNode = {
  id: string;
  state: string;
  needs: readonly string[];
  feedsBackTo: readonly string[];
  parentId?: string | null;
  rootWorkId?: string;
};

export type WorkGraphArrow = {
  from: string;
  to: string;
  kind: "needs" | "feedsBackTo";
  /** True when the arrow holds its head back until its tail is `done`. */
  blocking: boolean;
  /** True for feedback arrows and for `needs` arrows that close a DFS cycle. */
  loop: boolean;
};

export type WorkNodeClassification = {
  /** Prerequisites that are missing or not `done`; any entry blocks the node. */
  unmetNeeds: string[];
  /** Back-edge prerequisites plus `feedsBackTo` targets; never blocking. */
  loopTargets: string[];
  blocked: boolean;
};

export type WorkGraphClassification = {
  /** DFS visit order: root task order, then the remaining ids sorted. */
  order: string[];
  /** Back-edges as `"dep->source"` keys, as `computeSwarmBackEdges` spells them. */
  backEdges: Set<string>;
  nodes: Map<string, WorkNodeClassification>;
};

const graphError = (message: string, details?: Record<string, unknown>) =>
  new WorkCommitError(400, "invalid_graph", message, details);

/** Root order first (ids in the group only, first occurrence wins), then every other id sorted. */
export function workGraphOrder(ids: Iterable<string>, rootOrder?: readonly string[]): string[] {
  const all = new Set(ids);
  const order: string[] = [];
  const seen = new Set<string>();
  for (const id of rootOrder ?? []) {
    if (all.has(id) && !seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  }
  for (const id of [...all].sort()) {
    if (!seen.has(id)) order.push(id);
  }
  return order;
}

/** Rejects duplicate ids, self-links and parent loops among the given nodes. */
export function validateWorkGraph(nodes: readonly WorkGraphNode[]): void {
  const byId = new Map<string, WorkGraphNode>();
  for (const node of nodes) {
    if (byId.has(node.id)) throw graphError(`Duplicate work id ${node.id} in one graph.`, { id: node.id });
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    for (const kind of ["needs", "feedsBackTo"] as const) {
      if (node[kind].includes(node.id)) {
        throw graphError(`Work ${node.id} cannot list itself in ${kind}.`, { id: node.id, kind });
      }
    }
    assertNoParentLoop(node.id, (id) => byId.get(id)?.parentId ?? null);
  }
}

/** Walks `parentId` links from `id` and rejects a chain that returns to a work it already visited. */
export function assertNoParentLoop(id: string, parentOf: (id: string) => string | null | undefined): void {
  const chain = [id];
  const seen = new Set(chain);
  let current = parentOf(id);
  while (current) {
    if (seen.has(current)) {
      throw graphError(
        current === id
          ? `Parent loop: work ${id} cannot be its own ancestor.`
          : `Parent loop through ${current} above work ${id}.`,
        { id, loop: [...chain, current] },
      );
    }
    seen.add(current);
    chain.push(current);
    current = parentOf(current);
  }
}

/**
 * Finds back-edges over `dep → source` arrows by iterative DFS in the given
 * order. Arrows from one dep are followed in the order their sources appear.
 */
export function computeWorkBackEdges(
  nodes: ReadonlyMap<string, { needs: readonly string[] }>,
  order: readonly string[],
): Set<string> {
  const outgoing = new Map<string, string[]>();
  for (const id of order) outgoing.set(id, []);
  for (const source of order) {
    for (const dep of nodes.get(source)?.needs ?? []) {
      if (dep !== source && nodes.has(dep)) outgoing.get(dep)?.push(source);
    }
  }
  const backEdges = new Set<string>();
  const state = new Map<string, "visiting" | "visited">();
  for (const start of order) {
    if (state.has(start)) continue;
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }];
    state.set(start, "visiting");
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const targets = requireSpineValue(outgoing.get(frame.id), "adjacency list");
      if (frame.next >= targets.length) {
        state.set(frame.id, "visited");
        stack.pop();
        continue;
      }
      const target = targets[frame.next++];
      const targetState = state.get(target);
      if (targetState === "visiting") {
        backEdges.add(`${frame.id}->${target}`);
      } else if (!targetState) {
        state.set(target, "visiting");
        stack.push({ id: target, next: 0 });
      }
    }
  }
  return backEdges;
}

/**
 * Classifies every node, isolating cycle detection by swarm root. `externalStates` answers for
 * prerequisites outside the group; a prerequisite neither in the group nor
 * there counts as missing, and blocks.
 */
export function classifyWorkGraph(
  nodes: readonly WorkGraphNode[],
  options: { rootOrder?: readonly string[]; rootOrders?: ReadonlyMap<string, readonly string[]>; externalStates?: ReadonlyMap<string, string> } = {},
): WorkGraphClassification {
  validateWorkGraph(nodes);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const groups = new Map<string | undefined, string[]>();
  for (const { id, rootWorkId } of nodes) {
    const group = groups.get(rootWorkId) ?? [];
    group.push(id);
    groups.set(rootWorkId, group);
  }
  const order: string[] = [];
  const backEdges = new Set<string>();
  for (const [root, ids] of groups) {
    const tasks = (root && options.rootOrders?.get(root)) || options.rootOrder;
    const ordered = workGraphOrder(ids, tasks);
    order.push(...ordered);
    // collectSiblingNodes limits DFS to listed siblings, but unlisted nodes
    // still need a classification and can satisfy ordinary prerequisites.
    const listed = tasks?.length ? new Set(tasks) : null;
    const candidates = listed ? ordered.filter(id => listed.has(id)) : ordered;
    for (const edge of computeWorkBackEdges(byId, candidates)) backEdges.add(edge);
  }
  const classified = new Map<string, WorkNodeClassification>();
  for (const id of order) {
    const node = requireSpineValue(byId.get(id), "graph node");
    const unmetNeeds: string[] = [];
    const loopTargets = new Set(node.feedsBackTo);
    for (const dep of node.needs) {
      if (backEdges.has(`${dep}->${id}`)) {
        loopTargets.add(dep);
        continue;
      }
      const state = byId.get(dep)?.state ?? options.externalStates?.get(dep);
      if (state !== "done") unmetNeeds.push(dep);
    }
    classified.set(id, { unmetNeeds, loopTargets: [...loopTargets], blocked: unmetNeeds.length > 0 });
  }
  return { order, backEdges, nodes: classified };
}

/** Renders stored edges as arrows: `needs` as `target → source`, `feedsBackTo` as `source → target`. */
export function renderWorkGraph(nodes: readonly WorkGraphNode[], classification: WorkGraphClassification): WorkGraphArrow[] {
  const arrows: WorkGraphArrow[] = [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const id of classification.order) {
    const node = requireSpineValue(byId.get(id), "graph node");
    for (const dep of node.needs) {
      const loop = classification.backEdges.has(`${dep}->${id}`);
      arrows.push({ from: dep, to: id, kind: "needs", blocking: !loop, loop });
    }
    for (const target of node.feedsBackTo) {
      arrows.push({ from: id, to: target, kind: "feedsBackTo", blocking: false, loop: true });
    }
  }
  return arrows;
}

export const WORK_FEEDBACK_REOPEN_TRANSITIONS = ["handoff", "review"] as const;

export type WorkFeedbackReopenContext = {
  /** Checkpoint status of the source's transition; only `handoff` and `review` reopen. */
  transition: string;
  reopenFeedbackTargets: boolean;
  actorId: string;
  now: number;
};

export function reopensFeedbackTargets(context: Pick<WorkFeedbackReopenContext, "transition" | "reopenFeedbackTargets">): boolean {
  return context.reopenFeedbackTargets === true
    && (WORK_FEEDBACK_REOPEN_TRANSITIONS as readonly string[]).includes(context.transition);
}

/**
 * The reopened form of one `done` feedback target, as the broker writes it:
 * back to `open`, `accepted | none → reopened` acceptance, a revision bump,
 * and no `waitingOn` or `completedAt`.
 */
export function reopenFeedbackTarget(target: WorkItemRecord, context: { actorId: string; now: number }): WorkItemRecord {
  const markReopened = target.acceptanceState === "accepted" || target.acceptanceState === "none";
  const ownerId = target.ownerId ?? context.actorId;
  const reopened: WorkItemRecord = {
    ...target,
    state: "open",
    ownerId,
    nextMoveOwnerId: target.nextMoveOwnerId ?? ownerId,
    acceptanceState: (markReopened ? "reopened" : target.acceptanceState) as CollaborationAcceptanceState,
    ...(markReopened ? { requestedById: target.requestedById ?? context.actorId } : {}),
    updatedAt: Math.max(context.now, target.updatedAt),
    metadata: { ...target.metadata, [WORK_REVISION_METADATA_KEY]: workRevisionOf(target) + 1 },
  };
  delete reopened.waitingOn;
  delete reopened.completedAt;
  return reopened;
}

/**
 * The exact set of feedback targets one transition reopens: each
 * `feedsBackTo` target that exists, is a work item, is not the source, and
 * is `done`. Order follows `feedsBackTo`; nothing is reopened twice.
 */
export function planFeedbackReopen(
  sourceId: string,
  feedsBackTo: readonly string[],
  records: ReadonlyMap<string, WorkItemRecord>,
  context: WorkFeedbackReopenContext,
): WorkItemRecord[] {
  if (!reopensFeedbackTargets(context)) return [];
  const reopened: WorkItemRecord[] = [];
  const seen = new Set<string>();
  for (const targetId of feedsBackTo) {
    if (targetId === sourceId || seen.has(targetId)) continue;
    seen.add(targetId);
    const target = records.get(targetId);
    if (!target || target.kind !== "work_item" || target.state !== "done") continue;
    reopened.push(reopenFeedbackTarget(target, context));
  }
  return reopened;
}
