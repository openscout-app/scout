import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { registerSecretValue, resetSecretRegistryForTests } from "@openscout/agent-sessions/secret-redaction";
import {
  NORMALIZED_SESSION_LIMITS,
  NORMALIZED_SESSION_SCHEMA,
  NormalizedSessionSchema,
  SessionRawSliceSchema,
  normalizedSessionJsonSchemas,
  type NormalizedSession,
  type ObservedSessionBrief,
  type SessionRawRef,
  type SessionRawSlice,
} from "@openscout/protocol";
import { createSessionBriefRead } from "./broker-session-brief-read.js";
import { createNormalizedSessionRead, createSessionRawSliceRead } from "./broker-session-normalized-read.js";
import { __testing as tail } from "./tail/service.js";
import type { DiscoveredTranscript, DiscoverySnapshot } from "./tail/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "scout-normalized-session-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => resetSecretRegistryForTests());

const NOW = Date.parse("2026-06-15T12:10:00Z");
let seq = 0;

function writeJsonl(records: unknown[], name = `transcript-${++seq}.jsonl`): string {
  const path = join(root, name);
  writeFileSync(path, `${records.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return path;
}

function cacheFor(transcripts: DiscoveredTranscript[]): DiscoverySnapshot {
  return {
    generatedAt: NOW,
    processes: [],
    transcripts,
    totals: { total: 0, transcripts: transcripts.length, scoutManaged: 0, hudsonManaged: 0, unattributed: transcripts.length },
    readStatus: {
      initialized: true,
      scope: "shallow",
      sources: ["claude", "codex", "kimi", "devin", "opencode", "grok"].map((harness) => ({ harness, availability: "available" as const, processes: "available" as const })),
    },
  };
}

function entry(source: string, sessionId: string, transcriptPath: string): DiscoveredTranscript {
  return { source, sessionId, transcriptPath, cwd: root, project: basename(root), harness: "unattributed", mtimeMs: NOW - 60_000, size: 1 };
}

function deps(transcripts: DiscoveredTranscript[]) {
  const cache = cacheFor(transcripts);
  return { nodeId: "node-1", now: () => NOW, readCache: () => cache, readEndpoints: () => ({}), readWorkspaceFootprint: async () => ({
    available: false, repoRoot: null, repoName: null, branch: null, headCommit: null, dirtyFiles: [], changedCount: 0, ahead: null, behind: null,
  }) };
}

function rawUrl(ref: unknown, extra = ""): URL {
  return new URL(`http://local/v1/observed-sessions/raw?rawRef=${encodeURIComponent(JSON.stringify(ref))}${extra}`);
}

function claudeQuestionTranscript(sessionId: string, secret: string): string {
  return writeJsonl([
    { type: "user", sessionId, timestamp: "2026-06-15T12:00:00Z", cwd: root, message: { role: "user", content: "Add the cursor table" } },
    {
      type: "assistant", sessionId, timestamp: "2026-06-15T12:00:05Z",
      message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: `TOKEN=${secret} bun test` } }] },
    },
    {
      type: "user", sessionId, timestamp: "2026-06-15T12:00:09Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `Exit code 1\n${secret}`, is_error: true }] },
    },
    {
      type: "assistant", sessionId, timestamp: "2026-06-15T12:00:20Z",
      message: {
        role: "assistant", stop_reason: "end_turn",
        content: [{ type: "text", text: "Two ways forward.\n\nWhich do you prefer?\n1. Keep the cursor in SQLite\n2. Write a sidecar file" }],
      },
    },
  ]);
}

const escapedSecret = 'test\nwith\\slashes"and quotes';

