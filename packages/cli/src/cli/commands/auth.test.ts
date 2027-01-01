import { required } from "../errors.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { DEFAULT_OPENSCOUT_MESH_RELAY_URL, DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL } from "@openscout/protocol";
import { meshBridgeConfigPath } from "@openscout/runtime";
import { isMeshBridgeCredentialAudience, validateMeshBridgeConfig } from "@openscout/runtime/mesh";
import {
  distKeyPath,
  fileDistKeyStore,
  legacyLocalAccountRecordPath,
  localAccountRecordPath,
  patchLocalAccountRecord,
  readLocalAccountRecord,
} from "@openscout/runtime/routing";
import { resolveInstalledWebFullClient } from "@openscout/runtime/client";

import { createScoutCommandContext } from "../context.ts";
import { describeSignInExpiry, fileHostCredentialStore, parseAppCode, parseOwnerEmail, runAuthCommand, sanitizeLoginLabel } from "./auth.ts";
import { runWebCommand, type ScoutWebCommandDeps } from "./web.ts";

const HOST = "https://openscout.app";
const DEVICE_CODE = "a".repeat(64);
const KEY = "osdist_fromthebrowser0123";
const VERSION = "9.8.7";

const GRANT = {
  device_code: DEVICE_CODE,
  user_code: "BCDF-GHJK",
  verification_uri: `${HOST}/device`,
  verification_uri_complete: `${HOST}/device?code=BCDF-GHJK`,
  expires_in: 600,
  interval: 5,
};
const PENDING = { status: 400, body: { error: "authorization_pending" } };
const APPROVED = { status: 200, body: { key: KEY, login: "arach", label: "Scout CLI on mini", key_id: "k1" } };

type Poll = { status: number; body: unknown } | Error;

let root: string;
let support: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scout-auth-cmd-"));
  support = join(root, "support");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function harness(options: {
  polls?: Poll[];
  grant?: { status: number; body: unknown };
  tty?: boolean;
  env?: NodeJS.ProcessEnv;
  json?: boolean;
  tarball?: Uint8Array<ArrayBuffer>;
} = {}) {
  const lines: string[] = [];
  const prompts: string[] = [];
  const opened: string[] = [];
  const sleeps: number[] = [];
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const polls = [...(options.polls ?? [PENDING, PENDING, APPROVED])];
  let clock = 0;
  const tty = options.tty ?? true;
  const context = createScoutCommandContext({
    cwd: root,
    env: options.env ?? {},
    stdout: (line) => lines.push(line),
    stderr: (line) => prompts.push(line),
    isTty: tty,
    outputMode: options.json ? "json" : "plain",
  });
  const deps: ScoutWebCommandDeps = {
    supportDirectory: support,
    version: VERSION,
    // Never the real Keychain from a test.
    keyStores: [fileDistKeyStore(support)],
    stdinIsTty: tty,
    readStdin: async () => "",
    restartWeb: async () => "http://127.0.0.1:43120",
    hostname: () => "mini",
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    openBrowser: async (url) => (opened.push(url), true),
    fetchImpl: async (input, init) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/v1/cli/device/code")) {
        const grant = options.grant ?? { status: 200, body: GRANT };
        return Response.json(grant.body, { status: grant.status });
      }
      if (url.endsWith("/v1/cli/device/token")) {
        const poll = polls.shift() ?? PENDING;
        if (poll instanceof Error) throw poll;
        return Response.json(poll.body, { status: poll.status });
      }
      if (url.endsWith("/v1/dist/whoami")) return Response.json({ login: "arach", label: "mini" });
      if (url.includes("/v1/dist/web-full/") && options.tarball) {
        return new Response(options.tarball, {
          headers: { "x-openscout-sha256": createHash("sha256").update(options.tarball).digest("hex") },
        });
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  };
  return { context, deps, lines, prompts, opened, sleeps, requests };
}

const keyWhere = () => fileDistKeyStore(support).where;
const savedKey = () => existsSync(distKeyPath(support)) ? readFileSync(distKeyPath(support), "utf8").trim() : null;

async function packClient(version: string): Promise<Uint8Array<ArrayBuffer>> {
  const client = join(root, `client-${version}`);
  mkdirSync(join(client, "assets"), { recursive: true });
  writeFileSync(join(client, "index.html"), "<title>Scout</title>");
  writeFileSync(join(client, "scout-web-profile.json"), JSON.stringify({ profile: "full", version }));
  const tarball = join(root, `${version}.tar.gz`);
  await promisify(execFile)("tar", ["-czf", tarball, "-C", client, "."], { timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 });
  return new Uint8Array(readFileSync(tarball));
}

