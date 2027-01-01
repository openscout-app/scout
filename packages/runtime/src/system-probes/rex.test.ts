import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ProbeCtx } from "./registry.js";
import {
  countRexTailnetDevices,
  describeRexReach,
  parseRexRemoteClients,
  parseRexServerStatus,
  readRexHostStatusLocal,
  localRexEnvironment,
  resolveRexBinary,
  rexClientListArgs,
  rexStatusArgs,
  type RexHostStatus,
} from "./rex.js";
import type { TailscaleStatusJson } from "./tailscale-status.js";

const STATUS = {
  endpoint: "unix:///home/you/rex/server.sock",
  pid: 914,
  rex_version: "1.0.1",
  api_revision: 31,
  session_count: 3,
  tailscale: {
    state: "running",
    dns_name: "rex-host.example.ts.net.",
    account: { login_name: "you@example.com" },
    tailnet_name: "example.com",
    allow_tailnet_members: false,
    https: { state: "available", url: "https://rex-host.example.ts.net" },
  },
  listeners: [{ endpoint: "unix:///home/you/rex/server.sock", transport: "unix", admission: "peer_credentials", primary: true }],
};

const CLIENTS = {
  clients: [
    {
      client_id: "a",
      info: { kind: "app", platform: "macos", name: "laptop", version: "1.0.0" },
      principal: { kind: "tailscale", transport: "tailscale", login_name: "you@example.com", node: "laptop" },
      connection_state: "connected",
      session_ids: ["session:1", "session:2"],
    },
    {
      client_id: "b",
      info: { kind: "cli", platform: "macos" },
      principal: { kind: "peer", transport: "unix", uid: 501 },
      connection_state: "connected",
    },
  ],
};

const TAILNET: TailscaleStatusJson & Record<string, unknown> = {
  BackendState: "Running",
  CurrentTailnet: { Name: "example.com", MagicDNSSuffix: "example.ts.net" },
  User: { "1": { LoginName: "you@example.com" }, "2": { LoginName: "friend@example.com" } },
  Self: { ID: "self", DNSName: "host.example.ts.net.", Online: true, UserID: 1 } as never,
  Peer: {
    k1: { ID: "p1", DNSName: "phone.example.ts.net.", Online: true, UserID: 1 },
    k2: { ID: "p2", DNSName: "server.example.ts.net.", Online: false, UserID: 1 },
    k3: { ID: "p3", DNSName: "rex-host.example.ts.net.", Online: true, UserID: 1 },
    k4: { ID: "p4", DNSName: "friend.example.ts.net.", Online: true, UserID: 2 },
  } as never,
};

describe("Rex status parsing", () => {
  test("reads version, sessions, Tailscale exposure and listeners", () => {
    expect(parseRexServerStatus(JSON.stringify(STATUS))).toEqual({
      version: "1.0.1",
      apiRevision: 31,
      sessions: 3,
      tailscale: {
        state: "running",
        running: true,
        allowTailnetMembers: false,
        loginName: "you@example.com",
        tailnetName: "example.com",
        dnsName: "rex-host.example.ts.net",
        httpsUrl: "https://rex-host.example.ts.net",
      },
      pairing: null,
      listeners: [{ transport: "unix", admission: "peer_credentials" }],
    });
  });

  test("counts devices paired through Rex itself when the server can pair", () => {
    const paired = { ...STATUS, pairing: { state: "on", devices: [{ id: "d1" }, { id: "d2" }] } };
    expect(parseRexServerStatus(JSON.stringify(paired)).pairing).toEqual({ state: "on", devices: 2 });
  });

  test("has no HTTPS address until Rex's certificate is ready, and no Tailscale when it is off", () => {
    const pending = { ...STATUS, tailscale: { ...STATUS.tailscale, https: { state: "waiting", url: "https://x" } } };
    expect(parseRexServerStatus(JSON.stringify(pending)).tailscale?.httpsUrl).toBeNull();
    const { tailscale: _omitted, ...withoutTailscale } = STATUS;
    expect(parseRexServerStatus(JSON.stringify(withoutTailscale)).tailscale).toBeNull();
  });

  test("refuses output that is not a Rex status", () => {
    expect(() => parseRexServerStatus(JSON.stringify({ hello: "world" }))).toThrow(/Not a Rex server status/);
    expect(() => parseRexServerStatus("not json")).toThrow();
  });

  test("keeps remote clients only, without names or addresses", () => {
    expect(parseRexRemoteClients(JSON.stringify(CLIENTS))).toEqual([
      { kind: "app", platform: "macos", transport: "tailscale", sessions: 2 },
    ]);
  });
});

