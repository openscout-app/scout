import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { parseScoutComposerRouteTarget, type AgentEndpoint, type WorkItemRecord, type WorkUpdateRequest } from "@openscout/protocol";

import type { ScoutAskCommand, ScoutAskReceipt } from "../../lib/core/broker/ask-types.ts";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import type { PlayPreview, PlayReceipt, PlayRunResult, PlayStatus } from "../../lib/core/play/run.ts";
import type { PlayFlight, PlayLaunch, PlayRuntime } from "../../lib/core/play/runtime.ts";
import { createScoutCommandContext } from "../context.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { parsePlayCommandArgs, runPlayCommand } from "./play.ts";

const NATIVE = "11111111-2222-4333-8444-555555555555";

const PLAY = `---
name: second-opinion
version: 1
description: Ask two reviewers the same question.
mode: panel
role: reviewer
participants:
  standing:
    agent: session-standing
    continuity: continue
    expect: { harness: claude, model: model-a, nativeSession: ${NATIVE} }
  newcomer:
    profile: opus
    continuity: fresh
    expect: { harness: claude, model: model-b }
require: all
synthesize: none
independent: true
inputs:
  question: required
  context: { default: "(no file)" }
returns: About 400 words.
sources:
  - note: provenance only
---

Give your own judgment.

Question: {{question}}

Background: {{context}}
`;

const ROLE = "# Reviewer\n\nRead the evidence first.\n";

class StubRuntime implements PlayRuntime {
  readonly asks: ScoutAskCommand[] = [];
  readonly works = new Map<string, WorkItemRecord>();
  readonly updates: WorkUpdateRequest[] = [];
  readonly flights = new Map<string, PlayFlight>();
  readonly receipts = new Map<string, ScoutAskReceipt>();
  readonly refuse = new Map<number, string>();
  failUpdates = false;
  endpoint: Partial<AgentEndpoint> | null = {};
  extraEndpoints: AgentEndpoint[] = [];
  launches: Record<string, PlayLaunch> = { opus: { harness: "claude", model: "model-b" } };

  async node() { return { id: "node-1", name: "this-host" }; }
  async endpoints(agentId: string): Promise<AgentEndpoint[]> {
    if (agentId !== "session-standing" || !this.endpoint) return [];
    return [{
      id: "ep-1", agentId, nodeId: "node-1", harness: "claude", transport: "claude_stream_json", state: "idle",
      metadata: { externalSessionId: NATIVE, model: "model-a", usage: { apiKeySource: "none" } },
      ...this.endpoint,
    } as AgentEndpoint, ...this.extraEndpoints];
  }
  async launch(profile: string) { return this.launches[profile] ?? null; }
  async ask(command: ScoutAskCommand): Promise<ScoutAskReceipt> {
    const known = this.receipts.get(command.requestId!);
    if (known) return known;
    const index = this.asks.push(command);
    const refusal = this.refuse.get(index);
    if (refusal) return { ok: false, state: "failed", ids: {}, error: { code: "target_unroutable", message: refusal } };
    const receipt: ScoutAskReceipt = {
      ok: true, state: "queued", ids: { flightId: `flt-${index}`, invocationId: `inv-${index}`, workId: `work-child-${index}` },
    };
    this.receipts.set(command.requestId!, receipt);
    this.setFlight(index, "running");
    return receipt;
  }
  async createWork(record: WorkItemRecord) { this.works.set(record.id, record); }
  async readWork(workId: string) { return this.works.get(workId) ?? null; }
  async updateWork(request: WorkUpdateRequest) {
    if (this.failUpdates) throw new Error("connection lost");
    this.updates.push(request);
    const current = this.works.get(request.workId)!;
    this.works.set(request.workId, {
      ...current,
      ...(request.state ? { state: request.state } : {}),
      ...(request.waitingOn ? { waitingOn: request.waitingOn } : {}),
      metadata: { ...current.metadata, ...request.metadata },
    });
  }
  waits: string[] = [];
  async wait(id: string) { this.waits.push(id); }
  async flight(ref: { flightId: string }) { return this.flights.get(ref.flightId) ?? null; }