describe("scout auth login", () => {
  test("shows the page and code, opens the browser, waits for approval and saves the key", async () => {
    const run = harness();
    await runAuthCommand(run.context, ["login"], run.deps);

    expect(run.requests[0]).toEqual({
      url: `${HOST}/v1/cli/device/code`,
      method: "POST",
      body: { label: "Scout CLI on mini" },
    });
    expect(run.requests.slice(1).map((request) => request.body)).toEqual(Array(3).fill({ device_code: DEVICE_CODE }));
    expect(run.sleeps).toEqual([5000, 5000, 5000]);
    expect(run.opened).toEqual([GRANT.verification_uri_complete]);
    expect(run.prompts.join("\n")).toContain(GRANT.verification_uri_complete);
    expect(run.prompts.join("\n")).toContain("Code: BCDF-GHJK");
    expect(savedKey()).toBe(KEY);
    expect(run.lines.join("\n")).toBe([
      `Signed in as arach. Key saved in ${keyWhere()}.`,
      "This host isn't enrolled for cross-host reach yet. Run: scout auth login --node <name> to enroll this host",
      "Next: scout web install",
    ].join("\n"));
    // The key is saved, never shown.
    expect([...run.lines, ...run.prompts].join("\n")).not.toContain(KEY);
  });

  test("slow_down adds five seconds to the wait", async () => {
    const run = harness({ polls: [{ status: 400, body: { error: "slow_down" } }, PENDING, APPROVED] });
    await runAuthCommand(run.context, ["login"], run.deps);
    expect(run.sleeps).toEqual([5000, 10000, 10000]);
    expect(savedKey()).toBe(KEY);
  });

  test("a dropped request or a busy host is not an answer; waiting goes on", async () => {
    const run = harness({ polls: [new Error("socket hang up"), { status: 503, body: null }, { status: 429, body: null }, APPROVED] });
    await runAuthCommand(run.context, ["login"], run.deps);
    expect(savedKey()).toBe(KEY);
  });

  test("denial, an expired code, a used code, an account without access and a full key list each stop with nothing saved", async () => {
    const cases: Array<[Poll, string]> = [
      [{ status: 400, body: { error: "access_denied" } }, "denied"],
      [{ status: 400, body: { error: "expired_token" } }, "expired"],
      [{ status: 400, body: { error: "invalid_grant" } }, "no longer knows this sign-in"],
      [{ status: 403, body: { error: "not_entitled" } }, "can't download the full web app"],
      [{ status: 409, body: { error: "too_many_keys" } }, "Revoke one at https://console.openscout.app/#downloads"],
    ];
    for (const [poll, message] of cases) {
      const run = harness({ polls: [PENDING, poll] });
      await expect(runAuthCommand(run.context, ["login"], run.deps)).rejects.toThrow(message);
      expect(savedKey()).toBeNull();
    }
  });

  test("the code runs out on this side too when the host never answers", async () => {
    const run = harness({ grant: { status: 200, body: { ...GRANT, expires_in: 12 } }, polls: [] });
    await expect(runAuthCommand(run.context, ["login"], run.deps)).rejects.toThrow("expired before it was approved");
    expect(run.sleeps).toEqual([5000, 5000, 5000]);
    expect(savedKey()).toBeNull();
  });

  test("an expiry names a dropped request only when the host never answered after it", async () => {
    const shortGrant = { status: 200, body: { ...GRANT, expires_in: 12 } };
    const recovered = harness({ grant: shortGrant, polls: [new Error("socket hang up"), PENDING] });
    const healed = await runAuthCommand(recovered.context, ["login"], recovered.deps).catch((error: Error) => error.message);
    expect(healed).toBe("The sign-in code expired before it was approved. Run: scout auth login");
    const dropped = harness({ grant: shortGrant, polls: [PENDING, new Error("socket hang up")] });
    await expect(runAuthCommand(dropped.context, ["login"], dropped.deps)).rejects.toThrow("(last answer: socket hang up)");
  });

  test("--no-browser, SSH and a non-terminal print the page without opening it", async () => {
    for (const setup of [
      { args: ["login", "--no-browser"] },
      { args: ["login"], env: { SSH_CONNECTION: "10.0.0.2 50000 10.0.0.3 22" } },
      { args: ["login"], tty: false },
    ]) {
      const run = harness({ env: setup.env, tty: setup.tty });
      await runAuthCommand(run.context, setup.args, run.deps);
      expect(run.opened).toEqual([]);
      expect(run.prompts.join("\n")).toContain(GRANT.verification_uri_complete);
      expect(savedKey()).toBe(KEY);
      rmSync(support, { recursive: true, force: true });
    }
  });

  test("a sign-in page on another site is refused and never opened", async () => {
    const run = harness({ grant: { status: 200, body: { ...GRANT, verification_uri_complete: "https://evil.example/device?code=BCDF-GHJK" } } });
    await expect(runAuthCommand(run.context, ["login"], run.deps)).rejects.toThrow("another site");
    expect(run.opened).toEqual([]);
    expect(run.requests).toHaveLength(1);
  });

  test("OPENSCOUT_DIST_URL moves the whole sign-in to a local host", async () => {
    const local = "http://127.0.0.1:8787";
    const run = harness({
      env: { OPENSCOUT_DIST_URL: local },
      grant: { status: 200, body: { ...GRANT, verification_uri: `${local}/device`, verification_uri_complete: `${local}/device?code=BCDF-GHJK` } },
    });
    await runAuthCommand(run.context, ["login"], run.deps);
    expect(run.requests.every((request) => request.url.startsWith(local))).toBe(true);
    expect(run.opened).toEqual([`${local}/device?code=BCDF-GHJK`]);
  });

  test("too many starts from one address explains itself", async () => {
    const run = harness({ grant: { status: 429, body: { error: "slow_down" } } });
    await expect(runAuthCommand(run.context, ["login"], run.deps)).rejects.toThrow("Too many sign-in attempts");
  });

  test("cancelling while waiting saves nothing", async () => {
    const controller = new AbortController();
    const run = harness();
    await expect(runAuthCommand(run.context, ["login"], {
      ...run.deps,
      signal: controller.signal,
      sleep: async () => {
        controller.abort();
        throw new Error("aborted");
      },
    })).rejects.toThrow("Sign-in cancelled. Nothing was saved.");
    expect(savedKey()).toBeNull();
  });

  test("--json prints one value; the prompts go to stderr", async () => {
    const run = harness({ json: true });
    await runAuthCommand(run.context, ["login"], run.deps);
    expect(run.lines).toHaveLength(1);
    expect(JSON.parse(run.lines[0])).toEqual({ signedIn: true, login: "arach", label: "Scout CLI on mini", keyWhere: keyWhere() });
  });

  test("--key keeps the paste path: checked with the host, then saved", async () => {
    const run = harness();
    await runAuthCommand(run.context, ["login", "--key", "osdist_pasted"], run.deps);
    expect(run.requests.map((request) => request.url)).toEqual([`${HOST}/v1/dist/whoami`]);
    expect(savedKey()).toBe("osdist_pasted");
    expect(run.lines.join("\n")).toContain('Signed in as arach (key "mini")');
  });
});

