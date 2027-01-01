import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MEMORY_RADAR_SCHEMA, memoryRadarHeaderByteLength, type MemoryRadarHeader } from "@openscout/protocol";
import { scoutBuiltinValueFlags } from "../command-help.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import type { ScoutCommandContext } from "../context.ts";
import { createScoutOutput, type ScoutOutputMode } from "../output.ts";
import { runMemoryCommand } from "./memory.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scout-memory-cli-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], mode: ScoutOutputMode = "json", env: NodeJS.ProcessEnv = {}, isTty = false): Promise<string> {
  const lines: string[] = [];
  const stdout = (line: string) => lines.push(line);
  const context: ScoutCommandContext = {
    cwd: dir,
    env: { OPENSCOUT_HOME: dir, OPENSCOUT_BROKER_URL: "http://127.0.0.1:1", OPENSCOUT_BROKER_SOCKET_PATH: join(dir, "r.sock"), ...env },
    stdout,
    stderr: () => {},
    output: createScoutOutput(mode, stdout),
    isTty,
  };
  await runMemoryCommand(context, args);
  return lines.join("\n");
}

type Entry = { id: string; body: string; scope: string; title: string; trust: string; updatedAt: number; ttlAt: number };
type History = { mutations: { mutationId: string; afterRevision: string; undoable: boolean }[] };
type Batch = { batch: { proposals: { id: string }[] }; written: boolean; outputPath: string };
async function json<T = Record<string, unknown>>(args: string[]): Promise<T> {
  return JSON.parse(await run(args)) as T;
}

function seedLegacy() {
  const memory = join(dir, "memory");
  mkdirSync(memory);
  const path = join(memory, "memory.sqlite");
  const db = new Database(path, { create: true });
  try {
    db.exec(`CREATE TABLE memory_entries (
      id TEXT PRIMARY KEY, scope TEXT, title TEXT, body TEXT, tags TEXT, pinned INTEGER,
      trust TEXT, source_ref TEXT, verified_at INTEGER, created_at INTEGER, updated_at INTEGER,
      ttl_at INTEGER, superseded_by TEXT, forgotten_at INTEGER
    )`);
    const insert = db.query(`INSERT INTO memory_entries VALUES
      (?, ?, ?, 'Legacy text', '[]', 0, 'receipt', 'commit abc', 1000, 1000, 1000, NULL, NULL, NULL)`);
    for (let i = 0; i <= 6; i++) insert.run(`mem_${i}`, i === 0 ? "invalid" : "operator", `Note ${i}`);
  } finally {
    db.close();
  }
  return path;
}

