/**
 * Restart-safe local claim leases.
 *
 * A @vercel/board claim answers `{ epoch, token, until }` once, and every write the claim makes
 * (renew, release, complete, fail, block) must carry `epoch` + `token`. The `vb` CLI keeps them in
 * ~/.config/board/claims/; this server keeps its own in one JSON file so an MCP server or agent
 * that restarts can still renew or settle the task with only its ID.
 *
 *   file    VB_CLAIMS_FILE, else $XDG_CONFIG_HOME/vb-board/claims.json, else ~/.config/vb-board/claims.json
 *   perms   directory 0700, file 0600, written atomically (temp file + rename)
 *   key     board + task + actor (the profile the server writes as), as the CLI keys its claims:
 *           a claim taken as `worker-a` is settled as `worker-a`
 *   entry   { board, taskId, channel, epoch, token, until, lease, actor, claimedAt, updatedAt, lost? }
 *
 * Expired and lost entries are kept for `keepMs` (10 minutes by default) so a late write still
 * finds the token, sends it, and gets the board's own `claim_lost` back instead of "no claim".
 * Tokens never leave this module except to the adapter: `list()` returns entries without them.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CLAIMS_VERSION = 1;
const KEEP_MS = 10 * 60 * 1000;

export function defaultClaimsFile(env = process.env) {
  if (env.VB_CLAIMS_FILE) return env.VB_CLAIMS_FILE;
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "vb-board", "claims.json");
}

export const claimKey = ({ board, taskId, actor }) => `${board || "default"}␟${String(taskId)}␟${actor || ""}`;

/**
 * @param {object} [opts]
 * @param {string} [opts.file]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {() => number} [opts.now]
 * @param {number} [opts.keepMs]  how long an expired or lost entry is kept
 */
export function createClaimStore({ file, env = process.env, now = Date.now, keepMs = KEEP_MS } = {}) {
  const path = file || defaultClaimsFile(env);

  function read() {
    let raw;
    try {
      raw = readFileSync(path, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return {};
      throw e;
    }
    try {
      const data = JSON.parse(raw);
      return data && typeof data.claims === "object" && data.claims ? data.claims : {};
    } catch {
      return {}; // a corrupt file is no claims, and the next write replaces it
    }
  }

  function write(claims) {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {}
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ v: CLAIMS_VERSION, claims }, null, 2) + "\n", { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {}
      throw e;
    }
  }

  /** Drop entries that ended (lease out, or lost) more than keepMs ago. */
  function prune(claims) {
    const t = now();
    for (const [k, e] of Object.entries(claims)) {
      const ended = e.lost ? Date.parse(e.lost.at) : Date.parse(e.until);
      if (Number.isFinite(ended) && ended + keepMs < t) delete claims[k];
    }
    return claims;
  }

  /** Read, change, write: the file is re-read for every change so two processes don't clobber each other's tasks. */
  function mutate(fn) {
    const claims = prune(read());
    const out = fn(claims);
    write(claims);
    return out;
  }

  const describe = (e) => {
    if (!e) return null;
    const until = Date.parse(e.until);
    const remainingMs = Number.isFinite(until) ? until - now() : null;
    return { ...e, expired: remainingMs !== null && remainingMs <= 0, remainingMs: remainingMs === null ? null : Math.max(0, remainingMs) };
  };

  return {
    path,

    /** The entry for a task, with `expired` and `remainingMs`; null when none. Expired and lost entries are returned too. */
    get({ board, taskId, actor }) {
      return describe(read()[claimKey({ board, taskId, actor })]);
    },

    /** Store a claim the board answered (claim or renew). */
    put({ board, taskId, channel, epoch, token, until, lease, actor }) {
      if (!taskId || !Number.isFinite(Number(epoch)) || !token) throw new TypeError("put needs taskId, epoch, and token");
      const t = new Date(now()).toISOString();
      return mutate((claims) => {
        const key = claimKey({ board, taskId, actor });
        const prev = claims[key];
        const same = prev && prev.epoch === Number(epoch) && prev.token === token;
        const entry = {
          board: board || "default",
          taskId: String(taskId),
          channel: channel || prev?.channel || null,
          epoch: Number(epoch),
          token: String(token),
          until: new Date(until).toISOString(),
          lease: lease ?? prev?.lease ?? null,
          actor: actor || "",
          claimedAt: same ? prev.claimedAt : t,
          updatedAt: t,
        };
        claims[key] = entry;
        return describe(entry);
      });
    },

    /** A renewal: only the lease end moves. */
    renewed({ board, taskId, actor, until, lease }) {
      return mutate((claims) => {
        const e = claims[claimKey({ board, taskId, actor })];
        if (!e) return null;
        e.until = new Date(until).toISOString();
        if (lease != null) e.lease = lease;
        e.updatedAt = new Date(now()).toISOString();
        delete e.lost;
        return describe(e);
      });
    },

    /** The board said this claim is over. Kept briefly, marked, so a later call can say why. */
    markLost({ board, taskId, actor }, info = {}) {
      return mutate((claims) => {
        const e = claims[claimKey({ board, taskId, actor })];
        if (!e) return null;
        e.lost = { at: new Date(now()).toISOString(), ...info };
        e.updatedAt = e.lost.at;
        return describe(e);
      });
    },

    /** Settled (released, completed, failed, blocked, canceled): forget it. */
    remove({ board, taskId, actor }) {
      return mutate((claims) => {
        const key = claimKey({ board, taskId, actor });
        const had = key in claims;
        delete claims[key];
        return had;
      });
    },

    /** Entries without their tokens: for views, status, and tests. */
    list({ board, actor, includeEnded = true } = {}) {
      return Object.values(read())
        .filter((e) => (board === undefined || e.board === board) && (actor === undefined || e.actor === actor))
        .map((e) => {
          const { token, ...rest } = describe(e);
          return rest;
        })
        .filter((e) => includeEnded || (!e.expired && !e.lost));
    },

    /** Entries with tokens, for the heartbeat. */
    held({ board, actor } = {}) {
      return Object.values(read())
        .filter((e) => !e.lost && (board === undefined || e.board === board) && (actor === undefined || e.actor === actor))
        .map(describe);
    },

    prune() {
      return mutate(() => undefined);
    },
  };
}