describe("scout auth status and logout", () => {
  test("status says how to sign in, then who is signed in, without the key", async () => {
    const out = harness();
    await runAuthCommand(out.context, ["status"], out.deps);
    expect(out.lines.join("\n")).toBe("Not signed in. Run: scout auth login");
    expect(out.requests).toHaveLength(0);

    await fileDistKeyStore(support).write(KEY);
    const signedIn = harness({ json: true });
    await runAuthCommand(signedIn.context, ["status"], signedIn.deps);
    expect(JSON.parse(signedIn.lines[0])).toMatchObject({ signedIn: true, state: "signed_in", login: "arach", keyWhere: keyWhere() });
    expect(signedIn.lines[0]).not.toContain(KEY);
  });

  test("logout removes the key and points at revoking it; an environment key is named", async () => {
    await fileDistKeyStore(support).write(KEY);
    const run = harness({ env: { SCOUT_DIST_KEY: KEY } });
    await runAuthCommand(run.context, ["logout"], run.deps);
    expect(savedKey()).toBeNull();
    const text = run.lines.join("\n");
    expect(text).toContain("Download key removed. To stop it working anywhere, revoke it at https://console.openscout.app/#downloads");
    expect(text).toContain("SCOUT_DIST_KEY is still set");
    expect(text).not.toContain(KEY);
  });
});

describe("scout web through scout auth", () => {
  test.each([true, false])("install skips login and enrollment (tty=%s)", async (tty) => {
    const run = harness({ tty, tarball: await packClient(VERSION) });
    await runWebCommand(run.context, ["install", "--no-restart"], run.deps);
    expect(run.requests.map(({ url }) => url)).toEqual([`${HOST}/v1/dist/web-full/${VERSION}`]);
    expect(savedKey()).toBeNull();
    expect(resolveInstalledWebFullClient(VERSION, { env: {}, supportDirectory: support })).not.toBeNull();
  });

  test("scout web login at a terminal is the browser sign-in", async () => {
    const run = harness();
    await runWebCommand(run.context, ["login"], run.deps);
    expect(run.requests[0].url).toBe(`${HOST}/v1/cli/device/code`);
    expect(savedKey()).toBe(KEY);
  });
});

