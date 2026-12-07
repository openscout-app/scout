/**
 * Tasks and claim leases on top of @vercel/board, with claims that survive a restart.
 *
 * Every SDK call goes through adapter.taskApi (1:1 with `team.tasks.*`). This module adds:
 *   - a local claim store (lib/claim-store.mjs): a claim's { epoch, token, until } is written to disk
 *     the moment the board answers it, so renew / release / block / complete / fail work with only a
 *     task ID, from this process or the next one
 *   - fencing errors with a shape an agent can act on: when the board answers 409 `claim_lost`,
 *     the local entry is marked lost and the call fails with
 *       { code: "claim_lost", taskId, epoch, currentEpoch, holder, state, message, hint }
 *   - an optional heartbeat (VB_AUTO_RENEW=1, VB_AUTO_RENEW_MS) for claims this process holds
 *
 * Leases: the SDK takes seconds. Tools accept `lease` (seconds or "15m"), `ttl` (same), or
 * `leaseMs` (milliseconds). The board clamps to its own limits (the local board: 30s to 1h).
 */
import { duration } from "@vercel/board";
import { createClaimStore, createHeartbeat } from "./claim-store.mjs";

export class TaskError extends Error {
  /** @param {{ code: string, message: string, [k: string]: unknown }} info */
  constructor(info) {
    super(info.message);
    this.name = "TaskError";
    this.code = info.code;
    this.status = info.status;
    this.hint = info.hint;
    this.info = info;
  }
}

const firstLine = (s) => String(s || "").split("\n").find((l) => l.trim()) || "";

/** A task root (MessageView) -> what tools answer: never a token. */
export function summarizeTaskMessage(m, extra = {}) {
  if (!m) return null;
  const t = m.task || {};
  const labels = Object.fromEntries(Object.entries(m.labels || {}).filter(([k]) => !k.startsWith("board.")));
  return {
    id: String(m.id),
    channel: m.channel || null,
    title: firstLine(m.text),
    text: m.text || "",
    state: t.state || null,
    epoch: t.epoch ?? 0,
    holder: t.claim?.actor || null,
    until: t.claim?.until || null,
    owner: t.owner || null,
    by: t.by || null,
    for: t.for || null,
    needs: t.needs || [],
    blocked: t.blocked || null,
    result: t.result ?? null,
    reason: t.reason ?? null,
    labels,
    createdAt: m.createdAt || null,
    ...extra,
  };
}

/** `lease` / `ttl` (seconds or a duration string) or `leaseMs` -> whole seconds, or undefined for the board's default. */
export function leaseSeconds(args = {}) {
  if (args.leaseMs != null && args.leaseMs !== "") return Math.max(1, Math.ceil(Number(args.leaseMs) / 1000));
  for (const v of [args.lease, args.ttl]) {
    if (v == null || v === "") continue;
    if (typeof v === "number" || /^\d+$/.test(String(v))) return Math.max(1, Math.round(Number(v)));
    return Math.max(1, Math.round(duration(String(v)) / 1000));
  }
  return undefined;
}

/** `{ step: "fix" }`, `"step=fix"`, or `["step=fix", "priority=high"]` -> `{ step: "fix", ... }`. */
export function labelObject(label) {
  if (!label) return undefined;
  if (typeof label === "object" && !Array.isArray(label)) return Object.keys(label).length ? Object.fromEntries(Object.entries(label).map(([k, v]) => [k, String(v)])) : undefined;
  const out = {};
  for (const pair of Array.isArray(label) ? label : String(label).split(",")) {
    const [k, ...v] = String(pair).split("=");
    if (k.trim()) out[k.trim()] = v.join("=").trim();
  }
  return Object.keys(out).length ? out : undefined;
}

const required = (v, name) => {
  if (v === undefined || v === null || String(v).trim() === "") throw new TaskError({ code: "invalid_request", message: `${name} is required` });
  return String(v).trim();
};

/**
 * @param {object} opts
 * @param {import('./adapter.mjs').BoardAdapter} opts.adapter
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {ReturnType<typeof createClaimStore>} [opts.store]
 * @param {() => number} [opts.now]
 */
