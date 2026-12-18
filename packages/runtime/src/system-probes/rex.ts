import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { RuntimeEnv } from "../portable-types.js";
import { resolveExecutableFromSearch } from "../tool-resolution.js";
import { execProbeFile, ProbeCommandError } from "./exec.js";
import { defineProbe, type ProbeCtx, type ProbeSnapshot } from "./registry.js";
import { parseTailscaleStatusJson, type TailscaleStatusJson } from "./tailscale-status.js";

/**
 * Rex (Superlogical's terminal and multiplexer) on this host, read through
 * its own CLI. Scout only observes Rex: every call passes `--autostart=false`,
 * so reading status never starts a Rex server, and nothing here changes Rex's
 * settings, its Tailscale exposure, or its pairing.
 */

const REX_TTL_MS = 15_000;
const REX_TIMEOUT_MS = 4_000;
/** Rex's own per-connection limit, kept under the probe's budget. */
const REX_CLI_TIMEOUT = "2s";

/** Where Rex.app puts its CLI, and the server it keeps up to date on its own. */
function rexAppDirectories(env: RuntimeEnv): string[] {
  if (process.platform !== "darwin") return [];
  const home = env.HOME?.trim() || homedir();
  return [
    "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS",
    join(home, "Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS"),
    join(home, "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS"),
  ];
}

/**
 * Variables a Rex shell exports for its own session. Inherited from the shell
 * that started Scout, they would point the CLI at that session's server.
 */
const REX_SESSION_ENV_KEYS = ["REX_SERVER", "REX_CLIENT", "REX_SESSION", "REX_BLOCK", "REX_WINDOW", "OSC7577_TOKEN"];

export type RexTailscale = {
  /** Rex's built-in Tailscale node, as Rex reports it: `running`, `off`, ... */
  state: string;
  running: boolean;
  /**
   * `false`: only the Tailscale user who owns Rex's node may attach.
   * `true`: every member of the tailnet may attach.
   */
  allowTailnetMembers: boolean;
  /** Host-local: the Tailscale login that owns Rex's node. */
  loginName: string | null;
  /** Host-local: the tailnet Rex's node is in. */
  tailnetName: string | null;
  /** Host-local: Rex's node name on the tailnet. */
  dnsName: string | null;
  /** The HTTPS address Rex serves on the tailnet, when its certificate is ready. */
  httpsUrl: string | null;
};

export type RexListener = {
  transport: string;
  admission: string | null;
};

/** A client attached to the Rex server now, without its name or address. */
export type RexClient = {
  kind: string;
  platform: string | null;
  transport: string;
  sessions: number;
};

/**
 * Rex's own device pairing (newer Rex servers): each device pairs on its own
 * through Rex's relays and can be removed in Rex. Absent on a server that
 * cannot pair devices.
 */
export type RexPairing = {
  state: string;
  devices: number;
};

export type RexServerStatus = {
  version: string | null;
  apiRevision: number | null;
  sessions: number;
  tailscale: RexTailscale | null;
  pairing: RexPairing | null;
  listeners: RexListener[];
};

export type RexHostStatus = {
  /** A `rex` CLI was found. */
  installed: boolean;
  /** A Rex server answered on this host. Scout never starts one. */
  running: boolean;
  server: RexServerStatus | null;
  /** Clients attached through anything but this host's own socket. */
  remoteClients: RexClient[];
  /** Devices that can attach through Rex's Tailscale, as this host sees them. */
  tailnetDevices: RexTailnetDevices | null;
};

/**
 * Who Rex lets in over its built-in Tailscale, counted from this host's own
 * Tailscale view. Access rules in the tailnet can narrow it further; this
 * host does not read them.
 */
export type RexTailnetDevices = {
  /** `you`: devices signed in as Rex's owner. `tailnet`: every member's devices. */
  audience: "you" | "tailnet";
  total: number;
  online: number;
};

export type RexReach =
  /** Rex's Tailscale is on: devices on the tailnet can attach without SSH. */
  | { via: "tailnet"; audience: "you" | "tailnet"; devices: number | null; online: number | null }
  /** Only this host's socket, and ssh:// for anyone with an SSH login here. */
  | { via: "local" };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Parse `rex server status --json`. Throws when the shape is not Rex's. */
