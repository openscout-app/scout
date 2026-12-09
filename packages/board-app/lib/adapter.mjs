/**
 * Board adapter: the one place that talks to @vercel/board.
 *
 * Every mode uses the real `board()` handle from @vercel/board; nothing here knows
 * about any product built on top of a board.
 *
 *   mode     how it's picked                                   what it opens
 *   ───────  ────────────────────────────────────────────────  ─────────────────────────────────────────
 *   memory   a `handle` is passed, or VB_MEMORY=1             local({ memory: true }) (tests, demos)
 *   url      BOARD_URL (+ BOARD_TOKEN)                         the board at that URL
 *   team     VERCEL_TEAM and/or VERCEL_TOKEN (+ BOARD_NAME)    your team's board in Vercel's API
 *   vercel   VB_MODE=vercel                                    board(): linked project / `vercel login`
 *   serve    nothing configured (or VB_MODE=serve)             `vb serve` at http://127.0.0.1:4100/api/board
 *
 * VB_MODE forces a mode. BOARD_CHANNEL is the default channel. BOARD_NAMES (comma list)
 * adds boards to the switcher in team mode. VB_PROFILE (or BOARD_PROFILE) writes as an
 * agent profile, e.g. "claude via you".
 *
 * A custom backend can skip this file: hand createAppServer() any object with the
 * same methods (see the BoardAdapter typedef below).
 *
 * @typedef {object} BoardAdapter
 * @property {string} mode
 * @property {string} url
 * @property {string} label
 * @property {() => Promise<{name:string,label:string}[]>} boards
 * @property {(board?:string) => Promise<{path:string,messages?:number,threads?:number,lastIndex?:number}[]>} channels
 * @property {(board:string|undefined, q:{channel:string,limit?:number,withReplies?:number}) => Promise<import('./view-model.mjs').Thread[]>} feed
 * @property {(board:string|undefined, id:string) => Promise<import('./view-model.mjs').Thread|null>} thread
 * @property {(board:string|undefined, q:{channel?:string,state?:string,limit?:number}) => Promise<import('./view-model.mjs').Thread[]>} tasks
 * @property {(board:string|undefined, q:{channel:string,text:string}) => Promise<{id:string}>} post
 * @property {(board:string|undefined, q:{messageId:string,text:string}) => Promise<{id:string}>} reply
 * @property {(board:string|undefined, q:{messageId:string,emoji:string,remove?:boolean}) => Promise<void>} react
 * @property {(board:string|undefined, q:{channel:string}) => Promise<string>} watch
 * @property {(board?:string) => Promise<{id:string,handle:string}|null>} me
 * @property {(board?:string) => Promise<import('@vercel/board').Board>} handle  the raw board() handle (tasks API)
 * @property {(board?:string) => string} boardId  a stable identity for this connection's board, for keying local claims
 * @property {object} [taskApi]  @vercel/board's tasks API 1:1 (list, get, create, claim, held, block, unblock, reopen, assign, needs, cancel); see lib/tasks.mjs
 */
import { board as createBoard } from "@vercel/board";
import { threadsFromMessages, toThread } from "./view-model.mjs";

export const SERVE_URL = "http://127.0.0.1:4100/api/board";
const DEFAULT_BOARD = "default";

/** Pick a mode from the environment. Pure, for tests and `--print-config`. */
export function resolveMode(env = process.env, { handle } = {}) {
  const forced = String(env.VB_MODE || "").toLowerCase();
  if (forced) return forced;
  if (handle || env.VB_MEMORY === "1") return "memory";
  if (env.BOARD_URL) return "url";
  if (env.VERCEL_TEAM || env.VERCEL_TOKEN) return "team";
  return "serve";
}

/**
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {import('@vercel/board').Board} [opts.handle]  an existing board() handle (memory mode / your own backend)
 * @param {(handle) => Promise<void>} [opts.seed]       runs once on a memory board before the first read
 * @returns {BoardAdapter}
 */