export function createTaskService({ adapter: vb, env = process.env, store, now = Date.now } = {}) {
  const claims = store || createClaimStore({ env, now });
  const actor = vb.profile || "";
  const api = () => {
    if (!vb.taskApi) throw new TaskError({ code: "not_supported", message: "This board adapter has no taskApi: tasks need @vercel/board's tasks API" });
    return vb.taskApi;
  };
  const autoRenew = env.VB_AUTO_RENEW === "1";
  const heartbeat = autoRenew
    ? createHeartbeat({
        store: claims,
        intervalMs: Math.max(1000, Number(env.VB_AUTO_RENEW_MS) || 30_000),
        now,
        renew: (e) => renewEntry(e),
        onEvent: (ev) => env.VB_DEBUG === "1" && process.stderr.write(`vb heartbeat ${JSON.stringify(ev)}\n`),
      })
    : null;

  const boardKeys = new Map(); // boardId -> adapter board key, for the heartbeat
  async function ctx(args) {
    if (args.__board && boardKeys.has(args.__board)) return { boardKey: boardKeys.get(args.__board), board: args.__board };
    const boardKey = await vb.resolveBoard(args.board);
    const board = vb.boardId(boardKey);
    boardKeys.set(board, boardKey);
    return { boardKey, board };
  }
  const ref = (c, taskId) => ({ board: c.board, taskId: String(taskId), actor });

  /** A board error -> TaskError; `claim_lost` is enriched with who holds the task now. */
  async function boardError(e, c, taskId, used) {
    if (e instanceof TaskError) return e;
    const code = e?.code || "board_error";
    if (code === "claim_lost" || code === "claim_not_held") {
      const root = await api().get(c.boardKey, taskId).catch(() => null);
      const t = root?.task || {};
      const info = {
        code: "claim_lost",
        taskId: String(taskId),
        epoch: used?.epoch ?? null,
        currentEpoch: t.epoch ?? null,
        holder: t.claim?.actor || null,
        state: t.state || null,
        message: `Lost the claim on task #${taskId}${used?.epoch != null ? ` (epoch ${used.epoch})` : ""}: its lease ran out or the task moved on${t.claim?.actor ? `; ${t.claim.actor} holds it at epoch ${t.epoch}` : t.state ? `; it is ${t.state} now` : ""}.`,
        hint: e?.message || "claim it again",
        status: 409,
      };
      // Forget the persisted claim only when it is the one the board refused (not a caller's own epoch/token).
      if (!used?.saved || (used.token === used.saved.token && used.epoch === used.saved.epoch)) {
        claims.markLost(ref(c, taskId), { epoch: info.epoch, currentEpoch: info.currentEpoch, holder: info.holder, state: info.state });
        heartbeat?.untrack(ref(c, taskId));
      }
      return new TaskError(info);
    }
    return new TaskError({ code, status: e?.status, message: e?.message || String(e), hint: e?.hint, taskId: taskId != null ? String(taskId) : undefined });
  }

  /** epoch + token: the caller's, else the persisted claim. */
  function credentials(c, args) {
    const taskId = required(args.taskId, "taskId");
    const saved = claims.get(ref(c, taskId));
    const epoch = args.epoch != null && args.epoch !== "" ? Number(args.epoch) : saved?.epoch;
    const token = args.token || saved?.token;
    if (!token || !Number.isFinite(epoch)) {
      throw new TaskError({
        code: "claim_not_held",
        taskId,
        message: `No claim on task #${taskId} is held here${actor ? ` as ${actor}` : ""} (looked in ${claims.path}).`,
        hint: "Claim it first (vb_task_claim), or pass epoch and token.",
        status: 409,
      });
    }
    return { taskId, epoch, token, saved };
  }

  const leaseOut = (c, entry) =>
    entry && {
      epoch: entry.epoch,
      until: entry.until,
      remainingMs: entry.remainingMs,
      lease: entry.lease,
      actor: entry.actor || null,
      persisted: claims.path,
      autoRenew: Boolean(heartbeat),
    };

  async function persistClaim(c, claimed, lease) {
    const entry = claims.put({ board: c.board, taskId: claimed.task.id, channel: claimed.task.channel, epoch: claimed.epoch, token: claimed.token, until: claimed.until, lease: lease ?? null, actor });
    heartbeat?.track(ref(c, claimed.task.id));
    return entry;
  }

  /* ── reads ─────────────────────────────────────────────────────────── */

  async function list(args = {}) {
    const c = await ctx(args);
    const q = {};
    if (args.channel) q.channel = String(args.channel).replace(/^#/, "");
    const state = args.ready ? "ready" : args.state || args.status;
    if (state) q.state = state;
    const label = labelObject(args.label);
    if (label) q.label = label;
    if (args.for || args.assignee) q.for = args.for || args.assignee;
    for (const k of ["by", "owner", "needs", "after"]) if (args[k]) q[k] = String(args[k]);
    if (args.limit) q.limit = Math.max(1, Math.min(200, Number(args.limit)));
    try {
      const page = await api().list(c.boardKey, q);
      const held = new Map(claims.list({ board: c.board, actor }).map((e) => [e.taskId, e]));
      const tasks = (page.tasks || []).map((s) => summarizeTaskMessage(s.message, { replies: s.replies ?? 0, mine: held.has(String(s.message.id)) && !held.get(String(s.message.id)).lost }));
      return { op: "list", query: q, tasks, cursor: page.cursor || null };
    } catch (e) {
      throw await boardError(e, c);
    }
  }

  async function get(args = {}) {
    const c = await ctx(args);
    const taskId = required(args.taskId, "taskId");
    const root = await api().get(c.boardKey, taskId);
    if (!root) throw new TaskError({ code: "message_not_found", taskId, status: 404, message: `Task #${taskId} not found` });
    return { op: "get", taskId, task: summarizeTaskMessage(root), lease: leaseOut(c, claims.get(ref(c, taskId))) };
  }

  /* ── create / claim ────────────────────────────────────────────────── */

  async function create(args = {}) {
    const c = await ctx(args);
    const channel = required(args.channel, "channel").replace(/^#/, "");
    const title = String(args.title || "").trim();
    const body = String(args.body || args.text || "").trim();
    const text = [title, body].filter(Boolean).join("\n\n");
    if (!text) throw new TaskError({ code: "invalid_request", message: "title (or text) is required" });
    const labels = { ...(labelObject(args.labels) || {}) };
    for (const [k, v] of Object.entries(args.metadata || {})) labels[`meta.${k}`] = typeof v === "string" ? v : JSON.stringify(v);
    const input = { text };
    if (Object.keys(labels).length) input.labels = labels;
    if (args.needs?.length) input.needs = args.needs.map(String);
    if (args.for) input.for = String(args.for);
    const lease = leaseSeconds(args);
    if (args.claim) {
      input.claim = true;
      if (lease) input.lease = lease;
    }
    try {
      const out = await api().create(c.boardKey, channel, input);
      const entry = out.claim ? await persistClaim(c, { ...out.claim, task: out.claim.task || out.task }, lease) : null;
      return { op: "create", taskId: String(out.task.id), task: summarizeTaskMessage(out.task), lease: leaseOut(c, entry) };
    } catch (e) {
      throw await boardError(e, c);
    }
  }

  async function claim(args = {}) {
    const c = await ctx(args);
    const lease = leaseSeconds(args);
    let claimed;
    try {
      if (args.taskId && !args.ready) {
        claimed = await api().claim(c.boardKey, String(args.taskId), lease ? { lease } : undefined);
      } else {
        const channel = required(args.channel, "channel (with ready: true)").replace(/^#/, "");
        const q = { channel };
        const label = labelObject(args.label);
        if (label) q.label = label;
        if (args.from) q.from = [].concat(args.from).map(String);
        if (args.wait) q.wait = Math.min(300, Number(args.wait));
        if (lease) q.lease = lease;
        claimed = await api().claim(c.boardKey, q);
        if (!claimed) return { op: "claim", taskId: null, task: null, lease: null, nothingReady: true };
      }
    } catch (e) {
      throw await boardError(e, c, args.taskId);
    }
    const entry = await persistClaim(c, claimed, lease);
    return { op: "claim", taskId: String(claimed.task.id), task: summarizeTaskMessage(claimed.task), lease: leaseOut(c, entry) };
  }

  /* ── lease-scoped writes (fenced) ──────────────────────────────────── */

  async function renewEntry(entry) {
    return renew({ taskId: entry.taskId, __board: entry.board });
  }

  async function renew(args = {}) {
    const c = await ctx(args);
    const cred = credentials(c, args);
    const lease = leaseSeconds(args) ?? cred.saved?.lease ?? undefined;
    let next;
    try {
      next = await (await api().held(c.boardKey, cred.taskId, { epoch: cred.epoch, token: cred.token })).renew(lease ?? undefined);
    } catch (e) {
      throw await boardError(e, c, cred.taskId, cred);
    }
    // A renew answers the claim with its new `until`; the epoch and token stay.
    const entry = claims.put({ board: c.board, taskId: cred.taskId, channel: next.task?.channel || cred.saved?.channel, epoch: next.epoch ?? cred.epoch, token: next.token || cred.token, until: next.until, lease: lease ?? null, actor });
    heartbeat?.track(ref(c, cred.taskId));
    return { op: "renew", taskId: cred.taskId, task: summarizeTaskMessage(next.task), lease: leaseOut(c, entry) };
  }

  /** A write that ends the claim: run it held, then forget the claim. */
  async function settle(op, args, run) {
    const c = await ctx(args);
    const cred = credentials(c, args);
    let root;
    try {
      root = await run(await api().held(c.boardKey, cred.taskId, { epoch: cred.epoch, token: cred.token }), c, cred);
    } catch (e) {
      throw await boardError(e, c, cred.taskId, cred);
    }
    claims.remove(ref(c, cred.taskId));
    heartbeat?.untrack(ref(c, cred.taskId));
    return { op, taskId: cred.taskId, task: summarizeTaskMessage(root), lease: null, released: true, epoch: cred.epoch };
  }

  const release = (args = {}) =>
    settle("release", args, async (held, c, cred) => {
      const root = await held.release();
      // The SDK's release takes no reason: log it in the task's thread.
      if (args.reason) await vb.reply(c.boardKey, { messageId: cred.taskId, text: `released: ${String(args.reason).trim()}` }).catch(() => {});
      return root;
    });
  const complete = (args = {}) => settle("complete", args, (held) => held.complete(args.result != null && args.result !== "" ? String(args.result) : undefined));
  const fail = (args = {}) => settle("fail", args, (held) => held.fail(required(args.reason, "reason")));

  /**
   * block: with a claim (yours, persisted, or passed) it ends the claim, as held.block does. With
   * none, the owner holds a task no one has claimed (tasks.block).
   */
  async function block(args = {}) {
    const reason = required(args.reason, "reason");
    const kind = args.kind ? String(args.kind) : undefined;
    const c = await ctx(args);
    const taskId = required(args.taskId, "taskId");
    const saved = claims.get(ref(c, taskId));
    if (args.token || (saved && !saved.lost)) return settle("block", args, (held) => held.block(reason, kind ? { kind } : undefined));
    try {
      const root = await api().block(c.boardKey, taskId, reason, kind ? { kind } : undefined);
      return { op: "block", taskId, task: summarizeTaskMessage(root), lease: null };
    } catch (e) {
      throw await boardError(e, c, taskId);
    }
  }

  /* ── owner writes ──────────────────────────────────────────────────── */

  async function owner(op, args, run) {
    const c = await ctx(args);
    const taskId = required(args.taskId, "taskId");
    try {
      const root = await run(c.boardKey, taskId);
      if (op === "cancel") {
        claims.remove(ref(c, taskId));
        heartbeat?.untrack(ref(c, taskId));
      }
      return { op, taskId, task: summarizeTaskMessage(root), lease: leaseOut(c, op === "cancel" ? null : claims.get(ref(c, taskId))) };
    } catch (e) {
      throw await boardError(e, c, taskId);
    }
  }
  const unblock = (args = {}) => owner("unblock", args, (b, id) => api().unblock(b, id));
  const reopen = (args = {}) => owner("reopen", args, (b, id) => api().reopen(b, id));
  const cancel = (args = {}) => owner("cancel", args, (b, id) => api().cancel(b, id, required(args.reason, "reason")));
  const needs = (args = {}) => {
    if (!Array.isArray(args.needs)) throw new TaskError({ code: "invalid_request", message: "needs is an array of task IDs ([] waits for nothing)" });
    return owner("needs", args, (b, id) => api().needs(b, id, args.needs.map(String)));
  };
  const assign = (args = {}) => owner("assign", args, (b, id) => api().assign(b, id, args.for ? String(args.for) : null));

  /** Claims held here, without tokens. */
  async function held(args = {}) {
    const c = await ctx(args);
    return { op: "claims", claims: claims.list({ board: c.board, actor, includeEnded: args.all === true }), file: claims.path };
  }

  return {
    store: claims,
    heartbeat,
    actor,
    list,
    get,
    create,
    claim,
    renew,
    release,
    block,
    unblock,
    complete,
    fail,
    cancel,
    needs,
    reopen,
    assign,
    held,
    /**
     * For views: the claims this server holds on a board, without tokens. A lapsed lease stays
     * (expired: true) until the board says it's lost, so the view can still offer the write and
     * show the board's own claim_lost answer.
     */
    viewClaims: (boardKey) => claims.list({ board: vb.boardId(boardKey), actor }).filter((e) => !e.lost),
    close() {
      heartbeat?.stop();
    },
  };
}