test("cold discovery finds a recent Codex rollout and resolves its raw link without a watcher", async () => {
  tail.resetDiscovery();
  const before = tail.tailLoopState();
  const old = process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT;
  const sessions = join(root, "cold");
  mkdirSync(sessions);
  process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT = sessions;
  try {
    writeJsonl([
      { type: "session_meta", payload: { id: "cold", cwd: root } },
      { timestamp: "2026-06-15T12:00:00Z", type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Done\n<oai-mem-citation>\n<citation_entries>prior</citation_entries>\n</oai-mem-citation>" }] } },
    ], "cold/rollout-cold.jsonl");
    writeJsonl([{ id: "cold", thread_name: "Not part of the rollout" }], "session_index.jsonl");
    const d = { nodeId: "node-1", now: () => NOW };
    const result = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=cold&harness=codex"));
    expect(result.status).toBe(200);
    const session = NormalizedSessionSchema.parse(result.body);
    expect(session.title).toBeNull();
    const reply = session.turns[0]!.replies[0]!;
    const raw = await createSessionRawSliceRead(d)(rawUrl(reply.rawRef));
    expect(reply.text).toBe("Done");
    const records = SessionRawSliceSchema.parse(raw.body).records;
    expect(records.map(record => JSON.parse(record).type)).toEqual(["response_item"]);
    expect(records[0]).toContain("<oai-mem-citation>");
    expect(tail.tailLoopState()).toEqual(before);
  } finally {
    if (old === undefined) delete process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT;
    else process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT = old;
  }
});

test("sidecar-backed adapters are rejected before opening any transcript or calling their parsers", async () => {
  for (const harness of ["opencode", "grok"]) {
    const d = deps([entry(harness, "sidecar", join(root, "does-not-exist"))]);
    const result = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=sidecar"));
    const expected = { status: 422, body: { error: "session_harness_unsupported" } };
    expect(result).toEqual(expected);
    for (const ref of [{ kind: "record_id", recordId: "one" }, { kind: "jsonl_span", byteStart: 0, byteEnd: 1 }]) {
      expect(await createSessionRawSliceRead(d)(rawUrl({ ...ref, harness, nativeSessionId: "sidecar" }))).toEqual(expected);
    }
  }
});

describe("normalized session read", () => {
  test("a Claude turn that ends offering a choice is waiting on the operator, with deep links", async () => {
    const secret = "sk-normalized-1234567890abcdefghij";
    registerSecretValue(secret);
    const path = claudeQuestionTranscript("claude-n1", secret);
    const d = deps([entry("claude", "claude-n1", path)]);

    const res = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=claude-n1&harness=claude"));
    expect(res.status).toBe(200);
    const session = NormalizedSessionSchema.parse(res.body) as NormalizedSession;
    expect(session.schema).toBe(NORMALIZED_SESSION_SCHEMA);
    expect(session.state).toBe("waiting_on_operator");
    // The newest failed step stays visible next to the ask, as the brief reports it.
    expect(session.blockers.map((blocker) => blocker.kind)).toEqual(["choice", "failure"]);
    expect(session.blockers[0]).toMatchObject({
      kind: "choice",
      text: "Awaiting choice: Which do you prefer? (Keep the cursor in SQLite | Write a sidecar file)",
      options: ["Keep the cursor in SQLite", "Write a sidecar file"],
    });
    expect(session.blockers[1]!.rawRef).toEqual(session.turns[0]!.toolCalls[0]!.rawRef);

    expect(session.turns).toHaveLength(1);
    const [turn] = session.turns;
    expect(turn!.status).toBe("ended");
    expect(turn!.prompt?.text).toBe("Add the cursor table");
    expect(turn!.toolCalls).toEqual([
      expect.objectContaining({ id: "t1", tool: "Bash", kind: "command", target: "TOKEN=[redacted] bun test", status: "failed" }),
    ]);
    expect(turn!.replies.at(-1)?.final).toBe(true);

    // The blocker links to the reply that asked.
    const finalReply = turn!.replies.at(-1)!;
    expect(session.blockers[0]!.rawRef).toEqual(finalReply.rawRef);
    expect(JSON.stringify(session)).not.toContain(secret);

    // Following the deep link returns exactly that record, redacted.
    const slice = await createSessionRawSliceRead(d)(rawUrl(finalReply.rawRef));
    expect(slice.status).toBe(200);
    const body = SessionRawSliceSchema.parse(slice.body) as SessionRawSlice;
    expect(body.records).toHaveLength(1);
    expect(JSON.parse(body.records[0]!).message.content[0].text).toContain("Which do you prefer?");
    expect(body.truncated).toBe(false);

    const callSlice = await createSessionRawSliceRead(d)(rawUrl(turn!.toolCalls[0]!.resultRawRef));
    const callBody = callSlice.body as SessionRawSlice;
    expect(callBody.records[0]).toContain("[redacted]");
    expect(JSON.stringify(callBody)).not.toContain(secret);
  });

  test("the brief lifts the same ask into blockers and keeps state idle", async () => {
    const path = claudeQuestionTranscript("claude-n2", "sk-unused-0000000000000000000000");
    const d = deps([entry("claude", "claude-n2", path)]);
    const res = await createSessionBriefRead(d)(new URL("http://local/v1/observed-sessions/brief?ref=claude-n2"));
    const brief = res.body as ObservedSessionBrief;
    expect(brief.activity.state).toBe("idle");
    expect(brief.blockers).toContain("Awaiting choice: Which do you prefer? (Keep the cursor in SQLite | Write a sidecar file)");
  });

  test("an explicit Blocker line makes the session blocked", async () => {
    const path = writeJsonl([
      { type: "user", sessionId: "claude-n3", timestamp: "2026-06-15T12:00:00Z", message: { role: "user", content: "Release it" } },
      {
        type: "assistant", sessionId: "claude-n3", timestamp: "2026-06-15T12:00:20Z",
        message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Build is ready.\n\nBlocker: the signing key is missing." }] },
      },
    ]);
    const res = await createNormalizedSessionRead(deps([entry("claude", "claude-n3", path)]))(
      new URL("http://local/v1/observed-sessions/normalized?ref=claude-n3"),
    );
    const session = res.body as NormalizedSession;
    expect(session.state).toBe("blocked");
    expect(session.blockers).toEqual([
      expect.objectContaining({ kind: "stated_blocker", text: "Blocker: the signing key is missing." }),
    ]);
  });

  test("a plain finished turn is idle with no blockers", async () => {
    const path = writeJsonl([
      { type: "user", sessionId: "claude-n4", timestamp: "2026-06-15T12:00:00Z", message: { role: "user", content: "Rename it" } },
      {
        type: "assistant", sessionId: "claude-n4", timestamp: "2026-06-15T12:00:20Z",
        message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Renamed and tests pass." }] },
      },
    ]);
    const session = (await createNormalizedSessionRead(deps([entry("claude", "claude-n4", path)]))(
      new URL("http://local/v1/observed-sessions/normalized?ref=claude-n4"),
    )).body as NormalizedSession;
    expect(session.state).toBe("idle");
    expect(session.blockers).toEqual([]);
  });

  test("Codex tool calls pair with their outputs and the final answer question is read", async () => {
    const path = writeJsonl([
      { timestamp: "2026-06-15T12:00:00Z", type: "session_meta", payload: { id: "codex-n1", cwd: root } },
      { timestamp: "2026-06-15T12:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run the tests" }] } },
      { timestamp: "2026-06-15T12:00:02Z", type: "response_item", payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "bun test" }) } },
      { timestamp: "2026-06-15T12:00:05Z", type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "Process exited with code 0" } },
      { timestamp: "2026-06-15T12:00:06Z", type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "All green. Should I push the branch?" }] } },
      { timestamp: "2026-06-15T12:00:07Z", type: "event_msg", payload: { type: "task_complete" } },
    ]);
    const session = (await createNormalizedSessionRead(deps([entry("codex", "codex-n1", path)]))(
      new URL("http://local/v1/observed-sessions/normalized?ref=codex-n1&harness=codex"),
    )).body as NormalizedSession;
    expect(session.state).toBe("waiting_on_operator");
    expect(session.blockers[0]).toMatchObject({ kind: "question", text: "Awaiting answer: Should I push the branch?" });
    const turn = session.turns.at(-1)!;
    expect(turn.prompt?.text).toBe("Run the tests");
    expect(turn.toolCalls).toEqual([expect.objectContaining({ id: "c1", kind: "command", target: "bun test", status: "completed" })]);
    expect(turn.toolCalls[0]!.resultRawRef).not.toBeNull();
  });

  test("Codex encoded arguments and results are scrubbed before previews and preserve unrelated JSON spelling", async () => {
    const secret = 'SYNTHETIC-HEAD\nquoted"\\SYNTHETIC-TAIL';
    registerSecretValue(secret);
    const encoded = JSON.stringify(secret).replace("HEAD", "\\u0048EAD");
    const untouched = ' { "n": 1.2300, "path": "a\\/b" } ';
    const args = '{ "cmd": ' + JSON.stringify(JSON.stringify({ token: secret })) + ', "token": ' + encoded + ', "extra": ' + untouched + '}';
    const output = '[{"text":' + JSON.stringify('{"value":' + encoded + '}') + '}]';
    const path = writeJsonl([
      { type: "session_meta", payload: { id: "encoded" } },
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c", arguments: args } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "c", output } },
    ]);
    const d = deps([entry("codex", "encoded", path)]);
    const normalized = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=encoded"));
    const session = NormalizedSessionSchema.parse(normalized.body);
    const call = session.turns[0]!.toolCalls[0]!;
    const read = createSessionRawSliceRead(d);
    const payload = async (ref: SessionRawRef | null) => {
      const slice = SessionRawSliceSchema.parse((await read(rawUrl(ref))).body);
      return JSON.parse(slice.records[0]!).payload;
    };
    const argsText = (await payload(call.rawRef)).arguments;
    expect(JSON.parse(JSON.parse(argsText).cmd)).toEqual({ token: "[redacted]" });
    expect(JSON.parse(argsText).token).toBe("[redacted]");
    expect(argsText).toContain(untouched);
    const results = JSON.parse((await payload(call.resultRawRef)).output);
    expect(JSON.parse(results[0].text)).toEqual({ value: "[redacted]" });
    expect(JSON.parse(call.target!)).toEqual({ token: "[redacted]" });
    expect(JSON.stringify(session)).not.toContain("SYNTHETIC-");
  });

  test("Codex output headers preserve quoted JSON results without exposing registered values", async () => {
    const secret = 'synthetic-first\nsecond"\\last';
    registerSecretValue(secret);
    const header = 'Process exited with code 0\nOutput:\n';
    const path = writeJsonl([
      { type: "session_meta", payload: { id: "scalar" } },
      { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c", arguments: "{}" } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "c", output: header + JSON.stringify(secret) } },
    ]);
    const d = deps([entry("codex", "scalar", path)]);
    const result = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=scalar"));
    const session = NormalizedSessionSchema.parse(result.body);
    const ref = session.turns[0]!.toolCalls[0]!.resultRawRef;
    const raw = await createSessionRawSliceRead(d)(rawUrl(ref));
    const output = JSON.parse(SessionRawSliceSchema.parse(raw.body).records[0]!).payload.output;
    expect(output.startsWith(header)).toBe(true);
    expect(JSON.parse(output.slice(header.length))).toBe("[redacted]");
  });

  test("redacts before an adapter shortens its prompt or a blocker adds a prose prefix", async () => {
    const secret = "fixture-canary-start\nfixture-canary-end";
    registerSecretValue(secret);
    const input = JSON.stringify({ value: "x".repeat(176) + secret });
    const path = writeJsonl([
      { type: "turn.prompt", time: 1781524800, input },
      { type: "turn.prompt", time: 1781524801, input: JSON.stringify({ value: "x".repeat(65_536) + secret }) },
    ]);
    const d = deps([entry("kimi", "short", path)]);
    const response = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=short"));
    const prompts = NormalizedSessionSchema.parse(response.body).turns.map(turn => turn.prompt?.text);
    expect(prompts[0]).not.toContain("fixture-");
    expect(prompts[0]).toContain("[redacted]");
    expect(prompts[1]).toBe("[redacted]");

    const question = JSON.stringify(secret);
    const codex = writeJsonl([
      { type: "session_meta", payload: { id: "question" } },
      { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "q", arguments: JSON.stringify({ questions: [{ question }] }) } },
    ]);
    const read = createNormalizedSessionRead(deps([entry("codex", "question", codex)]));
    const session = NormalizedSessionSchema.parse((await read(new URL("http://local/v1/observed-sessions/normalized?ref=question"))).body);
    expect(session.blockers[0]?.text).toContain("[redacted]");
    expect(JSON.stringify(session)).not.toContain("fixture-canary");
  });

  test("Devin tool arguments and observation content retain their string envelopes, not escaped secrets", async () => {
    registerSecretValue(escapedSecret);
    const path = writeJsonl([{ session_id: "atif", steps: [{
      step_id: 1, source: "agent",
      tool_calls: [{ tool_call_id: "t", function_name: "Bash", arguments: JSON.stringify({ command: escapedSecret }) }],
      observation: { results: [{ source_call_id: "t", content: JSON.stringify([escapedSecret]) }] },
    }] }]);
    const d = deps([entry("devin", "atif", path)]);
    const result = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=atif"));
    const call = NormalizedSessionSchema.parse(result.body).turns[0]!.toolCalls[0]!;
    const read = createSessionRawSliceRead(d);
    const record = async (ref: SessionRawRef | null) => {
      const slice = SessionRawSliceSchema.parse((await read(rawUrl(ref))).body);
      return JSON.parse(slice.records[0]!);
    };
    expect(JSON.parse((await record(call.rawRef)).arguments)).toEqual({ command: "[redacted]" });
    expect(JSON.parse((await record(call.resultRawRef)).content)).toEqual(["[redacted]"]);
    expect(call.target).toBe("[redacted]");
  });

  test("harnesses the brief does not parse get the same end-of-turn read (Kimi)", async () => {
    const path = writeJsonl([
      { type: "turn.prompt", time: 1781524800, input: "Tidy the docs" },
      { type: "context.append_loop_event", time: 1781524801, event: { type: "tool.call", name: "ReadFile", toolCallId: "k1", args: { path: "README.md" } } },
      { type: "context.append_loop_event", time: 1781524802, event: { type: "tool.result", toolCallId: "k1", result: { output: "ok" } } },
      { type: "context.append_loop_event", time: 1781524803, event: { type: "content.part", part: { type: "text", text: "Docs tidied.\n\nShall I also update the changelog?" } } },
    ]);
    const session = (await createNormalizedSessionRead(deps([entry("kimi", "kimi-n1", path)]))(
      new URL("http://local/v1/observed-sessions/normalized?ref=kimi-n1&harness=kimi"),
    )).body as NormalizedSession;
    expect(session.state).toBe("waiting_on_operator");
    expect(session.blockers).toEqual([
      expect.objectContaining({ kind: "question", text: "Awaiting answer: Shall I also update the changelog?" }),
    ]);
    expect(session.turns.at(-1)!.toolCalls).toEqual([expect.objectContaining({ id: "k1", status: "completed" })]);
  });

  test("a store-backed reply links only to its own redacted record", async () => {
    registerSecretValue(escapedSecret);
    const path = writeJsonl([{ session_id: "store-1", steps: [
      { step_id: 1, source: "user", message: "First record" },
      { step_id: 2, source: "agent", message: `Finished with ${escapedSecret}` },
    ] }]);
    const d = deps([entry("devin", "store-1", path)]);
    const result = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=store-1"));
    const session = NormalizedSessionSchema.parse(result.body);
    const reply = session.turns.at(-1)!.replies[0]!;
    expect(reply.rawRef?.kind).toBe("record_id");
    expect(reply.text).toBe("Finished with [redacted]");
    const slice = await createSessionRawSliceRead(d)(rawUrl(reply.rawRef));
    const { records } = SessionRawSliceSchema.parse(slice.body);
    expect(records.map(record => JSON.parse(record).message)).toEqual(["Finished with [redacted]"]);
  });

  test("store reads refuse invalid documents and omit records beyond the byte budget", async () => {
    const path = writeJsonl([{ session_id: "store-2", steps: [
      { step_id: 1, source: "agent", message: "x".repeat(NORMALIZED_SESSION_LIMITS.rawSliceBytes) },
    ] }]);
    const d = deps([entry("devin", "store-2", path)]);
    const normalized = createNormalizedSessionRead(d);
    const raw = createSessionRawSliceRead(d);
    const url = new URL("http://local/v1/observed-sessions/normalized?ref=store-2");
    const session = NormalizedSessionSchema.parse((await normalized(url)).body);
    const link = rawUrl(session.turns[0]!.replies[0]!.rawRef);
    expect(await raw(link)).toMatchObject({ status: 200, body: { records: [], bytes: 0, truncated: true } });
    writeFileSync(path, '{"steps":[');
    const malformed = { status: 422, body: { error: "session_source_malformed" } };
    expect(await normalized(url)).toEqual(malformed);
    expect(await raw(link)).toEqual(malformed);
  });

  test("tail-window links preserve file byte offsets across multibyte text", async () => {
    const path = writeJsonl([
      { padding: "é".repeat(300_000) },
      { type: "user", sessionId: "large", timestamp: "2026-06-15T12:00:00Z", message: { role: "user", content: "Café?" } },
      { type: "assistant", sessionId: "large", timestamp: "2026-06-15T12:00:00Z", message: { role: "assistant", content: [{ type: "text", text: "Oui." }], stop_reason: "end_turn" } },
    ]);
    const d = deps([entry("claude", "large", path)]);
    const result = await createNormalizedSessionRead(d)(new URL("http://local/v1/observed-sessions/normalized?ref=large"));
    const session = NormalizedSessionSchema.parse(result.body);
    expect(session.coverage.windowTruncated).toBe(true);
    const slice = await createSessionRawSliceRead(d)(rawUrl(session.turns[0]!.replies[0]!.rawRef));
    const body = SessionRawSliceSchema.parse(slice.body);
    expect(body.records.map(record => JSON.parse(record).type)).toEqual(["assistant"]);
  });

  test("turn bounds keep the newest turns and count the rest", async () => {
    const records: unknown[] = [];
    for (let i = 0; i < 4; i += 1) {
      records.push({ type: "user", sessionId: "claude-n5", timestamp: `2026-06-15T12:0${i}:00Z`, message: { role: "user", content: `Task ${i}` } });
      records.push({ type: "assistant", sessionId: "claude-n5", timestamp: `2026-06-15T12:0${i}:10Z`, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: `Done ${i}.` }] } });
    }
    const read = createNormalizedSessionRead(deps([entry("claude", "claude-n5", writeJsonl(records))]));
    const session = (await read(new URL("http://local/v1/observed-sessions/normalized?ref=claude-n5&turns=2"))).body as NormalizedSession;
    expect(session.turns.map((turn) => [turn.index, turn.prompt?.text])).toEqual([[2, "Task 2"], [3, "Task 3"]]);
    expect(session.coverage.turnsOmitted).toBe(2);

    expect((await read(new URL("http://local/v1/observed-sessions/normalized?ref=claude-n5&turns=0"))).status).toBe(400);
    expect((await read(new URL("http://local/v1/observed-sessions/normalized?ref=claude-n5&turns=21"))).status).toBe(400);
    expect((await read(new URL("http://local/v1/observed-sessions/normalized?ref=claude-n5&path=unrelated.jsonl"))).status).toBe(400);
  });
});