describe("scout auth host fleet identity", () => {
  test("saves osbr_ host credential and valid mcp-bridge.json when server returns host, then reports in status and revokes via openscout.app on logout --all", async () => {
    const hostToken = `osbr_${"f".repeat(64)}`;
    const approvedWithHost = {
      status: 200,
      body: {
        key: KEY,
        login: "arach",
        label: "Scout CLI on mini",
        key_id: "k1",
        host: {
          token: hostToken,
          id: "cred-123",
          node: "arts-mini",
          relay: DEFAULT_OPENSCOUT_MESH_RELAY_URL,
        },
      },
    };
    const run = harness({ polls: [approvedWithHost] });
    await runAuthCommand(run.context, ["login", "--node", "arts-mini"], run.deps);

    expect(run.requests[0]).toEqual({
      url: `${HOST}/v1/cli/device/code`,
      method: "POST",
      body: { label: "Scout CLI on mini", node: "arts-mini" },
    });
    const loginText = run.lines.join("\n");
    expect(loginText).toContain('Host registered as node "arts-mini"');
    // User-facing auth output stays on openscout.app and never prints oscout.net networking hosts.
    expect(loginText).not.toContain("oscout.net");

    const hostStore = fileHostCredentialStore(support);
    expect(await hostStore.read()).toBe(hostToken);
    const cfg = JSON.parse(readFileSync(meshBridgeConfigPath(support), "utf8")) as Record<string, unknown>;
    expect(cfg.node).toBe("arts-mini");
    expect(cfg.enabled).toBe(false);
    const validated = validateMeshBridgeConfig(cfg, support);
    expect(validated.relayOrigin).toBe(DEFAULT_OPENSCOUT_MESH_RELAY_URL);
    expect(
      isMeshBridgeCredentialAudience(new URL(validated.relayOrigin), new URL(DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL)),
    ).toBe(true);

    // Status surfaces fleet identity without printing oscout.net in plain text
    const statusPlain = harness();
    await runAuthCommand(statusPlain.context, ["status"], statusPlain.deps);
    expect(statusPlain.lines.join("\n")).toContain('Host fleet identity: registered as node "arts-mini".');
    expect(statusPlain.lines.join("\n")).not.toContain("oscout.net");

    const statusRun = harness({ json: true });
    await runAuthCommand(statusRun.context, ["status"], statusRun.deps);
    const statusJson = JSON.parse(statusRun.lines[0]) as { fleet: { connected: boolean; node: string; relayUrl: string } };
    expect(statusJson.fleet).toMatchObject({
      connected: true,
      node: "arts-mini",
      relayUrl: DEFAULT_OPENSCOUT_MESH_RELAY_URL,
    });

    // Default logout keeps host credential and prints a hint
    const softLogout = harness();
    await runAuthCommand(softLogout.context, ["logout"], softLogout.deps);
    expect(softLogout.lines.join("\n")).toContain('Host fleet credential for node "arts-mini" is still saved');
    expect(await hostStore.read()).toBe(hostToken);

    // Logout --all revokes on openscout.app and removes host credential
    const revokedUrls: string[] = [];
    const hardLogout = harness();
    const baseFetch = required(hardLogout.deps.fetchImpl, "hardLogout.deps.fetchImpl");
    hardLogout.deps.fetchImpl = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/v1/cli/device/host") && init?.method === "DELETE") {
        revokedUrls.push(url);
        return Response.json({ ok: true, revoked: "cred-123", node: "arts-mini" });
      }
      return baseFetch(input, init);
    };
    await runAuthCommand(hardLogout.context, ["logout", "--all"], hardLogout.deps);
    expect(revokedUrls).toEqual([`${HOST}/v1/cli/device/host`]);
    expect(await hostStore.read()).toBeNull();
    expect(hardLogout.lines.join("\n")).toContain('Host fleet credential removed and revoked for node "arts-mini"');
    expect(hardLogout.lines.join("\n")).not.toContain("oscout.net");
  });

  test("--no-host skips node registration and rejects invalid --node names", async () => {
    const run = harness();
    await runAuthCommand(run.context, ["login", "--no-host"], run.deps);
    expect(run.requests[0]).toEqual({
      url: `${HOST}/v1/cli/device/code`,
      method: "POST",
      body: { label: "Scout CLI on mini" },
    });
    expect(existsSync(meshBridgeConfigPath(support))).toBe(false);

    const bad = harness();
    await expect(runAuthCommand(bad.context, ["login", "--node", "bad/node name"], bad.deps)).rejects.toThrow("--node must match");
  });
});