/**
 * An optional heartbeat that renews the claims this process holds before their lease ends.
 * `renew(entry)` is the adapter's renew; it resolves the new entry, or rejects with a
 * BoardError (`claim_lost` stops the heartbeat for that task).
 *
 * Enabled with VB_AUTO_RENEW=1. VB_AUTO_RENEW_MS is the tick (default 30s). A claim is renewed when
 * less than max(2 ticks, a third of its lease) is left, as `vb tasks run` renews at a third.
 */
export function createHeartbeat({ store, renew, intervalMs = 30_000, now = Date.now, onEvent = () => {} }) {
  const tracked = new Map(); // key -> { board, taskId, actor }
  let timer = null;
  let running = false;

  async function tick() {
    if (running) return;
    running = true;
    try {
      for (const [key, ref] of [...tracked]) {
        const e = store.get(ref);
        if (!e || e.lost) {
          tracked.delete(key);
          continue;
        }
        const leaseMs = (Number(e.lease) || 900) * 1000;
        const margin = Math.max(2 * intervalMs, leaseMs / 3);
        if (Date.parse(e.until) - now() > margin) continue;
        try {
          const next = await renew(e);
          onEvent({ type: "renewed", taskId: e.taskId, until: next?.until });
        } catch (err) {
          const code = err?.code || err?.error?.code;
          if (code === "claim_lost" || code === "claim_not_held") {
            tracked.delete(key);
            onEvent({ type: "lost", taskId: e.taskId });
          } else onEvent({ type: "error", taskId: e.taskId, error: err?.message || String(err) });
        }
      }
    } finally {
      running = false;
      if (!tracked.size) stop();
    }
  }

  function start() {
    if (timer || !tracked.size) return;
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    track(ref) {
      tracked.set(claimKey(ref), { board: ref.board, taskId: String(ref.taskId), actor: ref.actor || "" });
      start();
    },
    untrack(ref) {
      tracked.delete(claimKey(ref));
      if (!tracked.size) stop();
    },
    tick,
    stop() {
      tracked.clear();
      stop();
    },
    get size() {
      return tracked.size;
    },
    get running() {
      return Boolean(timer);
    },
  };
}