describe("raw slice read containment", () => {
  const path = claudeQuestionTranscript("claude-r1", "sk-raw-0000000000000000000000000");
  const other = claudeQuestionTranscript("claude-r2", "sk-raw-1111111111111111111111111");
  const d = deps([entry("claude", "claude-r1", path), entry("claude", "claude-r2", other)]);
  const read = createSessionRawSliceRead(d);
  const ref = (overrides: Partial<SessionRawRef & { byteStart: number; byteEnd: number }>) => ({
    kind: "jsonl_span", harness: "claude", nativeSessionId: "claude-r1", byteStart: 0, byteEnd: 10, ...overrides,
  });

  test("rejects refs that do not validate, carry a path, or point at no session", async () => {
    expect((await read(rawUrl({ kind: "file", path: "unrelated.jsonl" }))).status).toBe(400);
    expect((await read(rawUrl({ ...ref({}), path: "unrelated.jsonl" }))).status).toBe(400);
    expect((await read(rawUrl(ref({ byteStart: 10, byteEnd: 5 })))).status).toBe(400);
    expect((await read(rawUrl(ref({ nativeSessionId: "missing" })))).status).toBe(404);
    expect((await read(new URL("http://local/v1/observed-sessions/raw?rawRef=not-json"))).status).toBe(400);
    expect((await read(rawUrl(ref({}), "&path=unrelated.jsonl"))).status).toBe(400);
  });

  test("rejects misaligned starts and ends, out-of-range starts and wrong ref kinds", async () => {
    expect(await read(rawUrl(ref({ byteStart: 0, byteEnd: 10 })))).toEqual({
      status: 400, body: { error: "raw_ref_misaligned" },
    });
    expect((await read(rawUrl(ref({ byteStart: 3, byteEnd: 1_000_000 })))).status).toBe(400);
    expect((await read(rawUrl(ref({ byteStart: 10_000_000, byteEnd: 10_000_010 })))).status).toBe(416);
    expect((await read(rawUrl({ kind: "record_id", harness: "claude", nativeSessionId: "claude-r1", recordId: "x" }))).status).toBe(400);
  });

  test("accepts complete JSON at EOF without a newline but omits an unfinished write", async () => {
    const file = writeJsonl([]);
    const slice = createSessionRawSliceRead(deps([entry("claude", "claude-r1", file)]));
    const record = JSON.stringify({ text: "café" });
    const byteEnd = Buffer.byteLength(record);
    writeFileSync(file, record);
    expect(await slice(rawUrl(ref({ byteEnd })))).toMatchObject({
      status: 200, body: { records: [record], bytes: byteEnd, truncated: false },
    });
    writeFileSync(file, record.slice(0, -1));
    expect(await slice(rawUrl(ref({ byteEnd: byteEnd - 1 })))).toMatchObject({
      status: 200, body: { records: [], bytes: 0, truncated: true },
    });
  });

  test("a byte cap drops the entire cut record, even the first, and cannot mask a bad end", async () => {
    const file = writeJsonl([]);
    const slice = createSessionRawSliceRead(deps([entry("claude", "claude-r1", file)]));
    const secret = "registered-secret-crossing-boundary";
    registerSecretValue(secret);
    for (const prefix of ["", "{}\n"]) {
      const start = prefix + '{"text":"';
      const text = start.padEnd(NORMALIZED_SESSION_LIMITS.rawSliceBytes - 11, "x") + secret + '"}\n';
      writeFileSync(file, text);
      expect(await slice(rawUrl(ref({ byteEnd: text.length })))).toMatchObject({
        status: 200, body: { records: prefix ? ["{}"] : [], bytes: prefix.length, truncated: true },
      });
      expect((await slice(rawUrl(ref({ byteEnd: text.length - 1 })))).status).toBe(400);
    }
  });

  test("scrubs decoded JSON keys and values, skipping malformed lines without echoing them", async () => {
    registerSecretValue(escapedSecret);
    const file = writeJsonl([]);
    const valid = JSON.stringify({ nested: [{ [escapedSecret]: escapedSecret }] }).replaceAll("test", "\\u0074est") + "\n";
    const text = valid + '{"bad":"unfinished\n';
    writeFileSync(file, text);
    const slice = createSessionRawSliceRead(deps([entry("claude", "claude-r1", file)]));
    const result = await slice(rawUrl(ref({ byteEnd: Buffer.byteLength(text) })));
    const body = SessionRawSliceSchema.parse(result.body);
    expect(body.records.map(record => JSON.parse(record))).toEqual([{ nested: [{ "[redacted]": "[redacted]" }] }]);
    expect(body.bytes).toBe(Buffer.byteLength(valid));
    expect(body.truncated).toBe(true);
  });

  test("nested decoding fails closed at depth and before clipping, without rewriting ordinary text", async () => {
    const secret = "canary-begin\ncanary-end";
    registerSecretValue(secret);
    let deep = secret;
    for (let n = 0; n < 8; n++) deep = JSON.stringify({ args: deep });
    const prose = '[1] Try "the other one" with a literal \\n or [a,b].';
    const scalar = 'Result of "test": ' + JSON.stringify(secret) + " (done)";
    const record = { prose, scalar, args: deep, result: JSON.stringify({ [secret]: secret }), output: "Command output:\n" + JSON.stringify([true, secret]) };
    const file = writeJsonl([]);
    const slice = createSessionRawSliceRead(deps([entry("claude", "claude-r1", file)]));
    const read = async (value: unknown) => {
      const line = JSON.stringify(value) + "\n";
      writeFileSync(file, line);
      return SessionRawSliceSchema.parse((await slice(rawUrl(ref({ byteEnd: Buffer.byteLength(line) })))).body);
    };
    const body = await read(record);
    const decoded = JSON.parse(body.records[0]!);
    expect(decoded.prose).toBe(prose);
    expect(decoded.scalar).toBe('Result of "test": "[redacted]" (done)');
    expect(JSON.parse(decoded.result)).toEqual({ "[redacted]": "[redacted]" });
    expect(JSON.parse(decoded.output.split("\n")[1])).toEqual([true, "[redacted]"]);
    expect(decoded.args).not.toContain("canary-");
    const many = JSON.stringify([...Array(2_100).fill("\n"), secret]);
    const limited = await read({ output: many });
    expect(JSON.parse(limited.records[0]!).output).toBe("[redacted]");
    const clipped = await read({ output: JSON.stringify({ text: "x".repeat(NORMALIZED_SESSION_LIMITS.rawLineChars - 40) + secret + "y".repeat(40) }) });
    expect(clipped.truncated).toBe(true);
    expect(clipped.records[0]).toContain("[redacted]");
    expect(clipped.records[0]).not.toContain("canary-");
  });

  test("redacts a full record before applying the character limit", async () => {
    registerSecretValue(escapedSecret);
    const text = "x".repeat(NORMALIZED_SESSION_LIMITS.rawLineChars - 12) + escapedSecret + "more text";
    const file = writeJsonl([text]);
    const slice = createSessionRawSliceRead(deps([entry("claude", "claude-r1", file)]));
    const result = await slice(rawUrl(ref({ byteEnd: Buffer.byteLength(JSON.stringify(text)) + 1 })));
    const body = SessionRawSliceSchema.parse(result.body);
    expect(body.truncated).toBe(true);
    expect(body.records[0]?.endsWith("[redacted]…")).toBe(true);
  });

  test("a span only reaches its own session's transcript", async () => {
    const own = (await read(rawUrl(ref({ byteStart: 0, byteEnd: 1_000_000 })))).body as SessionRawSlice;
    expect(own.identity.nativeSessionId).toBe("claude-r1");
    expect(own.records.every((record) => !record.includes("claude-r2"))).toBe(true);
  });

  test("a symlinked transcript is not followed", async () => {
    const dir = join(root, "linked");
    mkdirSync(dir, { recursive: true });
    const link = join(dir, "link.jsonl");
    symlinkSync(path, link);
    const res = await createSessionRawSliceRead(deps([entry("claude", "claude-r3", link)]))(
      rawUrl(ref({ nativeSessionId: "claude-r3", byteStart: 0, byteEnd: 100 })),
    );
    expect(res.status).toBe(503);
  });
});

test("JSON Schema derives from the Zod contract", () => {
  const schemas = normalizedSessionJsonSchemas();
  const props = (schemas.normalizedSession as { properties: Record<string, unknown> }).properties;
  expect(Object.keys(props)).toEqual(expect.arrayContaining(["schema", "identity", "state", "blockers", "turns", "rawRef", "coverage"]));
  expect(JSON.stringify(schemas.rawRef)).toContain("jsonl_span");
  expect(JSON.stringify(schemas.rawRef)).toContain("record_id");
});
