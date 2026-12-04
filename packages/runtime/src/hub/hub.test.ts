import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHistorySessionSnapshot } from "@openscout/agent-sessions";

import { ClaudeSource } from "../tail/claude-source.js";
import { readSessionFileScan } from "../system-probes/sessions.js";
import { connectClaudeCode, disconnectClaudeCode, reporterCommand, reporterSha256 } from "./connect.js";
import { applyChunkToMirror, mirrorPathForHeader } from "./mirror.js";
import { REPORTER_SOURCE, REPORTER_VERSION } from "./reporter-source.js";
import { PeerNotPostQuantumError } from "../post-quantum-policy.js";
import {
  generateHubKeyPair,
  HUB_ENVELOPE_VERSION,
  HUB_ENVELOPE_VERSION_PQ,
  openHubChunk,
  sealHubChunk,
  type HubChunkHeader,
} from "./seal.js";
import { loadHubIdentity, loadOrCreateHubIdentity } from "./state.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-hub-test-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT;
  delete process.env.OPENSCOUT_HUB_CLAUDE_MIRROR_ROOT;
});

const SESSION = "0b6c5c1e-1111-4222-8333-944445555666";
const header = (overrides: Partial<HubChunkHeader> = {}): HubChunkHeader => ({
  v: 1, kind: "claude-code.transcript", sessionId: SESSION, remoteSessionId: "cse_test", label: "hub-spike",
  file: `${SESSION}.jsonl`, offset: 0, seq: 0, cwd: "/home/user/repo", sentAt: "2026-11-22T00:00:00.000Z", ...overrides,
});

async function importReporter(): Promise<{
  seal(header: HubChunkHeader, data: Uint8Array, recipient: Uint8Array, recipientPq?: Uint8Array | null): Buffer;
  readPieces(path: string, offset: number, maxPiece?: number): { pieces: Array<{ offset: number; data: Buffer }>; size: number };
}> {
  const path = join(tempDir(), "report.mjs");
  writeFileSync(path, REPORTER_SOURCE);
  return import(path);
}