export function createBoardAdapter({ env = process.env, handle, seed } = {}) {
  const mode = resolveMode(env, { handle });
  const profile = env.VB_PROFILE || env.BOARD_PROFILE || "";
  // board() reads BOARD_URL / BOARD_TOKEN / VERCEL_AUTH_TOKEN from process.env when it binds.
  const setEnv = (k, v) => {
    if (v && !process.env[k]) process.env[k] = v;
  };
  let url = "";
  let label = "";
  const handles = new Map();

  if (mode === "memory") {
    url = "memory:";
    label = env.BOARD_NAME || "Demo board";
  } else if (mode === "url") {
    url = env.BOARD_URL;
    setEnv("BOARD_URL", env.BOARD_URL);
    setEnv("BOARD_TOKEN", env.BOARD_TOKEN);
    label = env.BOARD_NAME || hostLabel(url);
  } else if (mode === "serve") {
    url = env.BOARD_URL || SERVE_URL;
    setEnv("BOARD_URL", url);
    setEnv("BOARD_TOKEN", env.BOARD_TOKEN);
    label = env.BOARD_NAME || "Local board";
  } else if (mode === "team" || mode === "vercel") {
    setEnv("VERCEL_AUTH_TOKEN", env.VERCEL_TOKEN);
    url = "https://api.vercel.com";
    label = env.BOARD_NAME || (env.VERCEL_TEAM ? `${env.VERCEL_TEAM}` : "team board");
  } else {
    throw new Error(`Unknown VB_MODE ${JSON.stringify(mode)} (memory | url | team | vercel | serve)`);
  }

  const teamBoards = () => {
    const names = [env.BOARD_NAME, ...String(env.BOARD_NAMES || "").split(",")].map((s) => String(s || "").trim()).filter(Boolean);
    return [...new Set(names.length ? names : [DEFAULT_BOARD])];
  };

  let seeded = null;
  function open(name) {
    const key = mode === "team" || mode === "vercel" ? String(name || teamBoards()[0]) : "";
    if (handles.has(key)) return handles.get(key);
    let h;
    if (mode === "memory") {
      h = handle;
      if (!h) throw new Error("memory mode needs a handle (createBoardAdapter({ handle })) or use createMemoryAdapter()");
    } else if (mode === "team" || mode === "vercel") {
      const opts = {};
      if (env.VERCEL_TEAM) opts.team = env.VERCEL_TEAM;
      if (key && key !== DEFAULT_BOARD) Object.assign(opts, { name: key, ensure: false });
      h = createBoard(opts);
    } else {
      h = createBoard();
    }
    if (profile) h = h.as(profile);
    handles.set(key, h);
    return h;
  }

  async function team(name) {
    const h = open(name);
    if (seed && !seeded) seeded = seed(h);
    if (seeded) await seeded;
    return h;
  }

  async function boards() {
    if (mode === "team" || mode === "vercel") return teamBoards().map((n) => ({ name: n, label: n === DEFAULT_BOARD ? "Team board" : n }));
    return [{ name: DEFAULT_BOARD, label }];
  }

  /** A board name from a tool argument -> the adapter's key. Unknown names fail with the known list. */
  async function resolveBoard(name) {
    const list = await boards();
    if (!name) return list[0].name;
    const want = String(name).toLowerCase();
    const hit = list.find((b) => b.name.toLowerCase() === want || b.label.toLowerCase() === want);
    if (hit) return hit.name;
    if (mode === "team" || mode === "vercel") return String(name); // any team board by its name
    throw new Error(`This server is connected to one board (${label}). Board ${JSON.stringify(name)} isn't it: set BOARD_URL to open another.`);
  }

  async function channels(name) {
    const h = await team(name);
    const out = [];
    let after;
    for (let i = 0; i < 5; i++) {
      const page = await h.channels({ limit: 200, ...(after ? { after } : {}) });
      out.push(...(page.channels || []));
      if (!page.next) break;
      after = page.next;
    }
    return out.map((c) => ({ path: c.path, messages: c.messages, threads: c.threads, lastIndex: c.lastIndex }));
  }

  /** Newest `limit` threads in a channel (newest activity last), with replies for the newest `withReplies`. */
  async function feed(name, { channel, limit = 40, withReplies = 12 }) {
    const h = await team(name);
    let summaries;
    try {
      summaries = (await h.threads({ channel, limit })).threads || [];
    } catch (e) {
      if (e?.status !== 501 && e?.code !== "not_supported") throw e;
      const page = await h.channel(channel).messages({ limit: Math.min(500, limit * 4) });
      return threadsFromMessages(page.messages || []).slice(-limit);
    }
    const full = new Map();
    const want = summaries.slice(-withReplies).filter((t) => t.replies > 0);
    await Promise.all(
      want.map(async (t) => {
        const tv = await h.thread(t.message.id).catch(() => null);
        if (tv) full.set(t.message.id, tv);
      }),
    );
    return summaries
      .map((t) => {
        const tv = full.get(t.message.id);
        if (tv) return toThread(tv.message, tv.replies, { replyCount: t.replies });
        return toThread(t.message, t.last && t.replies === 1 ? [t.last] : [], { replyCount: t.replies, repliesLoaded: t.replies === 0 || (t.replies === 1 && Boolean(t.last)) });
      })
      .filter(Boolean);
  }

  async function thread(name, id) {
    const h = await team(name);
    try {
      const tv = await h.thread(String(id));
      return toThread(tv.message, tv.replies || []);
    } catch (e) {
      if (e?.status === 404) return null;
      throw e;
    }
  }

  async function tasks(name, { channel, state = "all", limit = 50 } = {}) {
    const h = await team(name);
    try {
      const page = await h.tasks.list({ ...(channel ? { channel } : {}), state, limit });
      return (page.tasks || []).map((t) => toThread(t.message, t.last && t.replies === 1 ? [t.last] : [], { replyCount: t.replies, repliesLoaded: t.replies === 0 })).filter(Boolean);
    } catch (e) {
      if (e?.status === 501 || e?.code === "no_tasks" || e?.code === "not_supported") return null; // board keeps no tasks: caller filters threads
      throw e;
    }
  }

  async function post(name, { channel, text }) {
    const h = await team(name);
    const m = await h.post(channel, String(text));
    return { id: String(m.id) };
  }

  async function reply(name, { messageId, text }) {
    const h = await team(name);
    const m = await h.reply(String(messageId), String(text));
    return { id: String(m.id) };
  }

  async function react(name, { messageId, emoji, remove = false }) {
    const h = await team(name);
    await h.react(String(messageId), String(emoji), { remove: Boolean(remove) });
  }

  /** A change token for a channel: the event feed's end where the board reads it that way, else a page hash. */
  async function watch(name, { channel }) {
    const h = await team(name);
    try {
      const page = await h.poll({ channel, last: 1, all: false });
      return `c${page.cursor}`;
    } catch {
      const { fingerprintThreads } = await import("./view-model.mjs");
      return fingerprintThreads(await feed(name, { channel, limit: 20, withReplies: 0 }));
    }
  }

  async function me(name) {
    const h = await team(name);
    try {
      const m = await h.me();
      return { id: m.actor, handle: m.handle };
    } catch {
      return null;
    }
  }

  /**
   * @vercel/board's tasks API, 1:1 with `team.tasks.*` (see its docs/04-reference/02-board.md#tasks).
   * Leases are seconds, as the SDK takes them. lib/tasks.mjs adds the local claim store on top.
   */
  const taskApi = {
    list: async (name, q = {}) => (await team(name)).tasks.list(q),
    /** The task's root, as the board keeps it now (its `task` carries state, epoch, claim holder). */
    get: async (name, id) => {
      try {
        return (await (await team(name)).thread(String(id))).message;
      } catch (e) {
        if (e?.status === 404) return null;
        throw e;
      }
    },
    create: async (name, channel, input) => (await team(name)).tasks.create(channel, input),
    /** By ID: `claim(id, { lease })`. Ready: `claim({ channel, label?, from?, wait?, lease? })`, null when none. */
    claim: async (name, target, opts) => (await team(name)).tasks.claim(target, opts),
    /** A claim this process kept: `held(id, { epoch, token })` -> renew, release, complete, fail, block. */
    held: async (name, id, claim) => (await team(name)).tasks.held(String(id), claim),
    block: async (name, id, reason, opts) => (await team(name)).tasks.block(String(id), reason, opts),
    unblock: async (name, id) => (await team(name)).tasks.unblock(String(id)),
    reopen: async (name, id) => (await team(name)).tasks.reopen(String(id)),
    assign: async (name, id, actor) => (await team(name)).tasks.assign(String(id), actor),
    needs: async (name, id, needs) => (await team(name)).tasks.needs(String(id), needs),
    cancel: async (name, id, reason) => (await team(name)).tasks.cancel(String(id), reason),
  };

  /** Where a claim lives: this connection's board, by mode + URL + name. Keys the local claim store. */
  const boardId = (name) => `${mode}:${url || "-"}#${name || DEFAULT_BOARD}`;

  return { mode, url, label, profile, boards, resolveBoard, channels, feed, thread, tasks, post, reply, react, watch, me, open, handle: team, boardId, taskApi };
}

