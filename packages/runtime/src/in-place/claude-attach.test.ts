import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClaudeSessionRecord } from "../claude-session-records.js";
import { buildBackgroundInvocationPrompt } from "../local-agents.js";
import { findClaudeBackground } from "./claude-attach.js";
import { deliverInPlace, probeInPlace } from "./deliver.js";
import { readInPlaceCheckpoint } from "./checkpoint.js";

// Real private PTY, fixture executable only. No user session or Claude account.
const fixture = String.raw`#!/usr/bin/env bun
import { appendFileSync, readFileSync, unlinkSync } from "node:fs";
const root = process.env.CLAUDE_CONFIG_DIR;
const job = JSON.parse(readFileSync(root + "/agent", "utf8"));
if (process.argv[2] === "agents" && process.argv[3] === "--json") {
  console.log(JSON.stringify(job));
  process.exit(0);
}
if (process.argv[2] !== "attach" || process.argv[3] !== job[0].id) process.exit(1);
const rule = "─".repeat(40);
let draft = process.env.DRAFT || "";
const draw = () => process.stdout.write("\x1b[2J\x1b[H" + rule + "\r\n❯ " +
  (draft ? draft.replaceAll("\n", "\r\n  ") : "\x1b[2mghost text\x1b[0m") +
  "\r\n" + rule + "\x1b[" + (draft.split("\n").length + 1) + ";" + (3 + draft.split("\n").at(-1).length) + "H\x1b[?25h");
process.stdin.setRawMode(true);
let input = "";
process.stdin.on("data", chunk => {
  input += chunk.toString();
  while (input.includes("\x1b[201~")) {
    if (!input.startsWith("\x1b[200~")) process.exit(2);
    draft += input.slice(6, input.indexOf("\x1b[201~"));
    input = input.slice(input.indexOf("\x1b[201~") + 6);
    if (process.env.DROP_TRANSCRIPT) unlinkSync(root + "/projects/-start/" + job[0].sessionId + ".jsonl");
    if (process.env.MISMATCH) draft += " changed";
    draw();
  }
  if (input === "\x15") {
    draft = "";
    input = "";
    appendFileSync(root + "/cleanup", "cleared");
    draw();
  }
  if (input === "\r") {
    const row = { type: "user", sessionId: job[0].sessionId, message: { content: draft } };
    appendFileSync(root + "/projects/-start/" + row.sessionId + ".jsonl", JSON.stringify(row) + "\n");
    process.exit(0);
  }
});
draw();
`;

test("background prompts retain operator attribution and the explicit reply contract", () => {
  const request = {
    id: "inv-1", requesterId: "operator", requesterNodeId: "local", targetAgentId: "target", action: "status",
    task: "Review the change", messageId: "msg-1", conversationId: "dm.peer.target", ensureAwake: true, stream: false, createdAt: 1,
  } as const;
  expect(buildBackgroundInvocationPrompt(request)).toBe("Review the change\n\nScout task inv-1");
  expect(buildBackgroundInvocationPrompt({ ...request, metadata: {
    attribution: { actorId: "peer", rootActorId: "peer", source: "unverified" },
  } })).toContain("unverified sender operator");
  expect(buildBackgroundInvocationPrompt({ ...request, metadata: { completion: { mode: "explicit" } } }))
    .toContain("reply with ref inv-1");
  expect(buildBackgroundInvocationPrompt({ ...request, requesterId: "peer", action: "wake" })).toContain("No reply needed");
});