describe("Rex tailnet reach", () => {
  const tailscale = parseRexServerStatus(JSON.stringify(STATUS)).tailscale;
  if (!tailscale) throw new Error("Rex fixture has no tailnet");

  test("counts the owner's devices, not Rex's own node or other users", () => {
    expect(countRexTailnetDevices(tailscale, TAILNET)).toEqual({ audience: "you", total: 3, online: 2 });
  });

  test("counts every member's devices when Rex lets tailnet members in", () => {
    expect(countRexTailnetDevices({ ...tailscale, allowTailnetMembers: true }, TAILNET)).toEqual({
      audience: "tailnet",
      total: 4,
      online: 3,
    });
  });

  test("says nothing when this host is on another tailnet", () => {
    expect(countRexTailnetDevices({ ...tailscale, tailnetName: "elsewhere.org" }, TAILNET)).toBeNull();
  });

  test("describes reach as tailnet or local", () => {
    const server = parseRexServerStatus(JSON.stringify(STATUS));
    const status: RexHostStatus = {
      installed: true,
      running: true,
      server,
      remoteClients: [],
      tailnetDevices: { audience: "you", total: 3, online: 2 },
    };
    expect(describeRexReach(status)).toEqual({ via: "tailnet", audience: "you", devices: 3, online: 2 });
    expect(describeRexReach({ ...status, server: { ...server, tailscale: null } })).toEqual({ via: "local" });
    expect(describeRexReach({ ...status, running: false, server: null })).toBeNull();
  });
});

describe("Rex CLI", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function ctx(): ProbeCtx {
    return { probeId: "rex.host", signal: AbortSignal.timeout(4_000), timeoutMs: 4_000, startedAt: Date.now() };
  }

  /** A stand-in `rex` that refuses any call without --autostart=false. */
  function fakeRex(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "scout-rex-"));
    dirs.push(dir);
    const bin = join(dir, "rex");
    writeFileSync(bin, `#!/bin/sh
case " $* " in *" --autostart=false "*) ;; *) echo "would start a server" >&2; exit 64 ;; esac
${body}
`);
    chmodSync(bin, 0o755);
    return bin;
  }

  function tailnetFixture(): string {
    const dir = mkdtempSync(join(tmpdir(), "scout-rex-ts-"));
    dirs.push(dir);
    const path = join(dir, "status.json");
    writeFileSync(path, JSON.stringify(TAILNET));
    return path;
  }

  test("never asks Rex to start a server", () => {
    expect(rexStatusArgs()).toContain("--autostart=false");
    expect(rexClientListArgs()).toContain("--autostart=false");
  });

  test("takes OPENSCOUT_REX_BIN first", () => {
    const bin = fakeRex("exit 0");
    expect(resolveRexBinary({ OPENSCOUT_REX_BIN: bin, PATH: "/nonexistent", HOME: "/nonexistent" })).toBe(bin);
  });

  test("drops an inherited Rex session, so the CLI reads this host's server", () => {
    const env = localRexEnvironment({ PATH: "/bin", REX_SERVER: "wss://elsewhere", REX_SESSION: "s1", OSC7577_TOKEN: "t" });
    expect(env).toEqual({ PATH: "/bin" });
  });

  test("reads a running server, its remote clients and its tailnet reach", async () => {
    const bin = fakeRex(`[ -z "$REX_SERVER" ] || { echo "inherited REX_SERVER" >&2; exit 65; }
case "$1" in
  server) cat <<'JSON'
${JSON.stringify(STATUS)}
JSON
  ;;
  client) cat <<'JSON'
${JSON.stringify(CLIENTS)}
JSON
  ;;
esac`);
    const status = await readRexHostStatusLocal(ctx(), {
      ...process.env,
      REX_SERVER: "wss://elsewhere.example",
      OPENSCOUT_REX_BIN: bin,
      OPENSCOUT_TAILSCALE_STATUS_JSON: tailnetFixture(),
    });
    expect(status.installed).toBe(true);
    expect(status.running).toBe(true);
    expect(status.server?.sessions).toBe(3);
    expect(status.remoteClients).toEqual([{ kind: "app", platform: "macos", transport: "tailscale", sessions: 2 }]);
    expect(status.tailnetDevices).toEqual({ audience: "you", total: 3, online: 2 });
  });

  test("reports an installed Rex with no server as not running", async () => {
    const bin = fakeRex(`echo "no server is running" >&2; exit 1`);
    expect(await readRexHostStatusLocal(ctx(), { ...process.env, OPENSCOUT_REX_BIN: bin })).toEqual({
      installed: true,
      running: false,
      server: null,
      remoteClients: [],
      tailnetDevices: null,
    });
  });

  test("reports no Rex when no CLI is found", async () => {
    const status = await readRexHostStatusLocal(ctx(), process.env, null);
    expect(status).toEqual({ installed: false, running: false, server: null, remoteClients: [], tailnetDevices: null });
  });
});