export function parseRexServerStatus(raw: string): RexServerStatus {
  const root = record(JSON.parse(raw));
  if (!root || (root.rex_version === undefined && root.session_count === undefined)) {
    throw new Error("Not a Rex server status");
  }
  const tailscale = record(root.tailscale);
  const https = record(tailscale?.https);
  const account = record(tailscale?.account);
  const state = text(tailscale?.state);
  const pairing = record(root.pairing);
  const pairingState = text(pairing?.state);
  const listeners = Array.isArray(root.listeners) ? root.listeners : [];
  return {
    version: text(root.rex_version),
    apiRevision: typeof root.api_revision === "number" ? root.api_revision : null,
    sessions: typeof root.session_count === "number" ? root.session_count : 0,
    tailscale: state
      ? {
          state,
          running: state.toLowerCase() === "running",
          allowTailnetMembers: tailscale?.allow_tailnet_members === true,
          loginName: text(account?.login_name),
          tailnetName: text(tailscale?.tailnet_name),
          dnsName: text(tailscale?.dns_name)?.replace(/\.$/, "") ?? null,
          httpsUrl: text(https?.state)?.toLowerCase() === "available" ? text(https?.url) : null,
        }
      : null,
    pairing: pairingState
      ? { state: pairingState, devices: Array.isArray(pairing?.devices) ? pairing.devices.length : 0 }
      : null,
    listeners: listeners.flatMap((entry) => {
      const listener = record(entry);
      const transport = text(listener?.transport);
      return transport ? [{ transport, admission: text(listener?.admission) }] : [];
    }),
  };
}

/** Parse `rex client ls --json` down to clients that did not come in over this host's socket. */
export function parseRexRemoteClients(raw: string): RexClient[] {
  const root = record(JSON.parse(raw));
  const clients = Array.isArray(root?.clients) ? root.clients : [];
  return clients.flatMap((entry) => {
    const client = record(entry);
    const info = record(client?.info);
    const principal = record(client?.principal);
    const transport = text(principal?.transport) ?? "unknown";
    if (transport === "unix" || text(client?.connection_state) !== "connected") return [];
    return [{
      kind: text(info?.kind) ?? "unknown",
      platform: text(info?.platform),
      transport,
      sessions: Array.isArray(client?.session_ids) ? client.session_ids.length : 0,
    }];
  });
}

type TailscaleUsers = Record<string, { LoginName?: string }>;
type TailscaleNode = { UserID?: number | string; DNSName?: string; Online?: boolean };

/**
 * Count the devices Rex's Tailscale admits, from this host's Tailscale status.
 * Null when this host is on another tailnet, or Rex does not say who owns it.
 */
export function countRexTailnetDevices(
  tailscale: RexTailscale,
  status: TailscaleStatusJson,
): RexTailnetDevices | null {
  const raw = status as TailscaleStatusJson & { User?: TailscaleUsers; Self?: TailscaleNode; Peer?: Record<string, TailscaleNode> };
  const hostTailnet = raw.CurrentTailnet?.Name?.trim();
  if (!tailscale.tailnetName || !hostTailnet || hostTailnet !== tailscale.tailnetName) return null;
  if (!tailscale.allowTailnetMembers && !tailscale.loginName) return null;

  const users = raw.User ?? {};
  const rexNode = tailscale.dnsName?.toLowerCase() ?? null;
  const nodes: TailscaleNode[] = [...(raw.Self ? [raw.Self] : []), ...Object.values(raw.Peer ?? {})];
  let total = 0;
  let online = 0;
  for (const node of nodes) {
    // Rex's own node is the server, not a device that reaches it.
    if (rexNode && node.DNSName?.replace(/\.$/, "").toLowerCase() === rexNode) continue;
    if (!tailscale.allowTailnetMembers) {
      const login = node.UserID === undefined ? undefined : users[String(node.UserID)]?.LoginName;
      if (login !== tailscale.loginName) continue;
    }
    total += 1;
    if (node.Online || node === raw.Self) online += 1;
  }
  return { audience: tailscale.allowTailnetMembers ? "tailnet" : "you", total, online };
}

/** How a device reaches this host's Rex server, for the operator to read. */
export function describeRexReach(status: RexHostStatus): RexReach | null {
  if (!status.running || !status.server) return null;
  const tailscale = status.server.tailscale;
  if (!tailscale?.running) return { via: "local" };
  return {
    via: "tailnet",
    audience: tailscale.allowTailnetMembers ? "tailnet" : "you",
    devices: status.tailnetDevices?.total ?? null,
    online: status.tailnetDevices?.online ?? null,
  };
}

/** `OPENSCOUT_REX_BIN`, then `rex` on PATH, then the CLI Rex.app installs. */
export function resolveRexBinary(env: RuntimeEnv = process.env): string | null {
  return resolveExecutableFromSearch({
    names: ["rex"],
    envKeys: ["OPENSCOUT_REX_BIN"],
    extraDirectories: rexAppDirectories(env),
    env,
  })?.path ?? null;
}