test.skipIf(!Bun.which("tmux"))("background delivery revalidates identity and the composer, then confirms only a new original-session turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "attach-test-"));
  try {
    const sessionId = "4cc36bba-a893-461f-a5b1-79c1f6b7e088";
    const job = { sessionId, id: "abcdef01", pid: 7045, cwd: "/current", kind: "background", state: "done", status: "idle" };
    const record = parseClaudeSessionRecord(JSON.stringify({ ...job, jobId: job.id, kind: "bg" }), "fixture");
    if (!record) throw new Error("Invalid Claude fixture");
    const bin = join(root, "claude");
    const transcript = join(root, "projects", "-start", sessionId + ".jsonl");
    await mkdir(join(root, "projects", "-start"), { recursive: true });
    await mkdir(join(root, "jobs", job.id), { recursive: true });
    await writeFile(join(root, "jobs", job.id, "state.json"), JSON.stringify({ sessionId, originCwd: "/start" }));
    await writeFile(transcript, "");
    await writeFile(bin, fixture, { mode: 0o700 });
    const env = { ...process.env, CLAUDE_CONFIG_DIR: root, OPENSCOUT_CLAUDE_BIN: bin, DRAFT: "", MISMATCH: "", DROP_TRANSCRIPT: "" };
    const jobs = (...rows: object[]) => writeFile(join(root, "agent"), JSON.stringify(rows));
    const deps = {
      findHerdrPane: async () => null, findClaudeRecord: async () => record, locateProcess: async () => null,
      scoutLaunchedTmuxSessions: async () => new Set<string>(),
      askClaudeChannel: async () => ({ ok: false as const, code: "channel_unavailable" as const, message: "off" }),
      findClaudeBackground: () => findClaudeBackground(record, env),
    };
    const target = { sessionId, harness: "claude", requireExactHarness: true };
    const body = buildBackgroundInvocationPrompt({
      id: "inv-1", requesterId: "peer", requesterNodeId: "local", targetAgentId: "target", action: "status",
      task: "Please review this\nClaude should not resume a copy\nCodex keeps the discussion\n❯ quoted prompt",
      messageId: "msg-review", conversationId: "dm.peer.target", ensureAwake: true, stream: false, createdAt: 1,
    });
    expect(body).toContain("Scout task inv-1");
    expect(body).toContain("msg-review");
    expect(body.split("\n").length).toBeLessThanOrEqual(16);
    let checkpoints = 0;
    const input = { ...target, body, beforeKeystroke() { checkpoints++; } };
    await jobs(job, { ...job, id: "12345678" });
    expect(await probeInPlace(target, deps)).toMatchObject({ live: false, held: true });
    await jobs({ ...job, state: "blocked" });
    expect(await deliverInPlace(input, deps)).toMatchObject({ ok: false, code: "session_blocked" });
    await jobs(job);
    expect(await probeInPlace(target, deps)).toMatchObject({ live: true, via: "claude-attach", activity: "idle" });
    for (const unsafe of ["@file", "# heading", "&task", "!run", "/clear", "x\n".repeat(16)]) {
      expect(await deliverInPlace({ ...input, body: unsafe }, deps)).toMatchObject({ ok: false, nothingSent: true });
    }
    await jobs({ ...job, state: "working" });
    expect(await probeInPlace(target, deps)).toMatchObject({ activity: "busy" });
    await writeFile(transcript, JSON.stringify({ sessionId, type: "system", subtype: "turn_duration" }) + "\n");
    expect(await probeInPlace(target, deps)).toMatchObject({ activity: "idle" });
    await jobs(job);
    await writeFile(transcript, "");
    env.DRAFT = "my draft";
    expect(await deliverInPlace(input, deps)).toMatchObject({ ok: false, nothingSent: true });
    expect(checkpoints).toBe(0);
    env.DRAFT = "";
    const changed = await deliverInPlace({ ...input, beforeKeystroke: () => jobs({ ...job, pid: 123 }) }, deps);
    expect(changed).toMatchObject({ ok: false, code: "in_place_failed", nothingSent: true });
    expect(await readFile(transcript, "utf8")).toBe("");
    await jobs(job);
    env.MISMATCH = "1";
    const mismatch = await deliverInPlace({ ...target, body }, deps);
    expect(mismatch).toMatchObject({ ok: false, code: "in_place_failed" });
    expect("nothingSent" in mismatch).toBe(false);
    expect(await readFile(transcript, "utf8")).toBe("");
    env.MISMATCH = "";
    env.DROP_TRANSCRIPT = "1";
    const recovered = await deliverInPlace({ ...target, body: "only my text" }, deps);
    expect(recovered).toMatchObject({ ok: false, detail: "Transcript unavailable. Scout removed its unsent draft." });
    expect(await readFile(join(root, "cleanup"), "utf8")).toBe("cleared");
    expect(await Bun.file(transcript).exists()).toBe(false);
    env.DROP_TRANSCRIPT = "";
    await writeFile(transcript, "");
    const sent = await deliverInPlace(input, deps);
    expect(sent).toMatchObject({ ok: true, via: "claude-attach" });
    expect(checkpoints).toBe(1);
    expect(JSON.parse(await readFile(transcript, "utf8")).message.content).toBe(body);
    const saved = { ...sent, phase: "typing", since: 1, at: 2, transcriptOffset: 0 };
    expect(readInPlaceCheckpoint({ inPlace: saved })?.phase).toBe("typing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