  setFlight(index: number, state: ScoutFlightRecord["state"], result: { answer?: string; error?: string } = {}) {
    this.flights.set(`flt-${index}`, {
      flight: { id: `flt-${index}`, invocationId: `inv-${index}`, requesterId: "me", targetAgentId: "them", state, ...(result.error ? { error: result.error } : {}) } as ScoutFlightRecord,
      ...(result.answer ? { answer: result.answer } : {}),
    });
  }
}

let root = "";
let runtime: StubRuntime;
let exitCode: typeof process.exitCode;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "scout-play-")));
  runtime = new StubRuntime();
  exitCode = process.exitCode;
  write("plays/review.md", PLAY);
  write(".agents/reviewer/instructions.md", ROLE);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  // Bun keeps a non-zero code that is reset to undefined.
  process.exitCode = exitCode ?? 0;
});

function write(path: string, text: string): string {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

async function play<T = unknown>(args: string[], options: { plain?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<{ value: T; text: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const context = createScoutCommandContext({
    cwd: root,
    env: { PATH: process.env.PATH, ...options.env },
    outputMode: options.plain ? "plain" : "json",
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  await runPlayCommand(context, args, { runtime });
  const text = stdout.join("\n");
  return { value: (options.plain ? undefined : JSON.parse(text)) as T, text, stderr: stderr.join("\n") };
}

const RUN = ["plays/review.md", "--set", "question=Is it ready?"];
const preview = async (args: string[] = RUN) => (await play<PlayPreview>([...args, "--dry-run"])).value;
const run = async (args: string[] = []) => (await play<PlayRunResult>([...RUN, ...args])).value;

describe("scout play preview", () => {
  test("shows each participant and one brief, and sends nothing", async () => {
    const value = await preview();
    expect(value.runnable).toBe(true);
    expect(value.participants).toEqual([
      {
        label: "standing", reference: "agent:session-standing", available: true, separateSession: true, turn: "idle",
        continuity: { requested: "continue", effective: "continue" },
        attribution: { harness: "claude", model: "model-a", via: "claude_stream_json", host: "this-host", session: NATIVE, billing: "subscription" },
      },
      {
        label: "newcomer", reference: "profile:opus", available: true, separateSession: true, turn: null,
        continuity: { requested: "fresh", effective: "fresh" },
        attribution: { harness: "claude", model: "model-b", via: "new session", host: "this-host", session: null, billing: "unknown" },
      },
    ]);
    expect(value.brief.text).toBe(
      "# Reviewer\n\nRead the evidence first.\n\nGive your own judgment.\n\nQuestion: Is it ready?\n\nBackground: (no file)\n\nAbout 400 words.",
    );
    expect(runtime.asks).toEqual([]);
    expect(runtime.works.size).toBe(0);
  });

  test("prints a run command that is pinned to the preview", async () => {
    const { text } = await play([...RUN, "--dry-run"], { plain: true });
    const { previewSha256 } = await preview();
    expect(text).toContain("Nothing was sent.");
    expect(text).toContain(`scout play ${root}/plays/review.md --set 'question=Is it ready?' --project ${root} --expect ${previewSha256}`);
  });

  test("an edit to the body, role, question or input file changes the preview hash", async () => {
    const context = write("notes.md", "first");
    const args = [...RUN, "--set", "context=notes.md"];
    const first = await preview(args);
    expect(first.inputs[1]).toMatchObject({ value: context, file: { path: context, bytes: 5 } });

    write("plays/review.md", PLAY.replace("own judgment", "honest judgment"));
    const body = await preview(args);
    expect(body.play.sha256).not.toBe(first.play.sha256);
    expect(body.brief.sha256).not.toBe(first.brief.sha256);
    write("plays/review.md", PLAY);

    write(".agents/reviewer/instructions.md", ROLE.replace("evidence", "sources"));
    const role = await preview(args);
    expect(role.play.sha256).toBe(first.play.sha256);
    expect(role.brief.sha256).not.toBe(first.brief.sha256);
    write(".agents/reviewer/instructions.md", ROLE);

    write("notes.md", "second");
    const file = await preview(args);
    expect(file.brief.sha256).toBe(first.brief.sha256);

    const hashes = [first, body, role, file, await preview([...args.slice(0, 1), "--set", "question=Other?", ...args.slice(3)])].map((entry) => entry.previewSha256);
    expect(new Set(hashes).size).toBe(hashes.length);
    write("notes.md", "first");
    expect((await preview(args)).previewSha256).toBe(first.previewSha256);
  });

  test("does not change the hash when a session becomes busy", async () => {
    const idle = await preview();
    runtime.endpoint = { state: "active" };
    const busy = await preview();
    expect(busy.previewSha256).toBe(idle.previewSha256);
    expect(busy.participants[0]).toMatchObject({ available: true, turn: "busy", reason: expect.stringContaining("Busy now") });
    runtime.endpoint = { state: "offline" };
    expect((await preview()).participants[0]).toMatchObject({ available: true, turn: "stopped", reason: expect.stringContaining("never starts another") });
  });

  test("warns when the brief gives away that others were asked", async () => {
    expect((await preview()).warnings).toEqual([]);
    const value = await preview(["plays/review.md", "--set", "question=Do you agree with Newcomer?"]);
    expect(value.warnings).toEqual([expect.stringContaining('"newcomer"')]);
    write("plays/review.md", PLAY.replace("About 400 words.", "One answer per participant."));
    expect((await preview()).warnings).toEqual([expect.stringContaining('"participant"')]);
  });
});

describe("scout play refuses instead of substituting", () => {
  const unavailable = async (label: string, reason: string) => {
    const value = await preview();
    expect(value.runnable).toBe(false);
    const participant = value.participants.find((entry) => entry.label === label)!;
    expect(participant).toMatchObject({ available: false, continuity: { effective: null }, separateSession: false });
    expect(participant.reason).toContain(reason);
    expect(process.exitCode).toBe(1);
    await expect(run()).rejects.toThrow("Nothing was sent");
    expect(runtime.asks).toEqual([]);
    expect(runtime.works.size).toBe(0);
  };

  test("an unknown profile", async () => {
    write("plays/review.md", PLAY.replace("profile: opus", "profile: missing"));
    await unavailable("newcomer", '"missing"');
  });
  test("an unknown agent", async () => {
    write("plays/review.md", PLAY.replace("agent: session-standing", "agent: session-gone"));
    await unavailable("standing", '"session-gone"');
  });
  test("a model that differs, or that the runtime cannot confirm", async () => {
    runtime.launches.opus = { harness: "claude", model: "model-c" };
    await unavailable("newcomer", "expects model model-b, but this is model-c");
    runtime.launches.opus = { harness: "claude", model: null };
    await unavailable("newcomer", "cannot confirm");
  });
  test("a harness that is not installed", async () => {
    runtime.launches.opus = { harness: "claude", model: "model-b", readiness: { installed: false, ready: false, detail: "It is not installed yet." } };
    await unavailable("newcomer", "not installed yet");
  });
  test("a different session behind the same agent", async () => {
    runtime.endpoint = { metadata: { externalSessionId: "another", model: "model-a" } };
    await unavailable("standing", `expects session ${NATIVE}, but this is another`);
  });
  test("an agent with no session id of its own", async () => {
    runtime.endpoint = { metadata: { model: "model-a" } };
    await unavailable("standing", "cannot continue that exact session");
  });
  test("an agent with several sessions when the play names none", async () => {
    write("plays/review.md", PLAY.replace(`, nativeSession: ${NATIVE}`, ""));
    runtime.extraEndpoints = [{ id: "ep-2", agentId: "session-standing", nodeId: "node-1", harness: "claude", transport: "claude_stream_json", state: "idle", metadata: { externalSessionId: "other", model: "model-a" } } as unknown as AgentEndpoint];
    await unavailable("standing", "has 2 sessions");
  });
  test("a session on another host, or one that was replaced", async () => {
    runtime.endpoint = { nodeId: "node-2" };
    await unavailable("standing", "on this host only");
    runtime.endpoint = { state: "superseded" };
    await unavailable("standing", "superseded");
  });
  test("two participants that are one session", async () => {
    write("plays/review.md", PLAY.replace("profile: opus", "agent: session-standing").replace("continuity: fresh", "continuity: continue").replace("model: model-b", "model: model-a"));
    await unavailable("newcomer", "the same session");
  });
  test("a play run from one of its own participants", async () => {
    const { value } = await play<PlayPreview>([...RUN, "--dry-run"], { env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: NATIVE } });
    expect(value.participants[0]).toMatchObject({ available: false, separateSession: false, reason: expect.stringContaining("running the play") });
  });
});

describe("scout play file format", () => {
  const cases: Array<[string, (source: string) => string, string]> = [
    ["an unknown key", (s) => s.replace("require: all", "require: all\nbudget: 5"), 'Unknown key "budget" in the frontmatter'],
    ["an unknown participant key", (s) => s.replace("profile: opus", "profile: opus\n    tools: all"), 'Unknown key "tools" in participants.newcomer'],
    ["a duplicate participant", (s) => s.replace("  newcomer:", "  standing:"), "Map keys must be unique"],
    ["a mode this version lacks", (s) => s.replace("mode: panel", "mode: relay"), "supports only mode: panel"],
    ["synthesis", (s) => s.replace("synthesize: none", "synthesize: opus"), "supports only synthesize: none"],
    ["a participant with no reference", (s) => s.replace("    profile: opus\n", ""), "needs exactly one of agent"],
    ["an agent marked fresh", (s) => s.replace("continuity: continue", "continuity: fresh"), "needs continuity: continue"],
    ["a placeholder with no input", (s) => s.replace("{{context}}", "{{contxt}} {{context}}"), 'inputs has no "contxt"'],
    ["an input the brief never uses", (s) => s.replace("Background: {{context}}", ""), "never uses {{context}}"],
    ["a role that is a path", (s) => s.replace("role: reviewer", "role: ../reviewer"), "must be a role name"],
    ["no frontmatter", () => "Just a brief.", "starts with frontmatter"],
  ];
  for (const [name, edit, message] of cases) {
    test(`rejects ${name}`, async () => {
      write("plays/review.md", edit(PLAY));
      await expect(preview()).rejects.toThrow(message);
    });
  }

  test("rejects a missing role file and names the path", async () => {
    rmSync(join(root, ".agents"), { recursive: true });
    await expect(preview()).rejects.toThrow(`${root}/plays/.agents/reviewer/instructions.md`);
  });
  test("rejects a role file that is a link", async () => {
    const secret = write("secret.txt", "private");
    rmSync(join(root, ".agents/reviewer/instructions.md"));
    symlinkSync(secret, join(root, ".agents/reviewer/instructions.md"));
    await expect(preview()).rejects.toThrow("not a regular file");
  });
  test("requires required inputs, and rejects unknown inputs and missing files", async () => {
    await expect(preview(["plays/review.md"])).rejects.toThrow("Input question is required");
    await expect(preview([...RUN, "--set", "qestion=x"])).rejects.toThrow('no input "qestion"');
    await expect(preview([...RUN, "--set", "context=./gone.md"])).rejects.toThrow("does not exist");
  });
  test("keeps placeholder text inside a value as written", async () => {
    const value = await preview(["plays/review.md", "--set", "question=What does {{context}} mean?"]);
    expect(value.brief.text).toContain("Question: What does {{context}} mean?");
  });
});

describe("scout play run", () => {
  test("sends every participant the same brief without naming another", async () => {
    const result = await run();
    expect(result.accepted).toBe(true);
    expect(result.participants.map((entry) => entry.flightId)).toEqual(["flt-1", "flt-2"]);
    const [standing, newcomer] = runtime.asks;
    expect(standing!.to).toBe(`session:claude:${NATIVE}`);
    expect(parseScoutComposerRouteTarget(standing!.to!)).toMatchObject({ kind: "session_id", sessionId: NATIVE });
    expect(newcomer).toMatchObject({ runtimeProfile: "opus", model: "model-b", session: "new", projectPath: root });
    expect(standing!.body).toBe(newcomer!.body);
    for (const ask of runtime.asks) {
      expect(ask.workItem).toEqual({ title: "Give your own judgment.", parentId: result.workId });
      expect(JSON.stringify(ask)).not.toMatch(/standing|newcomer|second-opinion/iu);
    }
  });

  test("freezes the play, role, inputs and brief in the Work record", async () => {
    const shown = await preview();
    const result = await run(["--expect", shown.previewSha256]);
    const record = runtime.works.get(result.workId)!;
    const receipt = record.metadata!.play as PlayReceipt;
    expect(record.state).toBe("working");
    expect(receipt).toMatchObject({
      playPath: join(root, "plays/review.md"), playSha256: shown.play.sha256, playSnapshot: PLAY,
      rolePath: join(root, ".agents/reviewer/instructions.md"), roleSha256: shown.role!.sha256,
      brief: shown.brief.text, briefSha256: shown.brief.sha256, previewSha256: shown.previewSha256, inputs: shown.inputs,
    });
    expect(receipt.participants).toEqual(shown.participants);
    expect(record.metadata!.playRun).toEqual({ participants: result.participants });
  });

  test("--expect refuses an old preview and sends nothing", async () => {
    const shown = await preview();
    await expect(run(["--expect", shown.play.sha256])).rejects.toThrow("takes the preview hash");
    write(".agents/reviewer/instructions.md", `${ROLE}Be brief.\n`);
    await expect(run(["--expect", shown.previewSha256])).rejects.toThrow("changed since that preview");
    expect(runtime.asks).toEqual([]);
    expect(runtime.works.size).toBe(0);
  });

  test("a lost acknowledgement is unconfirmed and retry recovers the original flight", async () => {
    const ask = runtime.ask.bind(runtime);
    runtime.ask = async command => {
      await ask(command);
      throw new Error("connection lost");
    };
    const first = await run(["--request-id", "lost"]);
    expect(first.accepted).toBe(false);
    expect(first.participants.map(p => p.state)).toEqual(["unconfirmed", "not_sent"]);
    expect(runtime.asks).toHaveLength(1);
    runtime.ask = ask;
    const second = await run(["--request-id", "lost"]);
    expect(second.participants.map(p => p.flightId)).toEqual(["flt-1", "flt-2"]);
    expect(runtime.asks).toHaveLength(2);
  });

  test("a retry with the same request id sends nothing twice", async () => {
    runtime.failUpdates = true;
    const first = await run(["--request-id", "req-1"]);
    expect(first.warnings).toEqual([expect.stringContaining("--request-id req-1")]);
    const uncertain = await play<PlayStatus>(["status", first.workId]);
    expect(uncertain.value.participants.map(p => p.state)).toEqual(["unconfirmed", "unconfirmed"]);
    expect(runtime.works.get(first.workId)?.state).toBe("working");
    runtime.failUpdates = false;
    const second = await run(["--request-id", "req-1"]);
    expect(second.workId).toBe(first.workId);
    expect(second.participants).toEqual(first.participants);
    expect(runtime.asks).toHaveLength(2);

    write(".agents/reviewer/instructions.md", `${ROLE}Be brief.\n`);
    await expect(run(["--request-id", "req-1"])).rejects.toThrow("different version");
    expect(runtime.asks).toHaveLength(2);
  });

  test("stops after a refusal, and a retry sends only what is missing", async () => {
    runtime.refuse.set(1, "The session is open elsewhere.");
    const first = await run(["--request-id", "req-1"]);
    expect(first.accepted).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(first.participants).toMatchObject([
      { label: "standing", state: "not_sent", detail: "The session is open elsewhere." },
      { label: "newcomer", state: "not_sent" },
    ]);
    expect(runtime.asks).toHaveLength(1);
    expect((await run(["--request-id", "req-1"])).accepted).toBe(true);
    expect(runtime.asks).toHaveLength(3);
  });
});

describe("scout play status", () => {
  const status = async (workId: string, action = "status") => (await play<PlayStatus>([action, workId])).value;

  test("is complete only when every participant answered", async () => {
    const { workId } = await run();
    runtime.setFlight(1, "completed", { answer: "Yes." });
    expect(await status(workId)).toMatchObject({ outcome: "running", summary: "1 of 2 answers; waiting for newcomer" });
    expect(runtime.works.get(workId)!.state).toBe("working");

    runtime.setFlight(2, "completed", { answer: "No." });
    expect(await status(workId, "wait")).toMatchObject({
      outcome: "complete", summary: "2 of 2 answers", participants: [{ answer: "Yes." }, { answer: "No." }],
    });
    expect(runtime.works.get(workId)!.state).toBe("done");
    expect(JSON.stringify(runtime.works.get(workId)!.metadata!.playRun)).not.toContain("Yes.");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("reports one failure as incomplete and still shows the one answer", async () => {
    const { workId } = await run();
    runtime.setFlight(1, "completed", { answer: "Yes." });
    runtime.setFlight(2, "failed", { error: "The model was not available." });
    const { text } = await play(["status", workId], { plain: true });
    expect(text).toContain("is incomplete: 1 of 2 answers; newcomer failed");
    expect(text).toContain("not a finished result");
    expect(text).toContain("Yes.");
    expect(text).toContain("The model was not available.");
    expect(process.exitCode).toBe(1);
    expect(runtime.works.get(workId)).toMatchObject({ state: "waiting", waitingOn: { kind: "actor", label: expect.stringContaining("newcomer failed") } });

    const updates = runtime.updates.length;
    await status(workId);
    expect(runtime.updates).toHaveLength(updates);
  });

  test("counts a task that ended without an answer as a failure", async () => {
    const { workId } = await run();
    runtime.setFlight(1, "completed", { answer: "Yes." });
    runtime.setFlight(2, "completed");
    expect(await status(workId)).toMatchObject({ outcome: "incomplete", participants: [{}, { state: "failed", detail: "Ended without an answer." }] });
  });

  test("says when an input file changed after the run", async () => {
    write("notes.md", "first");
    const { value } = await play<PlayRunResult>([...RUN, "--set", "context=notes.md"]);
    expect((await status(value.workId)).changedInputs).toEqual([]);
    write("notes.md", "second");
    expect((await status(value.workId)).changedInputs).toEqual(["context"]);
  });

  test("keeps both answers but refuses model drift on either route", async () => {
    const { workId } = await run();
    for (const i of [1, 2]) {
      runtime.setFlight(i, "completed", { answer: "Answer " + i });
      const item = runtime.flights.get("flt-" + i)!;
      runtime.flights.set("flt-" + i, { ...item, flight: { ...item.flight, metadata: {
        sessionTrace: [{ sessionId: "s-" + i, startedAt: 1, executionResolution: { model: { observed: "other" } } }],
      } } });
    }
    const result = await status(workId);
    expect(result.outcome).toBe("incomplete");
    expect(result.participants.map(p => p.answer)).toEqual(["Answer 1", "Answer 2"]);
    expect(result.participants.map(p => p.state)).toEqual(["failed", "failed"]);
  });

  test("wait stops at its timeout, and an ordinary work id is refused", async () => {
    const { workId } = await run();
    const { value } = await play<PlayStatus>(["wait", workId, "--timeout", "5"]);
    expect(runtime.waits).toEqual(["flt-1", "flt-2"]);
    expect(value.outcome).toBe("running");
    expect(process.exitCode).toBe(1);
    await expect(status("work-other")).rejects.toThrow("not a play run");
  });
});

describe("scout play arguments", () => {
  test("parses a run, and rejects unclear input", () => {
    expect(parsePlayCommandArgs(["a.md", "--set", "q=a=b", "--set=c=d", "--dry-run", "--json"])).toEqual({
      action: "run", file: "a.md", dryRun: true, set: expect.objectContaining({ q: "a=b", c: "d" }),
    });
    expect(parsePlayCommandArgs([])).toBeNull();
    expect(() => parsePlayCommandArgs(["a.md", "--expect", "abc"])).toThrow("64-character");
    expect(() => parsePlayCommandArgs(["a.md", "--set", "q"])).toThrow("--set needs");
    expect(() => parsePlayCommandArgs(["a.md", "--set", "q=1", "--set", "q=2"])).toThrow("given twice");
    expect(() => parsePlayCommandArgs(["a.md", "--yes"])).toThrow("Unknown option --yes");
    expect(() => parsePlayCommandArgs(["status", "work-1", "--dry-run"])).toThrow("does not apply");
  });

  test("never restarts the runtime that holds a continued session", () => {
    expect(shouldEnsureBrokerUptodateForCommand("play", ["a.md"])).toBe(false);
  });
});
