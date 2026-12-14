import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenCodeSource } from "./opencode-source.js";
import { __testing as tail, readTailEventsForSession } from "./service.js";
import type { DiscoveredTranscript, TailContext, TailEvent } from "./types.js";

const ENV_KEYS = [
  "OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT",
  "OPENSCOUT_TAIL_OPENCODE_DB",
  "OPENSCOUT_TAIL_DISCOVERY_WINDOW_MS",
  "OPENSCOUT_TAIL_DISCOVERY_LIMIT",
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let dataDir = "";
let dbPath = "";

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "openscout-opencode-store-"));
  dbPath = join(dataDir, "opencode.db");
  process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT = join(dataDir, "storage");
  delete process.env.OPENSCOUT_TAIL_OPENCODE_DB;
  process.env.OPENSCOUT_TAIL_DISCOVERY_WINDOW_MS = String(60 * 60 * 1000);
  process.env.OPENSCOUT_TAIL_DISCOVERY_LIMIT = "20";
});

afterEach(() => {
  tail.clearWatchers();
  tail.resetTailEventBuffers();
  rmSync(dataDir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

function createV2Store(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`CREATE TABLE session_v2 (
    id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
    directory text NOT NULL, title text, version text NOT NULL,
    time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer)`);
  db.exec(`CREATE TABLE session_message (
    id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
    time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)`);
  db.exec("CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq)");
  return db;
}

function addSession(db: Database, id: string, directory: string, title: string, updatedAt: number, parentId: string | null = null): void {
  db.query(`INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
    VALUES (?, 'prj_fixture', ?, ?, ?, ?, '2.0.0', ?, ?)`).run(id, parentId, id, directory, title, updatedAt - 1_000, updatedAt);
}

function addRow(db: Database, sessionId: string, id: string, seq: number, type: string, data: unknown, at: number): void {
  db.query(`INSERT OR REPLACE INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, sessionId, type, seq, at, at, JSON.stringify(data));
}

function context(transcript: DiscoveredTranscript): TailContext {
  return {
    process: {
      pid: 0,
      ppid: 0,
      command: "opencode",
      etime: "",
      cwd: transcript.cwd,
      harness: "unattributed",
      parentChain: [],
      source: "opencode",
    },
    transcript,
    transcriptPath: transcript.transcriptPath,
    lineOffset: 0,
  };
}

function parse(transcript: DiscoveredTranscript): TailEvent[] {
  const parsed = OpenCodeSource.parseFile?.("", context(transcript));
  return Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
}

function seedTurns(db: Database, sessionId: string, start: number): void {
  addRow(db, sessionId, "msg_user", 1, "user", { text: "List the fixture files", time: { created: start } }, start);
  addRow(db, sessionId, "msg_assistant", 2, "assistant", {
    agent: "build",
    model: { id: "fixture-model", providerID: "fixture" },
    content: [
      { type: "reasoning", id: "prt_reason", text: "Look at the folder first", time: { created: start + 10, completed: start + 20 } },
      {
        type: "tool",
        id: "call_ls",
        name: "bash",
        state: {
          status: "completed",
          input: { command: "ls fixtures", description: "List fixture files" },
          content: [{ type: "text", text: "alpha.txt\nbeta.txt" }],
          metadata: { exit: 0 },
        },
        time: { created: start + 30, ran: start + 40, completed: start + 50 },
      },
      {
        type: "tool",
        id: "call_read",
        name: "read",
        state: { status: "error", input: { filePath: "/fixture/missing.txt" }, error: { type: "tool.execution", message: "File not found" } },
        time: { created: start + 60, ran: start + 61, completed: start + 62 },
      },
      { type: "text", id: "prt_answer", text: "Two fixture files: alpha and beta", time: { created: start + 70, completed: start + 80 } },
    ],
    finish: "stop",
    time: { created: start + 5, completed: start + 90 },
  }, start + 90);
  addRow(db, sessionId, "msg_idle", 3, "idle", { outcome: "succeeded", time: { created: start + 95 } }, start + 95);
}

describe("OpenCode SQLite store", () => {
  test("discovers sessions from session_v2 and keys each by its own id", () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    addSession(db, "ses_alpha", "/fixture/alpha", "Alpha fixture", now - 1_000);
    addSession(db, "ses_beta", "/fixture/beta", "Beta fixture", now - 2_000, "ses_alpha");
    addSession(db, "ses_old", "/fixture/old", "Old fixture", now - 3 * 60 * 60 * 1000);
    seedTurns(db, "ses_alpha", now - 5_000);
    db.close();

    const transcripts = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
    expect(transcripts.map((transcript) => transcript.sessionId)).toEqual(["ses_alpha", "ses_beta"]);
    const [alpha, beta] = transcripts;
    expect(alpha).toMatchObject({
      source: "opencode",
      transcriptPath: dbPath,
      cwd: "/fixture/alpha",
      project: "alpha",
      title: "Alpha fixture",
      size: 3,
    });
    expect(beta).toMatchObject({ transcriptPath: dbPath, parentSessionId: "ses_alpha", size: 0 });

    // Both sessions share one file, but each fingerprints its own rows.
    expect(OpenCodeSource.readStoreState?.(alpha!)).toMatchObject({ size: 3, watchPath: `${dbPath}-wal` });
    expect(OpenCodeSource.readStoreState?.(beta!)).toMatchObject({ size: 0 });
  });

  test("maps user text, reasoning, tool calls, tool results and assistant text", () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    addSession(db, "ses_alpha", "/fixture/alpha", "Alpha fixture", now);
    seedTurns(db, "ses_alpha", now - 5_000);
    db.close();

    const transcript = (OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[])[0]!;
    const events = parse(transcript);

    expect(events.map((event) => [event.kind, event.summary])).toEqual([
      ["user", "List the fixture files"],
      ["system", "[thinking] Look at the folder first"],
      ["tool", "List fixture files"],
      ["tool-result", "List fixture files -> res: alpha.txt beta.txt (2 lines)"],
      ["tool", "read fixture/missing.txt"],
      ["tool-result", "read fixture/missing.txt -> res: File not found"],
      ["assistant", "Two fixture files: alpha and beta"],
    ]);
    expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
    expect(events.every((event) => event.sessionId === "ses_alpha" && event.source === "opencode")).toBe(true);
    expect(events.find((event) => event.kind === "assistant")?.model).toBe("fixture-model");
    expect(events[2]?.raw).toMatchObject({ tool_name: "bash", tool_use_id: "call_ls", input: { command: "ls fixtures" } });
    expect(events[5]?.raw).toMatchObject({ tool_use_id: "call_read", status: "error", error: "File not found" });
  });

  test("holds back items that are still streaming", () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    addSession(db, "ses_live", "/fixture/live", "Live fixture", now);
    addRow(db, "ses_live", "msg_live", 1, "assistant", {
      model: { id: "fixture-model" },
      content: [
        { type: "tool", id: "call_wait", name: "bash", state: { status: "running", input: { command: "sleep 1" } }, time: { created: now, ran: now } },
        { type: "text", id: "prt_partial", text: "Half a senten", time: { created: now } },
      ],
      time: { created: now },
    }, now);
    db.close();

    const transcript = OpenCodeSource.findTranscript!("ses_live")!;
    expect(parse(transcript).map((event) => event.kind)).toEqual(["tool"]);
  });

  test("findTranscript locates a session outside the discovery window", () => {
    const db = createV2Store(dbPath);
    addSession(db, "ses_archive", "/fixture/archive", "Archived fixture", Date.now() - 10 * 24 * 60 * 60 * 1000);
    seedTurns(db, "ses_archive", Date.now() - 10 * 24 * 60 * 60 * 1000);
    db.close();

    expect(OpenCodeSource.discoverTranscripts([])).toEqual([]);
    const found = OpenCodeSource.findTranscript!("ses_archive");
    expect(found).toMatchObject({ sessionId: "ses_archive", transcriptPath: dbPath, cwd: "/fixture/archive" });
    expect(parse(found!).some((event) => event.summary === "Two fixture files: alpha and beta")).toBe(true);
    expect(OpenCodeSource.findTranscript!("ses_absent")).toBeNull();
  });

  test("reads OpenCode 1.x SQLite tables when session_v2 is absent", () => {
    const now = Date.now();
    const db = new Database(dbPath, { create: true });
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
      directory text NOT NULL, title text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL)`);
    db.exec("CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
    db.exec("CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
    db.query("INSERT INTO session VALUES ('ses_v1', 'prj', NULL, 'v1', '/fixture/v1', 'V1 fixture', '1.0.0', ?, ?)").run(now - 1_000, now);
    db.query("INSERT INTO message VALUES ('msg_a', 'ses_v1', ?, ?, ?)").run(now - 900, now - 900, JSON.stringify({ role: "user", time: { created: now - 900 } }));
    db.query("INSERT INTO part VALUES ('prt_a', 'msg_a', 'ses_v1', ?, ?, ?)").run(now - 900, now - 900, JSON.stringify({ type: "text", text: "Hello from 1.x" }));
    db.query("INSERT INTO message VALUES ('msg_b', 'ses_v1', ?, ?, ?)").run(now - 800, now - 700, JSON.stringify({ role: "assistant", time: { created: now - 800, completed: now - 700 } }));
    db.query("INSERT INTO part VALUES ('prt_b', 'msg_b', 'ses_v1', ?, ?, ?)").run(now - 800, now - 700, JSON.stringify({ type: "text", text: "Reply from 1.x" }));
    db.close();

    const transcript = (OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[])[0]!;
    expect(transcript).toMatchObject({ sessionId: "ses_v1", transcriptPath: dbPath, size: 4 });
    expect(parse(transcript).map((event) => [event.kind, event.summary])).toEqual([
      ["user", "Hello from 1.x"],
      ["assistant", "Reply from 1.x"],
    ]);
  });

  test("keeps the JSON storage tree for older installs and prefers SQLite for a migrated session", () => {
    const now = Date.now();
    const storageRoot = process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT!;
    const writeJsonSession = (id: string) => {
      mkdirSync(join(storageRoot, "session", "global"), { recursive: true });
      mkdirSync(join(storageRoot, "message", id), { recursive: true });
      mkdirSync(join(storageRoot, "part", `msg_${id}`), { recursive: true });
      writeFileSync(join(storageRoot, "session", "global", `${id}.json`), JSON.stringify({ id, directory: "/fixture/json", title: "JSON fixture", time: { created: now, updated: now } }));
      writeFileSync(join(storageRoot, "message", id, `msg_${id}.json`), JSON.stringify({ id: `msg_${id}`, sessionID: id, role: "user", time: { created: now } }));
      writeFileSync(join(storageRoot, "part", `msg_${id}`, "prt.json"), JSON.stringify({ id: "prt", messageID: `msg_${id}`, type: "text", text: "From the JSON tree" }));
    };
    writeJsonSession("ses_json");

    // No database at all: the JSON tree is still read.
    let transcripts = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
    expect(transcripts.map((transcript) => transcript.sessionId)).toEqual(["ses_json"]);
    const jsonPath = transcripts[0]!.transcriptPath;
    expect(jsonPath.endsWith("ses_json.json")).toBe(true);
    expect(OpenCodeSource.readStoreState?.(transcripts[0]!)).toBeUndefined();
    const parsed = OpenCodeSource.parseFile?.(readFileSync(jsonPath, "utf8"), context(transcripts[0]!));
    expect((Array.isArray(parsed) ? parsed : [])[0]?.summary).toBe("From the JSON tree");
    expect(OpenCodeSource.findTranscript!("ses_json")?.transcriptPath).toBe(jsonPath);

    // The same session migrated into SQLite is read from SQLite only.
    const db = createV2Store(dbPath);
    addSession(db, "ses_json", "/fixture/json", "JSON fixture", now);
    addRow(db, "ses_json", "msg_sql", 1, "user", { text: "From SQLite", time: { created: now } }, now);
    db.close();
    transcripts = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.transcriptPath).toBe(dbPath);
    expect(parse(transcripts[0]!)[0]?.summary).toBe("From SQLite");
  });

  test("an unreadable store yields nothing instead of throwing", () => {
    writeFileSync(dbPath, "not a database");
    expect(OpenCodeSource.discoverTranscripts([])).toEqual([]);
    expect(OpenCodeSource.findTranscript!("ses_any")).toBeNull();
    const transcript: DiscoveredTranscript = {
      source: "opencode", transcriptPath: dbPath, sessionId: "ses_any", cwd: null, project: "", harness: "unattributed", mtimeMs: 0, size: 0,
    };
    expect(OpenCodeSource.readStoreState?.(transcript)).toBeNull();
    expect(parse(transcript)).toEqual([]);
  });

  test("the tail watches each session in the shared file by its own rows", async () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    addSession(db, "ses_alpha", "/fixture/alpha", "Alpha fixture", now);
    addSession(db, "ses_beta", "/fixture/beta", "Beta fixture", now);
    addRow(db, "ses_alpha", "msg_a1", 1, "user", { text: "Alpha asks", time: { created: now } }, now);
    addRow(db, "ses_beta", "msg_b1", 1, "user", { text: "Beta asks", time: { created: now } }, now);

    const discovered = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
    const alpha = discovered.find((transcript) => transcript.sessionId === "ses_alpha")!;
    const beta = discovered.find((transcript) => transcript.sessionId === "ses_beta")!;
    const proc = context(alpha).process;
    const alphaKey = await tail.installWatcher({ source: OpenCodeSource, process: proc, transcript: alpha });
    const betaKey = await tail.installWatcher({ source: OpenCodeSource, process: proc, transcript: beta });
    expect(alphaKey).not.toBe(betaKey);

    await tail.pumpWatcher(alphaKey);
    await tail.pumpWatcher(betaKey);
    expect(tail.snapshotSessionEvents("ses_alpha", "opencode", 50).map((event) => event.summary)).toEqual(["Alpha asks"]);
    expect(tail.snapshotSessionEvents("ses_beta", "opencode", 50).map((event) => event.summary)).toEqual(["Beta asks"]);

    // A WAL write the main file has not seen yet still reaches the session.
    const mainFileSize = statSync(dbPath).size;
    addRow(db, "ses_alpha", "msg_a2", 2, "assistant", {
      content: [{ type: "text", id: "prt", text: "Alpha answered", time: { created: now + 1, completed: now + 2 } }],
      time: { created: now + 1, completed: now + 2 },
    }, now + 2);
    expect(statSync(dbPath).size).toBe(mainFileSize);
    await tail.pumpWatcher(alphaKey);
    await tail.pumpWatcher(betaKey);
    expect(tail.snapshotSessionEvents("ses_alpha", "opencode", 50).map((event) => event.summary)).toEqual(["Alpha asks", "Alpha answered"]);
    expect(tail.snapshotSessionEvents("ses_beta", "opencode", 50).map((event) => event.summary)).toEqual(["Beta asks"]);
    db.close();
  });

  test("session history reads a store-backed session found by id", async () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    addSession(db, "ses_history", "/fixture/history", "History fixture", now);
    seedTurns(db, "ses_history", now - 5_000);
    db.close();

    const result = await readTailEventsForSession("ses_history", {
      discovery: { generatedAt: now, processes: [], transcripts: [], totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 0 } },
      includeAllSources: true,
    });
    expect(result?.transcript.sessionId).toBe("ses_history");
    expect(result?.events.map((event) => event.kind)).toEqual(["user", "system", "tool", "tool-result", "tool", "tool-result", "assistant"]);
  });
});