/** The environment Scout runs `rex` with: this host's server, not an inherited session's. */
export function localRexEnvironment(env: RuntimeEnv = process.env): NodeJS.ProcessEnv {
  const local = { ...env } as NodeJS.ProcessEnv;
  for (const key of REX_SESSION_ENV_KEYS) delete local[key];
  return local;
}

/** The read-only argv Scout runs. Rex must never be started by a status read. */
export function rexStatusArgs(): string[] {
  return ["server", "status", "--json", "--autostart=false", "--timeout", REX_CLI_TIMEOUT];
}

export function rexClientListArgs(): string[] {
  return ["client", "ls", "--json", "--autostart=false", "--timeout", REX_CLI_TIMEOUT];
}

const NOT_INSTALLED: RexHostStatus = {
  installed: false,
  running: false,
  server: null,
  remoteClients: [],
  tailnetDevices: null,
};

function isMissingBinary(error: unknown): boolean {
  return error instanceof ProbeCommandError && (error.code === "ENOENT" || error.code === "EACCES");
}

async function readTailscaleStatusForRex(ctx: ProbeCtx, env: RuntimeEnv): Promise<TailscaleStatusJson | null> {
  try {
    const fixture = env.OPENSCOUT_TAILSCALE_STATUS_JSON;
    if (fixture) return parseTailscaleStatusJson(await readFile(fixture, "utf8"));
    const { stdout } = await execProbeFile(ctx, env.OPENSCOUT_TAILSCALE_BIN ?? "tailscale", ["status", "--json"], {
      maxStdoutBytes: 4 * 1024 * 1024,
      maxStderrBytes: 64 * 1024,
    });
    return parseTailscaleStatusJson(stdout);
  } catch {
    return null;
  }
}

/** Read Rex on this host once. Used by the probe below; tests call it directly. */
export async function readRexHostStatusLocal(
  ctx: ProbeCtx,
  env: RuntimeEnv = process.env,
  bin: string | null = resolveRexBinary(env),
): Promise<RexHostStatus> {
  if (!bin) return NOT_INSTALLED;
  const rexEnv = localRexEnvironment(env);
  const limits = { env: rexEnv, maxStdoutBytes: 256 * 1024, maxStderrBytes: 64 * 1024 };
  let raw: string;
  try {
    raw = (await execProbeFile(ctx, bin, rexStatusArgs(), limits)).stdout;
  } catch (error) {
    if (isMissingBinary(error)) return NOT_INSTALLED;
    // Rex answers with a non-zero exit when no server is running and it was
    // told not to start one. That is a state, not a failure.
    if (error instanceof ProbeCommandError && error.code === "exit") {
      return { ...NOT_INSTALLED, installed: true };
    }
    throw error;
  }
  const server = parseRexServerStatus(raw);
  let remoteClients: RexClient[] = [];
  try {
    remoteClients = parseRexRemoteClients((await execProbeFile(ctx, bin, rexClientListArgs(), limits)).stdout);
  } catch {
    // The client list only adds detail; the server's status stands without it.
  }
  let tailnetDevices: RexTailnetDevices | null = null;
  if (server.tailscale?.running) {
    const tailscale = await readTailscaleStatusForRex(ctx, env);
    tailnetDevices = tailscale ? countRexTailnetDevices(server.tailscale, tailscale) : null;
  }
  return { installed: true, running: true, server, remoteClients, tailnetDevices };
}

export const rexHostProbe = defineProbe<RexHostStatus>({
  id: "rex.host",
  ttlMs: REX_TTL_MS,
  timeoutMs: REX_TIMEOUT_MS,
  run: (ctx) => readRexHostStatusLocal(ctx),
});

/**
 * Rex on this host, cached for a few seconds. A failed read is cached too, so
 * a host without Rex does not spawn the CLI on every request.
 */
export async function readRexHostStatusSnapshot(options: { maxAgeMs?: number } = {}): Promise<ProbeSnapshot<RexHostStatus>> {
  const cached = rexHostProbe.snapshot();
  const maxAgeMs = options.maxAgeMs ?? REX_TTL_MS;
  if (cached.error && Date.now() - cached.error.at <= maxAgeMs && maxAgeMs > 0) return cached;
  return rexHostProbe.fresh({ maxAgeMs });
}

export async function readRexHostStatus(options: { maxAgeMs?: number } = {}): Promise<RexHostStatus> {
  const snapshot = await readRexHostStatusSnapshot(options);
  return snapshot.value ?? NOT_INSTALLED;
}
