import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OpenCodeSource, OpenCodeTailSource } from "./opencode-source.js";
import {
  __testing as tail,
  INTERNAL_TAIL_SESSION_OFFLINE_SUMMARY,
  readRecentTranscriptEvents,
  readTailEventsForSession,
} from "./service.js";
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
  tail.resetDiscovery();
  tail.resetTranscriptReplayMemo();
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

  test("reads OpenCode controls before clipping previews and keeps original store text", () => {
    const db = createV2Store(dbPath);
    const now = Date.now();
    addSession(db, "ses_marker", "/fixture", "Greetings", now);
    const reminder = "<system-reminder><agent-context>" + "x".repeat(500) + "</agent-context></system-reminder>";
    addRow(db, "ses_marker", "ask", 1, "user", { text: "Say hello.\n\n" + reminder }, now);
    const text = "\n\n<greeting-message />\n### Welcome.";
    addRow(db, "ses_marker", "reply", 2, "assistant", {
      content: [{ type: "text", text, time: { completed: now } }], finish: "stop",
    }, now);
    db.close();
    const [ask, reply] = parse(OpenCodeSource.findTranscript!("ses_marker")!);
    expect(ask).toMatchObject({ summary: "Say hello.", prompt: { words: "Say hello." } });
    expect(reply).toMatchObject({ kind: "assistant", summary: "### Welcome.", raw: { text } });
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
    db.query("INSERT INTO part VALUES ('prt_b', 'msg_b', 'ses_v1', ?, ?, ?)").run(now - 800, now - 700, JSON.stringify({ type: "text", text: "<greeting-message />\nReply from 1.x" }));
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

  test("an unreadable store reports unavailable instead of throwing", () => {
    writeFileSync(dbPath, "not a database");
    expect(OpenCodeSource.discoverTranscripts([])).toEqual([]);
    expect(OpenCodeSource.discoveryAvailability?.()).toBe("unavailable");
    expect(OpenCodeSource.findTranscript!("ses_any")).toBeNull();
    const transcript: DiscoveredTranscript = {
      source: "opencode", transcriptPath: dbPath, sessionId: "ses_any", cwd: null, project: "", harness: "unattributed", mtimeMs: 0, size: 0,
    };
    expect(OpenCodeSource.readStoreState?.(transcript)).toBeNull();
    expect(OpenCodeSource.parseFile?.("", context(transcript))).toBeNull();
    expect(parse(transcript)).toEqual([]);
  });

  test("mixed-schema stores preserve v1-only sessions while preferring v2 for migrated ones", () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
      directory text NOT NULL, title text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL)`);
    db.exec("CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
    db.exec("CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");

    // v2-only session
    addSession(db, "ses_v2_only", "/fixture/v2", "V2 only", now - 1_000);
    addRow(db, "ses_v2_only", "msg_v2", 1, "user", { text: "Hello from v2", time: { created: now - 1_000 } }, now - 1_000);

    // Migrated session present in both v2 and v1 tables (v2 should win)
    addSession(db, "ses_migrated", "/fixture/migrated", "Migrated v2 title", now - 2_000);
    addRow(db, "ses_migrated", "msg_mig_v2", 1, "user", { text: "Migrated v2 turn", time: { created: now - 2_000 } }, now - 2_000);
    db.query("INSERT INTO session VALUES ('ses_migrated', 'prj', NULL, 'mig', '/fixture/migrated', 'Old v1 title', '1.0.0', ?, ?)").run(now - 3_000, now - 2_500);
    db.query("INSERT INTO message VALUES ('msg_mig_v1', 'ses_migrated', ?, ?, ?)").run(now - 2_500, now - 2_500, JSON.stringify({ role: "user", time: { created: now - 2_500 } }));
    db.query("INSERT INTO part VALUES ('prt_mig_v1', 'msg_mig_v1', 'ses_migrated', ?, ?, ?)").run(now - 2_500, now - 2_500, JSON.stringify({ type: "text", text: "Stale v1 turn" }));

    // v1-only active session
    db.query("INSERT INTO session VALUES ('ses_v1_only', 'prj', NULL, 'v1', '/fixture/v1', 'V1 only title', '1.0.0', ?, ?)").run(now - 4_000, now - 3_000);
    db.query("INSERT INTO message VALUES ('msg_v1', 'ses_v1_only', ?, ?, ?)").run(now - 3_000, now - 3_000, JSON.stringify({ role: "user", time: { created: now - 3_000 } }));
    db.query("INSERT INTO part VALUES ('prt_v1', 'msg_v1', 'ses_v1_only', ?, ?, ?)").run(now - 3_000, now - 3_000, JSON.stringify({ type: "text", text: "Preserved v1 turn" }));

    // v1-only archived session outside the discovery window
    const archivedAt = now - 10 * 24 * 60 * 60 * 1000;
    db.query("INSERT INTO session VALUES ('ses_v1_archive', 'prj', NULL, 'v1a', '/fixture/v1-archive', 'V1 archive', '1.0.0', ?, ?)").run(archivedAt - 1_000, archivedAt);
    db.query("INSERT INTO message VALUES ('msg_v1a', 'ses_v1_archive', ?, ?, ?)").run(archivedAt, archivedAt, JSON.stringify({ role: "user", time: { created: archivedAt } }));
    db.query("INSERT INTO part VALUES ('prt_v1a', 'msg_v1a', 'ses_v1_archive', ?, ?, ?)").run(archivedAt, archivedAt, JSON.stringify({ type: "text", text: "Archived v1 turn" }));
    db.close();

    const transcripts = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
    expect(transcripts.map((transcript) => transcript.sessionId)).toEqual(["ses_v2_only", "ses_migrated", "ses_v1_only"]);
    expect(OpenCodeSource.discoveryAvailability?.()).toBe("available");

    const migrated = transcripts.find((transcript) => transcript.sessionId === "ses_migrated")!;
    const v1Only = transcripts.find((transcript) => transcript.sessionId === "ses_v1_only")!;
    expect(migrated).toMatchObject({ title: "Migrated v2 title", size: 1 });
    expect(v1Only).toMatchObject({ title: "V1 only title", size: 2 });

    expect(parse(migrated).map((event) => event.summary)).toEqual(["Migrated v2 turn"]);
    expect(parse(v1Only).map((event) => event.summary)).toEqual(["Preserved v1 turn"]);
    expect(OpenCodeSource.readStoreState?.(v1Only)).toMatchObject({ size: 2 });

    const foundV1 = OpenCodeSource.findTranscript!("ses_v1_archive");
    expect(foundV1).toMatchObject({ sessionId: "ses_v1_archive", title: "V1 archive", size: 2 });
    expect(parse(foundV1!).map((event) => event.summary)).toEqual(["Archived v1 turn"]);
    expect(OpenCodeSource.findTranscript!("ses_migrated")).toMatchObject({ title: "Migrated v2 title", size: 1 });
  });

  test("v2 discovery ranks sessions by effective turn activity before applying SQL LIMIT", () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    for (let index = 0; index < 80; index++) {
      addSession(db, `ses_recent_${index}`, `/fixture/recent-${index}`, `Recent ${index}`, now - 1_000 - index * 100);
    }
    // Session 81 has the oldest session.time_updated, yet holds the newest session_message write.
    addSession(db, "ses_active_turn", "/fixture/active-turn", "Active turn", now - 5 * 24 * 60 * 60 * 1000);
    addRow(db, "ses_active_turn", "msg_old", 1, "user", {}, now - 86_400_000);
    addRow(db, "ses_active_turn", "msg_newest", 2, "user", { text: "Newest turn", time: { created: now } }, now);
    db.close();

    for (const limit of [32, 80]) {
      process.env.OPENSCOUT_TAIL_DISCOVERY_LIMIT = String(limit);
      const transcripts = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
      expect(transcripts).toHaveLength(limit);
      expect(transcripts[0]).toMatchObject({ sessionId: "ses_active_turn", size: 2 });
      expect(transcripts[0]?.mtimeMs).toBe(now);
    }
  });

  test("v1 discovery ranks sessions by effective message and part activity before applying SQL LIMIT", () => {
    const now = Date.now();
    const db = new Database(dbPath, { create: true });
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
      directory text NOT NULL, title text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL)`);
    db.exec("CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
    db.exec("CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");

    const insertSession = db.query("INSERT INTO session VALUES (?, 'prj', NULL, ?, ?, ?, '1.0.0', ?, ?)");
    for (let index = 0; index < 80; index++) {
      const updated = now - 1_000 - index * 100;
      insertSession.run(`ses_v1_recent_${index}`, `r${index}`, `/fixture/v1-${index}`, `V1 recent ${index}`, updated - 1_000, updated);
    }
    // Session 81 has the oldest session.time_updated, yet holds the newest part update.
    const staleAt = now - 5 * 24 * 60 * 60 * 1000;
    insertSession.run("ses_v1_active_part", "active", "/fixture/v1-active", "V1 active part", staleAt - 1_000, staleAt);
    db.query("INSERT INTO message VALUES ('msg_v1_old', 'ses_v1_active_part', ?, ?, ?)").run(
      staleAt,
      staleAt,
      JSON.stringify({ role: "assistant", time: { created: staleAt } }),
    );
    db.query("INSERT INTO part VALUES ('prt_v1_newest', 'msg_v1_old', 'ses_v1_active_part', ?, ?, ?)").run(
      staleAt,
      now,
      JSON.stringify({ type: "text", text: "Newest v1 part" }),
    );
    db.close();

    for (const limit of [32, 80]) {
      process.env.OPENSCOUT_TAIL_DISCOVERY_LIMIT = String(limit);
      const transcripts = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
      expect(transcripts).toHaveLength(limit);
      expect(transcripts[0]).toMatchObject({ sessionId: "ses_v1_active_part", size: 2 });
      expect(transcripts[0]?.mtimeMs).toBe(now);
    }
  });

  test("recent event replay isolates sessions that share one SQLite store path", async () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    addSession(db, "ses_alpha", "/fixture/alpha", "Alpha fixture", now - 1_000);
    addSession(db, "ses_beta", "/fixture/beta", "Beta fixture", now - 2_000);
    addRow(db, "ses_alpha", "msg_a1", 1, "user", { text: "Alpha only message", time: { created: now - 1_000 } }, now - 1_000);
    addRow(db, "ses_beta", "msg_b1", 1, "user", { text: "Beta only message", time: { created: now - 2_000 } }, now - 2_000);
    db.close();

    const discovered = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
    const alpha = discovered.find((transcript) => transcript.sessionId === "ses_alpha")!;
    const beta = discovered.find((transcript) => transcript.sessionId === "ses_beta")!;
    expect(alpha.transcriptPath).toBe(beta.transcriptPath);

    // Install an active watcher ONLY for Alpha.
    await tail.installWatcher({ source: OpenCodeSource, process: context(alpha).process, transcript: alpha });

    // Requesting replay scoped to Beta must return Beta, never Alpha.
    const betaOnly = await readRecentTranscriptEvents(50, {
      discovery: {
        generatedAt: now,
        processes: [],
        transcripts: [beta],
        totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 1 },
      },
    });
    expect(betaOnly.map((event) => [event.sessionId, event.summary])).toEqual([
      ["ses_beta", "Beta only message"],
    ]);

    // Requesting replay for both Alpha (watched) and Beta (unwatched) must return both.
    const both = await readRecentTranscriptEvents(50, {
      discovery: {
        generatedAt: now,
        processes: [],
        transcripts: [alpha, beta],
        totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 2 },
      },
    });
    expect(both.map((event) => [event.sessionId, event.summary])).toEqual([
      ["ses_alpha", "Alpha only message"],
      ["ses_beta", "Beta only message"],
    ]);
  });

  test("transient store read failure does not retire active watchers across authoritative passes", async () => {
    const now = Date.now();
    const db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec(`CREATE TABLE session_v2 (
      id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
      directory text NOT NULL, title text, version text NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer)`);
    db.exec(`CREATE TABLE session_message (
      id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)`);
    addSession(db, "ses_keep", "/fixture/keep", "Keep fixture", now);
    addRow(db, "ses_keep", "msg_k1", 1, "user", { text: "Stay alive", time: { created: now } }, now);

    const testSource = { ...OpenCodeSource, discoverProcesses: () => [] };
    const internalEvents: TailEvent[] = [];
    const removeInternal = tail.addInternalSubscriberWithoutLoop((event) => internalEvents.push(event));

    try {
      const initial = await tail.refreshDiscovery([testSource], "shallow", { pruneMissing: true });
      expect(initial.readStatus?.sources[0]?.availability).toBe("available");
      expect(tail.watcherCount()).toBe(1);

      // Hold an exclusive lock so store reads fail transiently with SQLITE_BUSY.
      db.exec("BEGIN EXCLUSIVE");
      try {
        const failedPass1 = await tail.refreshDiscovery([testSource], "shallow", { pruneMissing: true });
        expect(failedPass1.readStatus?.sources[0]?.availability).toBe("unavailable");
        expect(tail.watcherCount()).toBe(1);

        const failedPass2 = await tail.refreshDiscovery([testSource], "shallow", { pruneMissing: true });
        expect(failedPass2.readStatus?.sources[0]?.availability).toBe("unavailable");
        expect(tail.watcherCount()).toBe(1);
        expect(internalEvents.some((event) => event.summary === INTERNAL_TAIL_SESSION_OFFLINE_SUMMARY)).toBe(false);
      } finally {
        db.exec("ROLLBACK");
      }

      // Once the lock clears, discovery recovers and keeps the watcher healthy.
      const recovered = await tail.refreshDiscovery([testSource], "shallow", { pruneMissing: true });
      expect(recovered.readStatus?.sources[0]?.availability).toBe("available");
      expect(tail.watcherCount()).toBe(1);

      // A genuine deletion on a healthy store still retires the watcher after two authoritative passes.
      db.query("DELETE FROM session_message WHERE session_id = ?").run("ses_keep");
      db.query("DELETE FROM session_v2 WHERE id = ?").run("ses_keep");
      await tail.refreshDiscovery([testSource], "shallow", { pruneMissing: true });
      expect(tail.watcherCount()).toBe(1);
      await tail.refreshDiscovery([testSource], "shallow", { pruneMissing: true });
      expect(tail.watcherCount()).toBe(0);
    } finally {
      removeInternal();
      db.close();
    }
  });

  test("transient SQLite contention after fingerprint does not poison the replay memo", async () => {
    const now = Date.now();
    const db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec(`CREATE TABLE session_v2 (
      id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
      directory text NOT NULL, title text, version text NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer)`);
    db.exec(`CREATE TABLE session_message (
      id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)`);
    addSession(db, "ses_memo", "/fixture/memo", "Memo fixture", now);
    addRow(db, "ses_memo", "msg_m1", 1, "user", { text: "Memo survives contention", time: { created: now } }, now);

    try {
      const transcript = (OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[])[0]!;
      let parseCalls = 0;
      const contentiousSource = {
        ...OpenCodeSource,
        parseFile(text: string, ctx: TailContext) {
          parseCalls++;
          if (parseCalls === 1) {
            // Fingerprint already succeeded; hold an exclusive lock during the turn read.
            db.exec("BEGIN EXCLUSIVE");
            try {
              return OpenCodeSource.parseFile!(text, ctx);
            } finally {
              db.exec("ROLLBACK");
            }
          }
          return OpenCodeSource.parseFile!(text, ctx);
        },
      };

      await tail.installWatcher({
        source: contentiousSource,
        process: context(transcript).process,
        transcript,
      });

      const discovery = {
        generatedAt: now,
        processes: [],
        transcripts: [transcript],
        totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 1 },
      };

      // First replay hits SQLITE_BUSY after fingerprint succeeded: returns [] without poisoning memo.
      const duringLock = await readRecentTranscriptEvents(50, { discovery });
      expect(duringLock).toEqual([]);
      expect(tail.transcriptReplayMemoSize()).toBe(0);

      // Lock is released and no DB write occurred (same fingerprint): next replay succeeds without manual reset.
      const afterUnlock = await readRecentTranscriptEvents(50, { discovery });
      expect(afterUnlock.map((event) => [event.sessionId, event.summary])).toEqual([
        ["ses_memo", "Memo survives contention"],
      ]);
      expect(tail.transcriptReplayMemoSize()).toBe(1);
      expect(parseCalls).toBe(2);

      // A third replay hits the populated memo without re-reading SQLite.
      const fromMemo = await readRecentTranscriptEvents(50, { discovery });
      expect(fromMemo.map((event) => event.summary)).toEqual(["Memo survives contention"]);
      expect(parseCalls).toBe(2);
    } finally {
      db.close();
    }
  });

  test("initial watcher reconciliation retries on next pump after SQLite contention", async () => {
    const now = Date.now();
    const db = new Database(dbPath, { create: true });
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec(`CREATE TABLE session_v2 (
      id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
      directory text NOT NULL, title text, version text NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer)`);
    db.exec(`CREATE TABLE session_message (
      id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)`);
    addSession(db, "ses_reconcile_a", "/fixture/reconcile-a", "Reconcile A", now);
    addRow(db, "ses_reconcile_a", "msg_ra1", 1, "user", { text: "Materialized after turn lock", time: { created: now } }, now);
    addSession(db, "ses_reconcile_b", "/fixture/reconcile-b", "Reconcile B", now);
    addRow(db, "ses_reconcile_b", "msg_rb1", 1, "user", { text: "Materialized after stat lock", time: { created: now } }, now);

    const internalEvents: TailEvent[] = [];
    const publicEvents: TailEvent[] = [];
    const removeInternal = tail.addInternalSubscriberWithoutLoop((event) => internalEvents.push(event));
    const removePublic = tail.addPublicSubscriberWithoutLoop((event) => publicEvents.push(event));

    try {
      const discovered = OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[];
      const transcriptA = discovered.find((transcript) => transcript.sessionId === "ses_reconcile_a")!;
      const transcriptB = discovered.find((transcript) => transcript.sessionId === "ses_reconcile_b")!;

      // Case 1: fingerprint succeeds during seedTail, then turn read hits SQLITE_BUSY.
      let parseCallsA = 0;
      const contentiousSource = {
        ...OpenCodeSource,
        parseFile(text: string, ctx: TailContext) {
          parseCallsA++;
          if (parseCallsA === 1) {
            db.exec("BEGIN EXCLUSIVE");
            try {
              return OpenCodeSource.parseFile!(text, ctx);
            } finally {
              db.exec("ROLLBACK");
            }
          }
          return OpenCodeSource.parseFile!(text, ctx);
        },
      };

      const keyA = await tail.installWatcher({
        source: contentiousSource,
        process: context(transcriptA).process,
        transcript: transcriptA,
        reconcileInternal: true,
      });
      expect(tail.watcherOffset(keyA)).toBe(0);
      expect(tail.watcherLastPumpAt(keyA)).toBe(0);
      expect(internalEvents.filter((event) => event.sessionId === "ses_reconcile_a")).toEqual([]);
      expect(publicEvents.filter((event) => event.sessionId === "ses_reconcile_a")).toEqual([]);

      // A failed pump while locked does not advance lastPumpAt (cold retries stay immediately due).
      db.exec("BEGIN EXCLUSIVE");
      try {
        await tail.pumpWatcher(keyA, now + 10);
      } finally {
        db.exec("ROLLBACK");
      }
      expect(tail.watcherLastPumpAt(keyA)).toBe(0);

      // Without any further DB writes, the next pump retries as internal-only (no public broadcast).
      await tail.pumpWatcher(keyA, now + 20);
      expect(tail.watcherOffset(keyA)).toBe(1);
      expect(tail.watcherLastPumpAt(keyA)).toBe(now + 20);
      expect(internalEvents.filter((event) => event.sessionId === "ses_reconcile_a").map((event) => event.summary)).toEqual([
        "Materialized after turn lock",
      ]);
      expect(publicEvents.filter((event) => event.sessionId === "ses_reconcile_a")).toEqual([]);
      expect(parseCallsA).toBe(2);

      // Once reconciled, an unchanged pump does not re-parse.
      await tail.pumpWatcher(keyA, now + 30);
      expect(parseCallsA).toBe(2);

      // A subsequent live turn publishes to both internal and public subscribers without re-sending history.
      addRow(db, "ses_reconcile_a", "msg_ra2", 2, "assistant", {
        content: [{ type: "text", id: "prt_ra2", text: "Live reply after recovery", time: { created: now + 40, completed: now + 41 } }],
        time: { created: now + 40, completed: now + 41 },
      }, now + 41);
      await tail.pumpWatcher(keyA, now + 50);
      expect(publicEvents.filter((event) => event.sessionId === "ses_reconcile_a").map((event) => event.summary)).toEqual([
        "Live reply after recovery",
      ]);

      // Case 2: exclusive lock held across the entire initial seedTail (fingerprint also fails).
      db.exec("BEGIN EXCLUSIVE");
      let keyB = "";
      try {
        keyB = await tail.installWatcher({
          source: OpenCodeSource,
          process: context(transcriptB).process,
          transcript: transcriptB,
          reconcileInternal: true,
        });
      } finally {
        db.exec("ROLLBACK");
      }
      expect(tail.watcherOffset(keyB)).toBe(0);
      expect(internalEvents.filter((event) => event.sessionId === "ses_reconcile_b")).toEqual([]);

      await tail.pumpWatcher(keyB, now + 60);
      expect(tail.watcherOffset(keyB)).toBe(1);
      expect(internalEvents.filter((event) => event.sessionId === "ses_reconcile_b").map((event) => event.summary)).toEqual([
        "Materialized after stat lock",
      ]);
      expect(publicEvents.filter((event) => event.sessionId === "ses_reconcile_b")).toEqual([]);
    } finally {
      removePublic();
      removeInternal();
      db.close();
    }
  });

  test("session history retains turns reconciled internally before a later live write", async () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    addSession(db, "ses_hist_merge", "/fixture/hist-merge", "History merge", now);
    addRow(db, "ses_hist_merge", "msg_hm1", 1, "user", { text: "Opening turn", time: { created: now } }, now);

    try {
      const transcript = (OpenCodeSource.discoverTranscripts([]) as DiscoveredTranscript[])[0]!;
      const key = await tail.installWatcher({
        source: OpenCodeSource,
        process: context(transcript).process,
        transcript,
        reconcileInternal: true,
      });

      // Write a second turn and pump live: only turn 2 enters the public session buffer.
      addRow(db, "ses_hist_merge", "msg_hm2", 2, "assistant", {
        content: [{ type: "text", id: "prt_hm2", text: "Live follow-up", time: { created: now + 10, completed: now + 20 } }],
        time: { created: now + 10, completed: now + 20 },
      }, now + 20);
      await tail.pumpWatcher(key, now + 30);

      expect(tail.snapshotSessionEvents("ses_hist_merge", "opencode", 50).map((event) => event.summary)).toEqual([
        "Live follow-up",
      ]);

      const history = await readTailEventsForSession("ses_hist_merge", {
        discovery: {
          generatedAt: now + 30,
          processes: [],
          transcripts: [transcript],
          totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 1 },
        },
        includeAllSources: true,
      });
      expect(history?.events.map((event) => event.summary)).toEqual([
        "Opening turn",
        "Live follow-up",
      ]);
    } finally {
      db.close();
    }
  });

  test("the tail watches each session in the shared file by its own rows", async () => {
    const now = Date.now();
    const db = createV2Store(dbPath);
    addSession(db, "ses_alpha", "/fixture/alpha", "Alpha fixture", now);
    addSession(db, "ses_beta", "/fixture/beta", "Beta fixture", now);
    addRow(db, "ses_alpha", "msg_a1", 1, "user", { text: "Alpha asks", time: { created: now } }, now);
    addRow(db, "ses_beta", "msg_b1", 1, "user", { text: "Beta asks", time: { created: now } }, now);

    const discovered = await OpenCodeTailSource.discoverTranscripts([]);
    const alpha = discovered.find((transcript) => transcript.sessionId === "ses_alpha")!;
    const beta = discovered.find((transcript) => transcript.sessionId === "ses_beta")!;
    expect(await OpenCodeTailSource.discoverTranscripts([])).toEqual(discovered);
    const proc = context(alpha).process;
    const alphaKey = await tail.installWatcher({ source: OpenCodeTailSource, process: proc, transcript: alpha });
    const betaKey = await tail.installWatcher({ source: OpenCodeTailSource, process: proc, transcript: beta });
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
    // A same-count rewrite must invalidate the cached page and fingerprint.
    addRow(db, "ses_beta", "msg_b1", 1, "user", { text: "Updated" }, now + 100);
    expect(await OpenCodeTailSource.readStoreState!(beta)).toMatchObject({ size: 1, mtimeMs: now + 100 });
    expect((await OpenCodeTailSource.discoverTranscripts([]))[0]?.sessionId).toBe("ses_beta");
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