describe("scout memory", () => {
  test("help lists every subcommand", async () => {
    const help = await run(["--help"], "plain");
    expect(help).toContain("repo:<owner>/<name>");
    expect(scoutBuiltinValueFlags(["memory", "radar"]).has("--max-headers")).toBe(true);
    expect(shouldEnsureBrokerUptodateForCommand("memory", ["radar", "--fleet"])).toBe(false);
    for (const sub of ["put", "search", "list", "get", "supersede", "forget", "hot-block", "radar", "sync", "migrate", "rebuild", "dream", "proposals"]) {
      expect(help).toContain(`scout memory ${sub}`);
    }
  });

  test("history filters, guarded undo and terminal-only redaction", async () => {
    const put = ["put", "--scope", "operator", "--title", "Note", "--body", "orchard"];
    const { id } = await json<Entry>(put);
    await json(["forget", id]);
    const history = ["history", "--scope", "operator", "--id", id, "--limit", "1"];
    const { mutations } = await json<History>(history);
    expect(mutations).toHaveLength(1);
    const { mutationId, afterRevision } = mutations[0];
    await expect(run(["redact", mutationId], "json", { AI_AGENT: "1" }, true)).rejects.toThrow(/operator terminal/);
    expect((await json(["undo", mutationId, "--if-revision", afterRevision])).forgottenAt).toBeNull();
    await json(["forget", id]);
    const target = (await json<History>(history)).mutations[0].mutationId;
    await run(["redact", target], "json", {}, true);
    await expect(run(["undo", target])).rejects.toThrow(/redacted/);
    await json([...put, "--no-undo"]);
    expect((await json<History>(["history"])).mutations[0].undoable).toBe(false);
  });

  test("policy requires a direct terminal, not claimed identities or a TTY inside a turn", async () => {
    const scope = "room:demo";
    const policy = ["policy", "--scope", scope];
    const put = ["put", "--scope", scope, "--title", "Note", "--body", "text"];
    const terminal = (args: string[], env: NodeJS.ProcessEnv = {}) => run(args, "json", env, true);
    await expect(terminal([...policy, "--freeze", "--unfreeze"])).rejects.toThrow(/usage/);
    await terminal([...policy, "--freeze"]);
    expect(await json<{ scope: string; agentWrites: boolean }>(policy)).toEqual({ scope, agentWrites: false });
    expect(JSON.parse(await terminal(put)).writers.created.kind).toBe("operator");
    for (const env of [{ OPENSCOUT_AGENT: "operator" }, { OPENSCOUT_SESSION_ID: "s" }, { OPENSCOUT_FLIGHT_ID: "f" },
      { OPENSCOUT_REPLY_CONTEXT: "malformed" }, { CODEX_THREAD_ID: "thread" }]) {
      await expect(terminal([...policy, "--unfreeze"], env)).rejects.toThrow(/operator terminal/);
      await expect(terminal(put, env)).rejects.toThrow(/writes frozen/);
    }
    expect((await json(["dream", "--scope", scope, "--dry-run"])).dryRun).toBe(true);
    await terminal([...policy, "--unfreeze"]);
    expect(await json<{ scope: string; agentWrites: boolean }>(policy)).toEqual({ scope, agentWrites: true });
  });

  test("only local live turn claims supply flight references, never reply fields or initiator", async () => {
    const socket = join(dir, "r.sock");
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        const live = req.url === "/v1/access/turn" && JSON.parse(body).credential === "valid";
        res.writeHead(live ? 200 : 403, { "content-type": "application/json" });
        res.end(JSON.stringify({ live, claims: { agentId: "worker", flightId: "flt-1", initiatorId: "operator" } }));
      });
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    try {
      const put = async (credential: string) => JSON.parse(await run(
        ["put", "--scope", "operator", "--title", "Note", "--body", "text"], "json",
        { OPENSCOUT_REPLY_CONTEXT: JSON.stringify({
          mode: "broker_reply", fromAgentId: "a", toAgentId: "operator", conversationId: "c", messageId: "m",
          replyToMessageId: "m", replyPath: "final_response", turn: { credential, flightId: "forged" },
        }) }, true,
      )).writers.created;
      expect(await put("valid")).toEqual({ kind: "flight", agentId: "worker", flightId: "flt-1" });
      expect(await put("invalid")).toEqual({ kind: "agent" });
    } finally {
      server.close();
    }
  });

  test("dream previews by default, accepts all draft shapes and queues only on --write", async () => {
    const scope = "repo:team/demo";
    const args = ["dream", "--scope", scope, "--days", "2", "--max", "1"];
    const input = join(dir, "draft.json");
    const from = [...args, "--from", "draft.json"];
    const draft = {
      schema: "scout.memory-proposal/v1", scope, id: "id\u202e\x1b[31m", title: "Note\u2066\n\x1b[2J", kind: "keep_clue",
      body: "Remember this", generatedAt: Date.now(), expiresAt: Date.now() + 60_000,
      evidence: [{ kind: "session", ref: "abc" }],
    };
    writeFileSync(input, JSON.stringify([{ ...draft, ["__proto__"]: {} }]));
    await expect(run([...from, "--write"])).rejects.toThrow(/unknown fields/);
    writeFileSync(input, JSON.stringify(draft));
    const preview = await json<Batch>([...from, "--json"]);
    expect(preview).toMatchObject({ dryRun: true, written: false, outputPath: null });
    expect(preview.batch.proposals[0].id).toBe(draft.id);
    writeFileSync(input, JSON.stringify([draft, { ...draft, id: "extra" }]));
    const plain = await run([...from, "--dry-run"], "plain");
    expect(plain).toContain("1 proposal, 1 skipped");
    expect(plain).toContain("Dry run: nothing written. Run with --write to queue for operator review.");
    expect(plain).not.toMatch(/[\x1b\u202e\u2066]/);
    expect(readdirSync(dir)).toEqual(["draft.json"]);
    writeFileSync(input, JSON.stringify(preview.batch));
    const result = await json<Batch>([...from, "--write", "--json"]);
    expect(result.written).toBe(true);
    expect(JSON.parse(readFileSync(result.outputPath, "utf8"))).toEqual(result.batch);
    expect((await json(["proposals", "--scope", scope, "--json"])).proposals).toEqual(result.batch.proposals);
    expect((await json(["proposals", "--scope", "role:test"])).proposals).toEqual([]);
    const list = await run(["proposals"], "plain");
    expect(list).toMatch(/id.*keep_clue.*Note.*evidence: 1.*expires:/);
    expect(list).not.toMatch(/[\x1b\u202e\u2066]/);
    expect(list).toContain("Note���[2J");
    expect(await json<Batch>([...from, "--write"])).toMatchObject({ written: false, skipped: 1 });
    expect(existsSync(join(dir, "cache"))).toBe(false);
  });

  test("dream without --from mines local entries and reports the queued path", async () => {
    await json<Entry>(["put", "--scope", "room:demo", "--title", "Note", "--body", "Text", "--ttl-hours", "1"]);
    const output = await run(["dream", "--scope", "room:demo", "--write"], "plain");
    expect(output).toContain("promote_concept");
    expect(output).toContain(join(dir, "memory", "proposals", "dream-"));
  });

  test("reject conflicting flags, unsafe files and invalid drafts before queuing", async () => {
    const args = ["dream", "--scope", "repo:demo", "--write"];
    await expect(run([...args, "--dry-run"])).rejects.toThrow(/mutually exclusive/);
    await expect(run(["dream"])).rejects.toThrow(/requires --scope/);
    await expect(run(["proposals", "--write"])).rejects.toThrow(/unknown flag/);
    await expect(run(["proposals", "--scope", "operator"])).rejects.toThrow(/scope/);
    await expect(run([...args, "--from="])).rejects.toThrow(/--from requires a non-empty path/);
    const path = join(dir, "draft");
    symlinkSync(path, join(dir, "link"));
    writeFileSync(path, "[]");
    for (const file of ["link", "."]) await expect(run([...args, "--from", file])).rejects.toThrow(/regular file/);
    writeFileSync(path, " ".repeat(262145));
    await expect(run([...args, "--from", "draft"])).rejects.toThrow(/262144/);
    writeFileSync(path, JSON.stringify([{ id: "bad" }]));
    await expect(run([...args, "--from", "draft"])).rejects.toThrow(/evidence/);
    expect(existsSync(join(dir, "memory"))).toBe(false);
  });

  test("local radar reads all store scopes without migration and never advances past clipped headers", async () => {
    const legacy = seedLegacy();
    const args = ["radar", "--scope", "operator"];
    expect(await json(args)).toMatchObject({ mode: "local", headers: [], truncated: false });
    expect(readdirSync(join(dir, "memory"))).toEqual(["memory.sqlite"]);
    expect(existsSync(join(dir, "cache"))).toBe(false);
    rmSync(legacy);
    const project = ["radar", "--scope", "project:demo"];
    const entry = await json<Entry>(["put", "--scope", "project:demo", "--title", "Note", "--body", "private π", "--ttl-hours", "1"]);
    const page = await json<{ nextCursor: string; bytes: number }>([...project, "--json"]);
    expect(page).toMatchObject({ scope: entry.scope, nextCursor: String(entry.updatedAt), truncated: false,
      headers: [{ pointer: entry.id, title: entry.title, trust: entry.trust, updatedAt: entry.updatedAt,
        bytes: Buffer.byteLength(entry.body), expiresAt: entry.ttlAt }] });
    expect(JSON.stringify(page)).not.toContain(entry.body);
    expect((await json([...project, "--since", page.nextCursor])).headers).toEqual([]);
    const clipped = await json([...project, "--max-bytes", String(page.bytes - 1)]);
    expect(clipped).toMatchObject({ headers: [], bytes: 0, truncated: true });
    expect(clipped.nextCursor).toBeUndefined();
    const plain = await run(project, "plain");
    expect(plain).toContain(`nextCursor=${entry.updatedAt}`);
    expect(plain).toContain(`pointer=${entry.id}`);
    expect(plain).not.toContain("hostId=");
    await json<Entry>(["put", "--scope", "project:demo", "--title", "Another", "--body", "another"]);
    const limited = await json([...project, "--max-headers=1"]);
    expect(limited.headers).toHaveLength(1);
    expect(limited.truncated).toBe(true);
    expect(limited.nextCursor).toBeUndefined();
  });

  test("fleet radar reports every host even without headers and prints only safe single-line fields", async () => {
    const scope = "room:notes";
    const hosts = [
      { hostId: "one", status: "live", digestCount: 1 },
      { hostId: "two", status: "cloud_fallback", ageMs: 3210, digestCount: 0 },
      { hostId: "three", status: "unreachable", digestCount: 0 },
    ];
    const header: MemoryRadarHeader = {
      scope, id: "mem_1", hostId: "one", pointer: "mem_1", kind: "concept", title: "Note\u202e", summary: "",
      trust: "receipt", writtenAt: 123, bytes: 9, expiresAt: 456, contentSha256: "a".repeat(64),
    };
    const headers = [header];
    const totalBytes = memoryRadarHeaderByteLength(header);
    const server = Bun.serve({ unix: join(dir, "r.sock"), fetch: () => Response.json({
      schema: MEMORY_RADAR_SCHEMA, scope, hosts, headers, totalBytes, truncated: false, nextCursor: "123",
    }) });
    try {
      const args = ["radar", "--fleet", "--scope", scope, "--since", "0", "--max-bytes", "500", "--timeout", "300"];
      expect(await json([...args, "--json"])).toMatchObject({ mode: "fleet", scope, hosts, headers, bytes: totalBytes });
      const output = await run(args, "plain");
      expect(output).toContain(`scope=room:notes headers=1 bytes=${totalBytes}/500 truncated=false nextCursor=123`);
      expect(output).toContain("host=one live");
      expect(output).toContain("cloud_fallback stale age=3210ms");
      expect(output).toContain("host=three unreachable");
      expect(output).toContain("pointer=mem_1 hostId=one  Note");
      expect(output).toContain("trust=receipt updatedAt=123 bytes=9 expiresAt=456");
      expect(output).not.toContain("\u202e");
      expect(output.split("\n")).toHaveLength(5);
    } finally { server.stop(true); }
  });

  test("radar requires one scope, refuses private fleet scopes and rejects ambiguous flags", async () => {
    for (const scope of ["operator", "project:demo", "repo:demo,room:notes"]) {
      await expect(run(["radar", "--fleet", "--scope", scope])).rejects.toThrow("Fleet memory radar requires");
    }
    await expect(run(["radar"])).rejects.toThrow("requires --scope");
    for (const args of [
      ["--scope", "room:other"], ["--since", "oops"], ["--max-headers", "101"], ["--max-bytes", "0"],
      ["--max-headers", "1e1"], ["--max-bytes", "0x100"], ["--timeout", "+50", "--fleet"],
      ["--fleet", "--timeout", "5001"], ["--timeout", "200"], ["--limit", "1"],
    ]) await expect(run(["radar", "--scope", "room:notes", ...args])).rejects.toThrow(/--|cursor/);
    await expect(run(["radar", "--scope", "room:notes", "--fleet"])).rejects.toThrow("unreachable");
    await expect(run(["list", "--fleet"])).rejects.toThrow("unknown flag");
  });

  test("migrate previews only exportable rows without creating files or opening the cache", async () => {
    expect(await json(["migrate"])).toMatchObject({ found: false, dryRun: true, total: 0, sample: [] });
    expect(readdirSync(dir)).toEqual([]);
    const legacy = seedLegacy();
    const original = readFileSync(legacy);
    const preview = await json<{ sample: unknown[]; failures: {reason:string}[] }>(["migrate", "--json"]);
    expect(preview).toMatchObject({
      found: true, dryRun: true, total: 7, written: 6, skipped: 0, failed: 1, markerPath: null,
      entriesDir: join(dir, "memory", "entries"),
    });
    expect(preview.sample).toHaveLength(5);
    expect(preview.sample[0]).toMatchObject({ id: "mem_1", scope: "operator", title: "Note 1" });
    expect(preview.failures).toMatchObject([{ id: "mem_0", scope: "invalid" }]);
    expect(preview.failures[0].reason).toContain("invalid memory scope");
    const plain = await run(["migrate", "--dry-run"], "plain");
    expect(plain).toMatch(/Dry run: would export 6 of 7.*0 skipped, 1 failed/);
    expect(plain).toContain(`mem_0  invalid: ${preview.failures[0].reason}`);
    await expect(run(["migrate", "--dry-run", "--apply"])).rejects.toThrow(/usage/);
    await expect(run(["rebuild", "--apply"])).rejects.toThrow(/usage/);
    expect(readdirSync(dir)).toEqual(["memory"]);
    expect(readdirSync(join(dir, "memory"))).toEqual(["memory.sqlite"]);
    expect(readFileSync(legacy)).toEqual(original);
  });

  test("migrate --apply keeps the backup and never overwrites an exported entry", async () => {
    const legacy = seedLegacy();
    const original = readFileSync(legacy);
    const report = await json<{ entriesDir: string }>(["migrate", "--apply", "--json"]);
    expect(report).toMatchObject({ dryRun: false, written: 6, skipped: 0, failed: 1, markerPath: null, backupPath: legacy });
    const file = join(report.entriesDir, "operator", "mem_1.md");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("migratedFrom: legacy-sqlite");
    writeFileSync(file, text.replace("Legacy text", "Edited text"));
    expect(await json(["migrate", "--apply"])).toMatchObject({ written: 0, skipped: 6, failed: 1, sample: [] });
    expect(await run(["migrate", "--apply"], "plain")).toContain("kept untouched as backup");
    expect(readFileSync(legacy)).toEqual(original);
    expect(await json(["get", "mem_1"])).toMatchObject({ body: "Edited text", sourceRef: "commit abc" });
  });

  test("rebuild only indexes Markdown, restores a deleted cache and reports malformed files", async () => {
    seedLegacy();
    expect(await json(["rebuild"])).toMatchObject({ indexed: 0, skipped: [] });
    expect(readdirSync(join(dir, "memory"))).toEqual(["memory.sqlite"]);
    await json(["migrate", "--apply"]);
    await json<{ entries: Entry[] }>(["list"]);
    const cachePath = join(dir, "cache", "memory", "index.sqlite");
    expect(existsSync(cachePath)).toBe(true);
    rmSync(join(dir, "cache"), { recursive: true });
    const file = join("entries", "bad.md");
    writeFileSync(join(dir, "memory", file), "not an entry");
    expect(await json(["rebuild", "--json"])).toMatchObject({
      indexed: 6, cachePath, skipped: [{ file, reason: expect.any(String) }],
    });
    expect(existsSync(cachePath)).toBe(true);
    expect((await json<{ hits: Entry[] }>(["search", "Legacy"])).hits).toHaveLength(6);
    expect(await run(["rebuild"], "plain")).toContain(`${file}: `);
  });

  test("put, list and search distinguish repo, workspace and room scopes with the same slug", async () => {
    const scopes = ["repo:demo", "repo:demo/scout", "workspace:demo", "room:demo"];
    for (const scope of scopes) await json<Entry>(["put", "--scope", scope, "--title", "Shared", "--body", "Note"]);
    for (const scope of scopes) {
      expect((await json<{ entries: Entry[] }>(["list", "--scope", scope])).entries).toMatchObject([{ scope }]);
      expect((await json<{ hits: Entry[] }>(["search", "Shared", "--scope", scope])).hits).toMatchObject([{ scope }]);
    }
  });

  test("put, get, list and search round-trip through Markdown and the index", async () => {
    const entry = await json<Entry>(["put", "--scope", "project:scout", "--title", "Dev ports", "--body", "Runtime on 24400.",
      "--tags", "ports,dev", "--pinned", "--source", "commit abc123", "--trust", "receipt"]);
    expect(entry).toMatchObject({ scope: "project:scout", title: "Dev ports", tags: ["ports", "dev"], pinned: true, trust: "receipt", sourceRef: "commit abc123" });

    expect(await json(["get", entry.id])).toEqual({ ...entry, revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect((await json<{ entries: Entry[] }>(["list", "--scope", "project:scout"])).entries.map((e) => e.id)).toEqual([entry.id]);
    expect((await json<{ entries: Entry[] }>(["list", "--scope", "operator"])).entries).toEqual([]);
    const search = await json<{ hits: Entry[]; query: string }>(["search", "runtime", "24400", "--limit", "5"]);
    expect(search.query).toBe("runtime 24400");
    expect(search.hits.map((h) => h.id)).toEqual([entry.id]);
  });

  test("--ttl-hours sets an expiry", async () => {
    const before = Date.now();
    const entry = await json<Entry>(["put", "--scope", "operator", "--title", "t", "--body", "b", "--ttl-hours", "2"]);
    expect(entry.ttlAt).toBeGreaterThanOrEqual(before + 2 * 3_600_000);
  });

  test("supersede and forget", async () => {
    const old = await json<Entry>(["put", "--scope", "operator", "--title", "Editor", "--body", "vim"]);
    const { revision } = await json<{ revision: string }>(["get", old.id]);
    const result = await json<{ entry: Entry; superseded: { supersededBy: string } }>(["supersede", old.id, "--if-revision", revision, "--title", "Editor", "--body", "helix", "--source", "operator"]);
    expect(result.superseded.supersededBy).toBe(result.entry.id);
    expect((await json<{ entries: Entry[] }>(["list"])).entries.map((e) => e.id)).toEqual([result.entry.id]);
    expect((await json<{ entries: Entry[] }>(["list", "--include-superseded"])).entries.length).toBe(2);
    expect((await json<{ hits: Entry[] }>(["search", "vim", "--include-superseded"])).hits.map((h) => h.id)).toEqual([old.id]);

    await expect(run(["forget", result.entry.id, "--if-revision", revision])).rejects.toThrow(/read it again/);
    const forgotten = await json(["forget", result.entry.id]);
    expect(forgotten.forgottenAt).toEqual(expect.any(Number));
    expect((await json<{ entries: Entry[] }>(["list"])).entries).toEqual([]);
  });

  test("hot-block takes several scopes and a byte cap", async () => {
    await json<Entry>(["put", "--scope", "operator", "--title", "Op", "--body", "operator note"]);
    await json<Entry>(["put", "--scope", "role:reviewer", "--title", "Rev", "--body", "reviewer note"]);
    const block = await json<Record<string, unknown> & { entryIds: string[] }>(["hot-block", "--scope", "operator", "--scope", "role:reviewer"]);
    expect(block.maxBytes).toBe(1536 + 3072);
    expect(block.text).toContain("## Memory · operator");
    expect(block.text).toContain("## Memory · role:reviewer");
    expect(block.entryIds.length).toBe(2);

    const plain = await run(["hot-block"], "plain");
    expect(plain).toContain("**Op**");
    expect(plain).not.toContain("Rev");

    const capped = await json<Record<string, unknown> & { entryIds: string[] }>(["hot-block", "--scope", "operator", "--max-bytes", "8"]);
    expect(capped.bytes).toBe(0);
  });

  test("sync writes Markdown mirrors", async () => {
    await json<Entry>(["put", "--scope", "operator", "--title", "Op", "--body", "note"]);
    const result = await json(["sync", "--dir", "mirror"]);
    expect(result.dir).toBe(join(dir, "mirror"));
    expect(result.files).toEqual([join(dir, "mirror", "operator.md")]);
    expect(existsSync(join(dir, "mirror", "operator.md"))).toBe(true);
  });

  test("reports invalid input as a CLI error", async () => {
    await expect(run(["put", "--scope", "team:x", "--title", "t", "--body", "b"])).rejects.toThrow(/invalid memory scope/);
    await expect(run(["put", "--scope", "operator", "--title", "t"])).rejects.toThrow(/requires --body/);
    await expect(run(["put", "--scope", "operator", "--title", "t", "--body", "b", "--trust", "guess"])).rejects.toThrow(/invalid trust/);
    await expect(run(["get", "mem_missing"])).rejects.toThrow(/no memory entry/);
    await expect(run(["list", "--scope", "repo:a/b "])).rejects.toThrow(/invalid memory scope/);
    await expect(run(["list", "--bogus"])).rejects.toThrow(/unknown flag/);
    await expect(run(["search", "x", "--limit", "0"])).rejects.toThrow(/positive integer/);
    await expect(run(["teleport"])).rejects.toThrow(/unknown memory subcommand/);
  });
});