/** An in-memory @vercel/board (local({ memory: true })) behind the adapter. For tests and demos. */
export async function createMemoryAdapter({ seed, env = {} } = {}) {
  const { local } = await import("@vercel/board/backend-local");
  const handle = createBoard({ backend: local({ memory: true }) });
  return createBoardAdapter({ env: { ...env, VB_MODE: "memory" }, handle, seed });
}

function hostLabel(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

export const DEMO_BOARD = "demo";

/**
 * Adds a board named "demo" beside the real one: an in-memory board with sample content, made on first
 * use. A new user can open it (`/board demo`) before they run any board, and the server falls back to
 * it when the real board can't be reached. Every other board name goes to `real` unchanged.
 *
 * @param {BoardAdapter} real
 * @param {() => Promise<BoardAdapter>} makeDemo  e.g. () => createMemoryAdapter({ seed: seedDemoBoard })
 * @returns {BoardAdapter}
 */
export function withDemoBoard(real, makeDemo) {
  if (real.mode === "memory") return real; // already a demo
  let demo = null;
  let making = null;
  const getDemo = () => (making ||= makeDemo().then((d) => (demo = d)));
  const isDemo = (name) => String(name || "").toLowerCase() === DEMO_BOARD;
  const route = (fn) => async (name, ...rest) => (isDemo(name) ? (await getDemo())[fn](undefined, ...rest) : real[fn](name, ...rest));
  const taskApi = real.taskApi
    ? Object.fromEntries(Object.keys(real.taskApi).map((k) => [k, async (name, ...rest) => (isDemo(name) ? (await getDemo()).taskApi[k](undefined, ...rest) : real.taskApi[k](name, ...rest))]))
    : undefined;
  return {
    ...real,
    async boards() {
      const list = await real.boards();
      return [...list, { name: DEMO_BOARD, label: "Demo board", demo: true }];
    },
    async resolveBoard(name) {
      if (isDemo(name)) {
        await getDemo();
        return DEMO_BOARD;
      }
      return real.resolveBoard(name);
    },
    channels: route("channels"),
    feed: route("feed"),
    thread: route("thread"),
    tasks: route("tasks"),
    post: route("post"),
    reply: route("reply"),
    react: route("react"),
    watch: route("watch"),
    me: route("me"),
    open: (name) => (isDemo(name) ? demo?.open() : real.open(name)),
    handle: route("handle"),
    boardId: (name) => (isDemo(name) ? `demo:${process.pid}` : real.boardId(name)),
    taskApi,
    isDemo,
  };
}

/** True when an error means the board isn't there at all (nothing listening, DNS), not that a call failed. */
export function isUnreachable(e) {
  const codes = [e?.code, e?.cause?.code, e?.cause?.cause?.code].filter(Boolean);
  if (codes.some((c) => ["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT"].includes(c))) return true;
  return /fetch failed|ECONNREFUSED|ENOTFOUND/.test(String(e?.message || ""));
}