const HOST_TOKEN = `osbr_${"e".repeat(64)}`;
const APPROVED_WITH_HOST = {
  status: 200,
  body: {
    ...APPROVED.body,
    host: { token: HOST_TOKEN, id: "cred-9", node: "mini", relay: DEFAULT_OPENSCOUT_MESH_RELAY_URL },
  },
};
const accountRecord = () => readLocalAccountRecord(support);
const recordOnDisk = () => existsSync(localAccountRecordPath(support));

describe("scout auth login for apps", () => {
  test("--label names the key, drops the web install hint, and is recorded", async () => {
    const run = harness({ polls: [{ status: 200, body: { ...APPROVED.body, label: "Scout on mini" } }] });
    await runAuthCommand(run.context, ["login", "--label", "Scout on mini"], run.deps);
    expect(run.requests[0].body).toEqual({ label: "Scout on mini" });
    expect(run.lines.join("\n")).not.toContain("Next:");
    expect(required(accountRecord(), "accountRecord").accountKey).toEqual({ present: true, where: keyWhere(), label: "Scout on mini" });
  });

  test("--label is reduced to printable ASCII, at most 80 characters", async () => {
    expect(sanitizeLoginLabel("  Scout\u00a0on\tmini\u2603  ")).toBe("Scoutonmini");
    expect(sanitizeLoginLabel("x".repeat(200))).toHaveLength(80);
    const run = harness();
    await runAuthCommand(run.context, ["login", `--label=Scout on mini \u{1F680}${"y".repeat(100)}`], run.deps);
    const sent = (run.requests[0].body as { label: string }).label;
    expect(sent.startsWith("Scout on mini y")).toBe(true);
    expect(sent).toHaveLength(80);
    expect(/^[\x20-\x7e]+$/.test(sent)).toBe(true);
  });

  test("an empty --label, or --label with --key, stops before any request", async () => {
    const empty = harness();
    await expect(runAuthCommand(empty.context, ["login", "--label", "\u2603\u2603"], empty.deps)).rejects.toThrow("--label needs printable text");
    expect(empty.requests).toHaveLength(0);
    const pasted = harness();
    await expect(runAuthCommand(pasted.context, ["login", "--key", "osdist_pasted", "--label", "x"], pasted.deps)).rejects.toThrow("--label names the key");
    expect(pasted.requests).toHaveLength(0);
    expect(savedKey()).toBeNull();
  });

  test("--owner sends the email and says where the request went when the host names it back", async () => {
    const run = harness({ grant: { status: 200, body: { ...GRANT, owner: "you@example.com" } } });
    await runAuthCommand(run.context, ["login", "--owner", " You@Example.com "], run.deps);
    expect(run.requests[0].body).toEqual({ label: "Scout CLI on mini", owner: "you@example.com" });
    expect(run.prompts.join("\n")).toContain("Sent to the Scout app signed in as you@example.com, if there is one.");
    expect(run.prompts.join("\n")).not.toContain("git's user.email");
    expect(savedKey()).not.toBeNull();
  });

  test("plain login and --no-owner never route using a configured git email", async () => {
    const config = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.email", GIT_CONFIG_VALUE_0: "dev@example.com" };
    const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
    try {
      Object.assign(process.env, config);
      for (const flags of [[], ["--no-owner"]]) {
        const run = harness();
        await runAuthCommand(run.context, ["login", ...flags], run.deps);
        expect(run.requests[0].body).toEqual({ label: "Scout CLI on mini" });
        expect(run.prompts.join("\n")).not.toContain("dev@example.com");
      }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("--code sends the app code and asks for one tap", async () => {
    const run = harness({ grant: { status: 200, body: { ...GRANT, routed: true } } });
    await runAuthCommand(run.context, ["login", "--code", "bcdfghjk"], run.deps);
    expect(run.requests[0].body).toEqual({ label: "Scout CLI on mini", invite: "BCDF-GHJK" });
    expect(run.prompts.join("\n")).toContain("Tap Approve there.");
  });

  test("a used or expired app code stops with a plain reason", async () => {
    const run = harness({ grant: { status: 400, body: { error: "invalid_invite" } } });
    await expect(runAuthCommand(run.context, ["login", "--code", "BCDF-GHJK"], run.deps)).rejects.toThrow("used or expired");
    expect(savedKey()).toBeNull();
  });

  test("--owner and --code refuse bad values, mixes, and a pasted key before any request", async () => {
    expect(parseOwnerEmail("A@B.co")).toBe("a@b.co");
    for (const bad of ["", "arach", "@arach", "oscout.net/arach", "a b@c.d", "a@b"]) {
      expect(() => parseOwnerEmail(bad)).toThrow("--owner must be the email");
    }
    expect(parseAppCode("bcdf ghjk")).toBe("BCDF-GHJK");
    expect(() => parseAppCode("BCDF")).toThrow("--code must be");
    const run = harness();
    await expect(runAuthCommand(run.context, ["login", "--owner", "arach"], run.deps)).rejects.toThrow("--owner must be");
    await expect(runAuthCommand(run.context, ["login", "--owner", "a@b.co", "--code", "BCDFGHJK"], run.deps)).rejects.toThrow("Choose one of");
    expect(run.requests).toHaveLength(0);
    const pasted = harness();
    await expect(runAuthCommand(pasted.context, ["login", "--key", "osdist_pasted", "--owner", "a@b.co"], pasted.deps)).rejects.toThrow("a pasted --key needs none");
    expect(pasted.requests).toHaveLength(0);
  });

  test("--no-browser drops the web install hint", async () => {
    const run = harness();
    await runAuthCommand(run.context, ["login", "--no-browser"], run.deps);
    expect(run.lines.join("\n")).not.toContain("Next:");
  });

  test("the page and code keep the shape apps parse, then the expiry and how to cancel", async () => {
    const run = harness({ tty: false });
    await runAuthCommand(run.context, ["login", "--no-browser"], run.deps);
    const stderr = run.prompts.join("\n");
    expect(stderr).toContain(`To sign in, open this page and confirm the code:\n  ${GRANT.verification_uri_complete}\nCode: BCDF-GHJK\n`);
    // The same patterns the web server uses to read the prompt.
    expect(stderr.match(/^\s+(https?:\/\/\S+)\s*$/m)?.[1]).toBe(GRANT.verification_uri_complete);
    expect(stderr.match(/^Code:\s*(\S+)\s*$/m)?.[1]).toBe("BCDF-GHJK");
    expect(run.prompts).toContain("Expires in 10 minutes. Press Ctrl-C to cancel.");
  });

  test("the expiry follows what the host granted", async () => {
    expect(describeSignInExpiry(600)).toBe("Expires in 10 minutes.");
    expect(describeSignInExpiry(119)).toBe("Expires in 1 minute.");
    expect(describeSignInExpiry(45)).toBe("Expires in 45 seconds.");
    expect(describeSignInExpiry(1)).toBe("Expires in 1 second.");
    const run = harness({ grant: { status: 200, body: { ...GRANT, expires_in: 900 } } });
    await runAuthCommand(run.context, ["login"], run.deps);
    expect(run.prompts).toContain("Expires in 15 minutes. Press Ctrl-C to cancel.");
  });

  test("--json prints one value with the login and the enrolled host, never a credential", async () => {
    const run = harness({ json: true, polls: [APPROVED_WITH_HOST] });
    await runAuthCommand(run.context, ["login", "--node", "mini"], run.deps);
    expect(run.lines).toHaveLength(1);
    expect(JSON.parse(run.lines[0])).toEqual({
      signedIn: true,
      login: "arach",
      label: "Scout CLI on mini",
      keyWhere: keyWhere(),
      host: { node: "mini", relayUrl: DEFAULT_OPENSCOUT_MESH_RELAY_URL, credentialId: "cred-9", where: fileHostCredentialStore(support).where },
    });
    expect(run.lines[0]).not.toContain(KEY);
    expect(run.lines[0]).not.toContain(HOST_TOKEN);
    expect(run.lines[0]).not.toContain("enrolled for cross-host reach");
  });
});

describe("cancelling a waiting sign-in", () => {
  const cancelRequests = (run: ReturnType<typeof harness>) =>
    run.requests.filter((request) => request.url.endsWith("/v1/cli/device/cancel"));

  test("an abort abandons the sign-in on the host and saves nothing", async () => {
    const controller = new AbortController();
    const run = harness();
    await expect(runAuthCommand(run.context, ["login"], {
      ...run.deps,
      signal: controller.signal,
      sleep: async (_ms, signal) => {
        controller.abort();
        throw signal.reason;
      },
    })).rejects.toThrow("Sign-in cancelled. Nothing was saved.");
    // The harness answers 404, as an older host without the route would; that is ignored.
    expect(cancelRequests(run)).toEqual([{ url: `${HOST}/v1/cli/device/cancel`, method: "POST", body: { device_code: DEVICE_CODE } }]);
    expect(savedKey()).toBeNull();
    expect(recordOnDisk()).toBe(false);
  });

  test("an abort during a poll also abandons it, and a dropped cancel request is ignored", async () => {
    const controller = new AbortController();
    const run = harness();
    const seen: string[] = [];
    await expect(runAuthCommand(run.context, ["login"], {
      ...run.deps,
      signal: controller.signal,
      sleep: async () => undefined,
      fetchImpl: async (input, init) => {
        const url = String(input);
        seen.push(url);
        if (url.endsWith("/v1/cli/device/code")) return Response.json(GRANT);
        if (url.endsWith("/v1/cli/device/token")) {
          controller.abort();
          throw new Error("aborted");
        }
        if (url.endsWith("/v1/cli/device/cancel")) {
          expect(JSON.parse(String(init?.body))).toEqual({ device_code: DEVICE_CODE });
          throw new Error("socket hang up");
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    })).rejects.toThrow("Sign-in cancelled. Nothing was saved.");
    expect(seen.at(-1)).toBe(`${HOST}/v1/cli/device/cancel`);
    expect(savedKey()).toBeNull();
  });

  test.each(["SIGTERM", "SIGINT"] as const)("%s cancels the wait and releases its handlers", async (name) => {
    const before = { SIGTERM: process.listenerCount("SIGTERM"), SIGINT: process.listenerCount("SIGINT") };
    const run = harness();
    await expect(runAuthCommand(run.context, ["login"], {
      ...run.deps,
      sleep: async (_ms, signal) => {
        expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM + 1);
        expect(process.listenerCount("SIGINT")).toBe(before.SIGINT + 1);
        process.emit(name);
        expect(signal.aborted).toBe(true);
        throw signal.reason;
      },
    })).rejects.toThrow("Sign-in cancelled. Nothing was saved.");
    expect(cancelRequests(run)).toHaveLength(1);
    expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM);
    expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
    expect(savedKey()).toBeNull();
  });
});

describe("the local account record", () => {
  test("a browser sign-in records the login and key, never the key itself", async () => {
    const run = harness();
    await runAuthCommand(run.context, ["login"], run.deps);
    expect(accountRecord()).toMatchObject({
      login: "arach",
      accountKey: { present: true, where: keyWhere(), label: "Scout CLI on mini" },
      host: { enrolled: false },
      desktop: { connected: false },
    });
    expect(readFileSync(localAccountRecordPath(support), "utf8")).not.toContain(KEY);
  });

  test("a pasted key is recorded with the name the host gives it", async () => {
    const run = harness();
    await runAuthCommand(run.context, ["login", "--key", "osdist_pasted"], run.deps);
    expect(accountRecord()).toMatchObject({ login: "arach", accountKey: { present: true, where: keyWhere(), label: "mini" } });
    expect(readFileSync(localAccountRecordPath(support), "utf8")).not.toContain("osdist_pasted");
  });

  test("an enrolled host is recorded without its credential, and the enroll hint goes away", async () => {
    const run = harness({ polls: [APPROVED_WITH_HOST] });
    await runAuthCommand(run.context, ["login", "--node", "mini"], run.deps);
    expect(required(accountRecord(), "accountRecord").host).toEqual({ enrolled: true, node: "mini", relayUrl: DEFAULT_OPENSCOUT_MESH_RELAY_URL, credentialId: "cred-9" });
    expect(readFileSync(localAccountRecordPath(support), "utf8")).not.toContain(HOST_TOKEN);
    expect(run.lines.join("\n")).not.toContain("enrolled for cross-host reach");

    // Signing in again without --node keeps the enrollment and doesn't ask for it.
    const again = harness();
    await runAuthCommand(again.context, ["login"], again.deps);
    expect(required(accountRecord(), "accountRecord").host.enrolled).toBe(true);
    expect(again.lines.join("\n")).not.toContain("enrolled for cross-host reach");
  });

  test("a legacy web/account.json login and plan carry into the record", async () => {
    mkdirSync(join(support, "web"), { recursive: true });
    writeFileSync(legacyLocalAccountRecordPath(support), JSON.stringify({ login: "arach", plan: "Pro", checkedAt: "2026-11-30T12:00:00.000Z" }));
    const run = harness();
    await runAuthCommand(run.context, ["login"], run.deps);
    expect(accountRecord()).toMatchObject({ login: "arach", plan: "Pro", checkedAt: "2026-11-30T12:00:00.000Z", accountKey: { present: true } });
  });

  test("logout with only a key removes the record and the legacy cache", async () => {
    const run = harness();
    await runAuthCommand(run.context, ["login"], run.deps);
    writeFileSync(legacyLocalAccountRecordPath(support), JSON.stringify({ login: "arach", plan: "Pro", checkedAt: "2026-11-30T12:00:00.000Z" }));
    const out = harness();
    await runAuthCommand(out.context, ["logout"], out.deps);
    expect(recordOnDisk()).toBe(false);
    expect(existsSync(legacyLocalAccountRecordPath(support))).toBe(false);
  });

  test("logout keeps an enrolled host and a connected desktop, clearing only the key", async () => {
    const login = harness({ polls: [APPROVED_WITH_HOST] });
    await runAuthCommand(login.context, ["login", "--node", "mini"], login.deps);
    patchLocalAccountRecord(support, { desktop: { connected: true, computerId: "computer-1", label: "Scout Desktop" } });
    const out = harness();
    await runAuthCommand(out.context, ["logout"], out.deps);
    expect(accountRecord()).toMatchObject({
      login: "arach",
      accountKey: { present: false, where: null, label: null },
      host: { enrolled: true, node: "mini", credentialId: "cred-9" },
      desktop: { connected: true, computerId: "computer-1" },
    });
  });

  test("logout --host clears only the host section", async () => {
    const login = harness({ polls: [APPROVED_WITH_HOST] });
    await runAuthCommand(login.context, ["login", "--node", "mini"], login.deps);
    patchLocalAccountRecord(support, { desktop: { connected: true, computerId: "computer-1", label: null } });
    const out = harness();
    await runAuthCommand(out.context, ["logout", "--host"], out.deps);
    expect(await fileHostCredentialStore(support).read()).toBeNull();
    expect(savedKey()).toBe(KEY);
    expect(accountRecord()).toMatchObject({
      login: "arach",
      accountKey: { present: true, where: keyWhere(), label: "Scout CLI on mini" },
      host: { enrolled: false, node: null, relayUrl: null, credentialId: null },
      desktop: { connected: true, computerId: "computer-1" },
    });
  });

  test("logout --host without a record writes none", async () => {
    const out = harness();
    await runAuthCommand(out.context, ["logout", "--host"], out.deps);
    expect(recordOnDisk()).toBe(false);
  });

  test("logout --all clears key and host; the record stays only while a desktop is connected", async () => {
    const login = harness({ polls: [APPROVED_WITH_HOST] });
    await runAuthCommand(login.context, ["login", "--node", "mini"], login.deps);
    patchLocalAccountRecord(support, { desktop: { connected: true, computerId: "computer-1", label: null } });
    const withDesktop = harness();
    await runAuthCommand(withDesktop.context, ["logout", "--all"], withDesktop.deps);
    expect(accountRecord()).toMatchObject({
      accountKey: { present: false },
      host: { enrolled: false, node: null, credentialId: null },
      desktop: { connected: true },
    });

    patchLocalAccountRecord(support, { desktop: { connected: false } });
    const relogin = harness({ polls: [APPROVED_WITH_HOST] });
    await runAuthCommand(relogin.context, ["login", "--node", "mini"], relogin.deps);
    const all = harness();
    await runAuthCommand(all.context, ["logout", "--all"], all.deps);
    expect(recordOnDisk()).toBe(false);
  });

  test("status reports a connected desktop from the record and repairs a stale key section", async () => {
    await fileDistKeyStore(support).write(KEY);
    patchLocalAccountRecord(support, {
      accountKey: { present: false, where: null, label: null },
      desktop: { connected: true, computerId: "computer-1", label: "Scout Desktop on mini" },
    });
    const run = harness({ json: true });
    await runAuthCommand(run.context, ["status"], run.deps);
    const status = JSON.parse(run.lines[0]) as { desktop: unknown };
    expect(status.desktop).toEqual({ connected: true, computerId: "computer-1", label: "Scout Desktop on mini" });
    expect(accountRecord()).toMatchObject({ login: "arach", accountKey: { present: true, where: keyWhere(), label: "mini" } });

    const plain = harness();
    await runAuthCommand(plain.context, ["status"], plain.deps);
    expect(plain.lines.join("\n")).toContain('Desktop app connected ("Scout Desktop on mini").');
  });

  test("status removes a record that no longer has anything connected, and never makes one when signed out", async () => {
    const out = harness();
    await runAuthCommand(out.context, ["status"], out.deps);
    expect(recordOnDisk()).toBe(false);

    patchLocalAccountRecord(support, { login: "arach", accountKey: { present: true, where: "gone", label: null } });
    const stale = harness();
    await runAuthCommand(stale.context, ["status"], stale.deps);
    expect(stale.lines.join("\n")).toBe("Not signed in. Run: scout auth login");
    expect(recordOnDisk()).toBe(false);
  });
});
