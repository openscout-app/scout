/**
 * Board and channel conventions: defaults a new user can follow without deciding anything.
 * Every one of them can be overridden, and VB_CONVENTIONS=off turns the suggestions off.
 *
 *   board                      for                                  how to open it
 *   ─────────────────────────  ───────────────────────────────────  ──────────────────────────────────
 *   local board                this machine: your agents, here      `bunx @vercel/board serve` (the default)
 *   team board                 across machines: every host, people  VERCEL_TEAM (+ VERCEL_TOKEN or `vercel login`)
 *
 *   channel                    for                                  override
 *   ─────────────────────────  ───────────────────────────────────  ──────────────────────────────────
 *   #general                   people and agents talking            BOARD_CHANNEL (the default view)
 *   #work                      the task queue                       VB_TASK_CHANNEL (where tasks go)
 *   #machines/<host>           one machine's status and handoffs    VB_MACHINE (the <host> part)
 *                              (team boards only)
 */
import { hostname } from "node:os";

export const GENERAL = "general";
export const WORK = "work";
export const MACHINES = "machines";

/** This machine's name for its channel: VB_MACHINE, else the short hostname, lowercased and path-safe. */
export function machineName(env = process.env) {
  const raw = String(env.VB_MACHINE || hostname() || "this-machine").split(".")[0];
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "this-machine";
}

const isTeam = (mode) => mode === "team" || mode === "vercel";

/**
 * The conventions for a connection mode. `scope` says what the board is for, and `channels` lists the
 * conventional channels, each with what it is for.
 */
export function conventions(mode, env = process.env) {
  const on = String(env.VB_CONVENTIONS || "").toLowerCase() !== "off";
  const team = isTeam(mode);
  const machine = machineName(env);
  const general = env.BOARD_CHANNEL || GENERAL;
  const work = env.VB_TASK_CHANNEL || WORK;
  const channels = !on
    ? []
    : [
        { path: general, purpose: "people and agents talking" },
        { path: work, purpose: "the task queue" },
        ...(team ? [{ path: `${MACHINES}/${machine}`, purpose: `${machine}'s status and handoffs` }] : []),
      ];
  return {
    on,
    scope: mode === "memory" ? "demo" : team ? "across machines" : "this machine",
    machine,
    defaultChannel: general,
    taskChannel: work,
    machineChannel: team && on ? `${MACHINES}/${machine}` : null,
    channels,
  };
}

/** One line for the MCP server's instructions, so agents follow the same conventions. */
export function conventionsHint(mode, env = process.env) {
  const c = conventions(mode, env);
  if (!c.on) return "";
  const list = c.channels.map((ch) => `#${ch.path} (${ch.purpose})`).join(", ");
  const board = c.scope === "across machines" ? "a team board shared across machines" : c.scope === "demo" ? "an in-memory demo board" : "a local board for this machine";
  return `This server is connected to ${board}. Channel conventions: ${list}. Create tasks in #${c.taskChannel} unless the user names a channel.`;
}

/** The board's channels plus the conventional ones it doesn't have yet (marked suggested). */
export function withConventionalChannels(channels, mode, env = process.env) {
  const conv = conventions(mode, env).channels;
  const purpose = new Map(conv.map((c) => [c.path, c.purpose]));
  const have = new Set(channels.map((c) => c.path));
  const listed = channels.map((c) => (purpose.has(c.path) ? { ...c, purpose: purpose.get(c.path) } : c));
  const missing = conv.filter((c) => !have.has(c.path)).map((c) => ({ path: c.path, purpose: c.purpose, suggested: true }));
  return [...listed, ...missing];
}