describe("Scout Hub sealing", () => {
  test("the runtime opens what the reporter seals (v2 hybrid ML-KEM-768 + X25519), and nothing else", async () => {
    const reporter = await importReporter();
    const keys = generateHubKeyPair();
    const data = Buffer.from('{"type":"user"}\n');

    // v2 hybrid ML-KEM-768 + X25519 (runtime seal -> runtime open)
    const sealedV2 = sealHubChunk(header(), data, keys.publicKey, keys.pqPublicKey);
    expect(sealedV2[0]).toBe(HUB_ENVELOPE_VERSION_PQ);
    const openedV2 = openHubChunk(sealedV2, keys);
    expect(openedV2.header).toEqual(header());
    expect(Buffer.from(openedV2.data).toString()).toBe(data.toString());

    // Cross-runtime: the reporter seals v2 with Node's native crypto.encapsulate
    // (Node 24.7+). On an older Node it refuses, naming the Node version,
    // rather than falling back to classical v1.
    const path = join(tempDir(), "report.mjs");
    writeFileSync(path, REPORTER_SOURCE);
    const nodeSeal = Bun.spawn([
      "node",
      "--input-type=module",
      "-e",
      `import * as crypto from "node:crypto";
       import { seal } from ${JSON.stringify(path)};
       if (typeof crypto.encapsulate !== "function") { process.stdout.write("no-encapsulate"); }
       try {
         const sealed = seal(${JSON.stringify(header())}, Buffer.from(${JSON.stringify(data.toString())}), Buffer.from(${JSON.stringify(Buffer.from(keys.publicKey).toString("base64url"))}, "base64url"), Buffer.from(${JSON.stringify(Buffer.from(keys.pqPublicKey!).toString("base64url"))}, "base64url"));
         process.stdout.write(" sealed:" + sealed.toString("base64"));
       } catch (error) { process.stdout.write(" error:" + error.message); }`,
    ], { stdout: "pipe", env: { PATH: process.env.PATH! } });
    const nodeOut = await new Response(nodeSeal.stdout).text();
    expect(await nodeSeal.exited).toBe(0);
    if (nodeOut.startsWith("no-encapsulate")) {
      expect(nodeOut).toMatch(/ error:peer_not_post_quantum: Node v\S+ has no crypto\.encapsulate; Scout Hub needs Node 24\.7 or newer/);
    } else {
      const nodeSealed = Buffer.from(nodeOut.replace(/^ sealed:/, ""), "base64");
      expect(nodeSealed[0]).toBe(HUB_ENVELOPE_VERSION_PQ);
      const openedFromNode = openHubChunk(nodeSealed, keys);
      expect(openedFromNode.header).toEqual(header());
      expect(Buffer.from(openedFromNode.data).toString()).toBe(data.toString());
    }

    // Bun has no crypto.encapsulate, and a hub.json without recipientPq names the fix.
    expect(() => reporter.seal(header(), data, Buffer.from(keys.publicKey))).toThrow(/peer_not_post_quantum: hub\.json has no post-quantum recipient key/);

    // Wrong key and tamper checks
    const other = generateHubKeyPair();
    expect(() => openHubChunk(sealHubChunk(header(), data, other.publicKey, other.pqPublicKey), keys)).toThrow();
    expect(() => openHubChunk(sealHubChunk(header(), data, keys.publicKey, other.pqPublicKey), keys)).toThrow();
    const tamperedV2Ct = Buffer.from(sealedV2);
    tamperedV2Ct[40] ^= 1; // flip bit inside ML-KEM-768 ciphertext
    expect(() => openHubChunk(tamperedV2Ct, keys)).toThrow();
    const tamperedV2Body = Buffer.from(sealedV2);
    tamperedV2Body[tamperedV2Body.length - 20] ^= 1;
    expect(() => openHubChunk(tamperedV2Body, keys)).toThrow();
    // v1-only runtime key cannot open v2 envelope
    expect(() => openHubChunk(sealedV2, { publicKey: keys.publicKey, privateKey: keys.privateKey })).toThrow(/ML-KEM-768/);
  });

  test("Scout 0.7.2 neither seals nor opens classical v1 chunks; the emergency switch allows both", async () => {
    const reporter = await importReporter();
    const keys = generateHubKeyPair();
    const data = Buffer.from('{"type":"user"}\n');
    expect(() => sealHubChunk(header(), data, keys.publicKey)).toThrow(PeerNotPostQuantumError);

    const previous = process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO;
    process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO = "1";
    let sealedV1: Buffer;
    try {
      sealedV1 = reporter.seal(header(), data, Buffer.from(keys.publicKey));
      expect(sealedV1[0]).toBe(HUB_ENVELOPE_VERSION);
      const opened = openHubChunk(sealedV1, keys);
      expect(opened.header).toEqual(header());
      expect(Buffer.from(opened.data).toString()).toBe(data.toString());
      const other = generateHubKeyPair();
      expect(() => openHubChunk(reporter.seal(header(), data, Buffer.from(other.publicKey)), keys)).toThrow();
      const tamperedV1 = sealHubChunk(header(), data, keys.publicKey);
      tamperedV1[tamperedV1.length - 20] ^= 1;
      expect(() => openHubChunk(tamperedV1, keys)).toThrow();
    } finally {
      if (previous === undefined) delete process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO;
      else process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO = previous;
    }

    let refusal: unknown;
    try { openHubChunk(sealedV1, keys); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(PeerNotPostQuantumError);
    expect((refusal as Error).message).toStartWith("peer_not_post_quantum: a Scout Hub reporter is not post-quantum");
    expect((refusal as Error).message).toContain("scout hub connect claude-code <repo>");
  });

  test("loadOrCreateHubIdentity upgrades an existing v1 X25519 identity in place without rotating X25519", () => {
    const home = tempDir();
    const original = generateHubKeyPair();
    writeFileSync(join(home, "identity.json"), JSON.stringify({
      v: 1,
      publicKey: Buffer.from(original.publicKey).toString("base64url"),
      privateKey: Buffer.from(original.privateKey).toString("base64url"),
      createdAt: "2026-01-01T00:00:00.000Z",
    }));
    const v1Loaded = loadHubIdentity(home);
    expect(v1Loaded?.pqPublicKey).toBeUndefined();

    const upgraded = loadOrCreateHubIdentity(home);
    expect(Buffer.from(upgraded.publicKey)).toEqual(Buffer.from(original.publicKey));
    expect(Buffer.from(upgraded.privateKey)).toEqual(Buffer.from(original.privateKey));
    expect(upgraded.pqPublicKey?.length).toBe(1184);
    expect(upgraded.pqSecretKey?.length).toBe(2400);

    const reloaded = loadHubIdentity(home);
    expect(Buffer.from(reloaded!.pqPublicKey!)).toEqual(Buffer.from(upgraded.pqPublicKey!));
    expect(JSON.parse(readFileSync(join(home, "identity.json"), "utf8"))).toMatchObject({
      v: 2,
      pqAlgorithm: "ml-kem-768",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  test("the reporter source is plain JavaScript that Node can load", async () => {
    const path = join(tempDir(), "report.mjs");
    writeFileSync(path, REPORTER_SOURCE);
    const node = async (args: string[], stdin = "") => {
      const child = Bun.spawn(["node", ...args], { stdin: new TextEncoder().encode(stdin), stdout: "pipe", env: { PATH: process.env.PATH! } });
      const out = await new Response(child.stdout).text();
      return { code: await child.exited, out };
    };
    expect(await node(["--check", path])).toEqual({ code: 0, out: "" });
    expect((await node([path, "version"])).out.trim()).toBe(`scout-hub-reporter ${REPORTER_VERSION}`);
    // Outside a cloud session it does nothing, even with a hook payload on stdin.
    expect(await node([path, "flush"], "{}")).toEqual({ code: 0, out: "" });
  });

  test("the reporter sends whole lines only, in pieces that end at line ends", async () => {
    const reporter = await importReporter();
    const path = join(tempDir(), "t.jsonl");
    writeFileSync(path, "aaaa\nbbbb\ncccccccccc\npartial");
    const { pieces } = reporter.readPieces(path, 0, 6);
    expect(pieces.map((piece) => piece.data.toString())).toEqual(["aaaa\n", "bbbb\n", "cccccccccc\n"]);
    expect(pieces.map((piece) => piece.offset)).toEqual([0, 5, 10]);
    expect(reporter.readPieces(path, 21).pieces).toEqual([]);
  });
});

describe("Scout Hub mirror", () => {
  test("headers can only point inside the mirror, at Claude's own layout", () => {
    const root = tempDir();
    expect(mirrorPathForHeader(root, header())).toEqual({ path: join(root, "hub-spike", `${SESSION}.jsonl`) });
    expect(mirrorPathForHeader(root, header({ file: `${SESSION}/subagents/agent-abc123.jsonl` }))).toHaveProperty("path");
    expect(mirrorPathForHeader(root, header({ file: `${SESSION}/subagents/workflows/run-1/agent-abc.jsonl` }))).toHaveProperty("path");
    for (const bad of [
      header({ label: ".." }),
      header({ label: "a/b" }),
      header({ file: `../${SESSION}.jsonl` }),
      header({ file: "other.jsonl" }),
      header({ file: `${SESSION}/subagents/workflows/../agent-abc.jsonl` }),
      header({ sessionId: "../x" }),
      header({ offset: -1 }),
      { ...header(), kind: "something-else" } as unknown as HubChunkHeader,
    ]) {
      expect(mirrorPathForHeader(root, bad)).toHaveProperty("reason");
    }
  });

  test("chunks append in order; repeats are skipped and gaps wait", () => {
    const root = tempDir();
    const path = join(root, "hub-spike", `${SESSION}.jsonl`);
    expect(applyChunkToMirror(root, header({ offset: 4 }), Buffer.from("two\n"))).toMatchObject({ outcome: "gap", have: 0 });
    expect(applyChunkToMirror(root, header(), Buffer.from("one\n"))).toMatchObject({ outcome: "appended", bytes: 4 });
    expect(applyChunkToMirror(root, header({ offset: 4 }), Buffer.from("two\n"))).toMatchObject({ outcome: "appended" });
    expect(applyChunkToMirror(root, header(), Buffer.from("one\n"))).toMatchObject({ outcome: "duplicate" });
    // A reporter that lost its place resends from 0: only the new tail is written.
    expect(applyChunkToMirror(root, header(), Buffer.from("one\ntwo\nthree\n"))).toMatchObject({ outcome: "appended", bytes: 6 });
    expect(applyChunkToMirror(root, header({ offset: 14 }), Buffer.from("no newline"))).toMatchObject({ outcome: "rejected" });
    expect(readFileSync(path, "utf8")).toBe("one\ntwo\nthree\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("scout hub connect claude-code", () => {
  const config = { v: 1 as const, inbox: "https://inbox.example", readToken: "shr_read", writeToken: "shw_write", createdAt: "" };

  test("it writes the reporter and gated hooks, keeps other hooks, and is idempotent", () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, ".claude"));
    const theirs = { matcher: "Bash", hooks: [{ type: "command", command: "echo theirs" }] };
    writeFileSync(join(repo, ".claude", "settings.json"), JSON.stringify({ model: "x", hooks: { PostToolUse: [theirs] } }));
    const keys = generateHubKeyPair();

    const first = connectClaudeCode({ repoRoot: repo, config, recipientPublicKey: keys.publicKey, recipientPqPublicKey: keys.pqPublicKey });
    expect(first.label).toBe(repo.split("/").pop()!.replace(/^[.-]+/u, ""));
    expect(first.changed.sort()).toEqual([".claude/scout/hub.json", ".claude/scout/report.mjs", ".claude/settings.json"]);
    expect(readFileSync(join(repo, ".claude", "scout", "report.mjs"), "utf8")).toBe(REPORTER_SOURCE);
    const hub = JSON.parse(readFileSync(join(repo, ".claude", "scout", "hub.json"), "utf8"));
    expect(hub).toMatchObject({
      v: 2,
      inbox: config.inbox,
      token: "shw_write",
      recipientPq: Buffer.from(keys.pqPublicKey!).toString("base64url"),
      reporter: { version: REPORTER_VERSION, sha256: reporterSha256() },
    });
    expect(JSON.stringify(hub)).not.toContain("shr_read");
    const settings = JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"));
    expect(settings.model).toBe("x");
    expect(settings.hooks.PostToolUse).toEqual([theirs, { hooks: [{ type: "command", command: reporterCommand("flush") }] }]);
    expect(settings.hooks.Stop[0].hooks[0].command).toContain('[ "$CLAUDE_CODE_REMOTE" = true ] && node');

    expect(connectClaudeCode({ repoRoot: repo, config, recipientPublicKey: keys.publicKey, recipientPqPublicKey: keys.pqPublicKey }).changed).toEqual([]);

    disconnectClaudeCode(repo);
    expect(JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"))).toEqual({ model: "x", hooks: { PostToolUse: [theirs] } });
  });

  test("it refuses a folder that is not a repo root, and broken settings", () => {
    const keys = generateHubKeyPair();
    expect(() => connectClaudeCode({ repoRoot: tempDir(), config, recipientPublicKey: keys.publicKey })).toThrow(/git repository/);
    const repo = tempDir();
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, ".claude"));
    writeFileSync(join(repo, ".claude", "settings.json"), "{ not json");
    expect(() => connectClaudeCode({ repoRoot: repo, config, recipientPublicKey: keys.publicKey })).toThrow(/not valid JSON/);
  });
});

describe("Claude source with a hub mirror", () => {
  test("a mirrored cloud session is discovered under its repo label", async () => {
    const local = tempDir();
    const mirror = tempDir();
    process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT = local;
    process.env.OPENSCOUT_HUB_CLAUDE_MIRROR_ROOT = mirror;
    mkdirSync(join(mirror, "hub-spike"), { recursive: true });
    const line = JSON.stringify({ type: "user", sessionId: SESSION, cwd: "/home/user/repo", timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } });
    const path = join(mirror, "hub-spike", `${SESSION}.jsonl`);
    writeFileSync(path, `${line}\n`);

    const found = await ClaudeSource.discoverTranscripts([], "shallow");
    const cloud = found.find((transcript) => transcript.sessionId === SESSION);
    expect(cloud).toMatchObject({ project: "hub-spike", cwd: "/home/user/repo", transcriptPath: path });
    expect(ClaudeSource.findTranscript?.(SESSION)).toMatchObject({ project: "hub-spike" });
    expect(createHistorySessionSnapshot({ path, content: `${line}\n` }).snapshot.session).toMatchObject({
      adapterType: "claude-code", name: "hub-spike",
    });
    expect(await readSessionFileScan({ home: tempDir(), maxAgeDays: 1, limit: 5 })).toEqual([
      expect.objectContaining({ path, project: "hub-spike", agent: "claude-code" }),
    ]);
  });
});
