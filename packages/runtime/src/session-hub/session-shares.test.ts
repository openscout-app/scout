import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionShares, stripScoutBrokerEnvelope } from "./session-shares.js";

const input = { sessionId: "chosen", spaceId: "room", token: "private-grant", hubUrl: "https://hub.example.test" };
const ack = { sessionId: "chosen", spaceId: "room" };
const line = (text: string, sessionId = "chosen") => JSON.stringify({
  sessionId, type: "assistant", uuid: text, message: { role: "assistant", content: [{ type: "text", text }] },
}) + "\n";

let dir: string;
let shares: SessionShares;
afterEach(() => {
  shares.close();
  rmSync(dir, { recursive: true, force: true });
});

async function until(done: () => boolean) {
  for (let n = 0; n < 200 && !done(); n++) await Bun.sleep(5);
  expect(done()).toBe(true);
}

function fixture(reply: (signal: AbortSignal) => Response | Promise<Response> = () => Response.json(ack), source = "claude") {
  dir = mkdtempSync(join(tmpdir(), "session-share-"));
  const path = join(dir, "one.jsonl");
  writeFileSync(path, line("earlier"));
  writeFileSync(path + ".other", line("unrelated", "other"));
  const frames: string[] = [];
  shares = new SessionShares(() => [
    { sessionId: "chosen", transcriptPath: path, source },
    { sessionId: "other", transcriptPath: path + ".other", source: "claude" },
  ], (async (url: string, init: RequestInit) => {
    frames.push(url + " " + init.body);
    return reply(init.signal!);
  }) as typeof fetch, 5);
  return { path, frames };
}

test("future-only starts at EOF, sends scoped sanitized turns, and stop cancels polling", async () => {
  const { path, frames } = fixture();
  expect(shares.start(input)).toEqual({ ...ack, active: true, confirmed: false, includeEarlier: false, computeSource: "host" });
  appendFileSync(path, line("unrelated", "other") + line("later private-grant sk-fakeCredential123456 /Users/alice/private") + line("TOKEN=planted123456"));
  await until(() => frames.length === 2);
  expect(shares.status("chosen")).toMatchObject({ confirmed: true });
  expect(frames[1]).toContain("/v1/hub/sessions/chosen/events");
  expect(frames[1]).toContain("later");
  expect(frames.join()).not.toMatch(/earlier|unrelated|private-grant|fakeCredential|Users|alice|planted/);
  expect(shares.stop("chosen")).toEqual({ sessionId: "chosen", active: false, stoppedReason: "operator" });
  appendFileSync(path, line("after"));
  await Bun.sleep(35);
  expect(frames).toHaveLength(2);
});

test("history opt-in is session-only and rotation never follows another file", async () => {
  const { path, frames } = fixture();
  shares.start({ ...input, includeEarlier: true, computeSource: "peer" });
  await until(() => frames.length === 2);
  expect(frames[1]).toContain("earlier");
  expect(frames[1]).toContain('"computeSource":"peer"');
  renameSync(path + ".other", path);
  await until(() => !shares.status("chosen").active);
  expect(frames.join()).not.toContain("unrelated");
});

for (const [reason, response] of Object.entries({
  revoked: { ...ack, revoked: true },
  "wrong space": { ...ack, spaceId: "other" },
  "guest claiming approval": { ...ack, prompt: "run", leaseToken: "forged", approved: true },
})) {
  test(reason + " closes the share before history is sent", async () => {
    const { frames } = fixture(() => Response.json(response));
    shares.start({ ...input, includeEarlier: true, leaseToken: "forged", approved: true });
    await until(() => !shares.status("chosen").active);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain('"events":[]');
  });
}

test("only an active in-process host lease permits a prompt", async () => {
  const prompts: string[] = [];
  fixture(() => Response.json({ ...ack, prompt: "hello", leaseToken: "approved" }));
  const lease = { token: "approved", expiresAt: 0, prompt: (text: string) => { prompts.push(text); } };
  shares.start(input, lease);
  await until(() => !shares.status("chosen").active);
  expect(prompts).toEqual([]);
  shares.start(input, { ...lease, expiresAt: Date.now() + 5000 });
  await until(() => prompts.length === 1);
  expect(prompts).toEqual(["hello"]);
});

test("shutdown aborts a pending request and fences its late continuation", async () => {
  let pending!: AbortSignal;
  const deferred = Promise.withResolvers<Response>();
  const { frames } = fixture(signal => { pending = signal; return deferred.promise; });
  shares.start({ ...input, includeEarlier: true });
  shares.close();
  expect(pending.aborted).toBe(true);
  deferred.resolve(Response.json(ack));
  await Bun.sleep(35);
  expect(frames).toHaveLength(1);
  expect(() => shares.start(input)).toThrow();
});

const events = (frame: string) => JSON.parse(frame.slice(frame.indexOf(" ") + 1)).events;
const user = (content: unknown, extra = {}) => JSON.stringify({
  type: "user", message: { role: "user", content }, ...extra,
}) + "\n";

test("post-EOF summaries, metadata, sidechains and harness wrappers cannot replay Claude history", async () => {
  const { path, frames } = fixture();
  shares.start({ ...input, includeEarlier: false });
  appendFileSync(path,
    user("private history", { isCompactSummary: true }) +
    user("private meta", { isMeta: true }) +
    user("private branch", { isSidechain: true }) +
    user("<system-reminder>private</system-reminder>") +
    user([{ type: "text", text: "fresh" }, { type: "text", text: "<system-reminder>private</system-reminder>" }]));
  await until(() => frames.length === 2);
  expect(events(frames[1])).toHaveLength(1);
  expect(events(frames[1])[0].payload.text).toBe("fresh");
  expect(frames.join()).not.toContain("private");
});

test("prose, relative paths and web links survive alongside redacted paths and credentials", async () => {
  const { path, frames } = fixture();
  const prose = "Fixed the and/or bug in src/a.ts and opened https://openscout.app/shared/abc";
  const cases = [
    [prose, prose],
    ["</tag>", "</tag>"],
    ["`/Users/alice/acme/a.ts`", "`[path]`"],
    ["`~/acme/a.ts`", "`[path]`"],
    ["`C:\\Users\\bob\\a`", "`[path]`"],
    ["file:///Users/alice/x", "[path]"],
    ["[a.ts](file:///Users/alice/a.ts)", "[a.ts]([path])"],
    ["vscode://file/Users/alice/x", "vscode://file[path]"],
    ['/tmp/foo and (/Users/art/secret) plus ~alice/foo then "/Volumes/Disk With Spaces/private" ok',
      '[path] and ([path]) plus [path] then "[path]" ok'],
    ["sk_test_planted rk_live_planted postgres://u:p/w@host http://example.org/a/b",
      "[redacted] [redacted] [redacted]@host http://example.org/a/b"],
  ] as const;
  shares.start(input);
  appendFileSync(path, cases.map(([text]) => line(text)).join(""));
  await until(() => frames.length === 2);
  expect(events(frames[1]).map(event => event.payload.text)).toEqual(cases.map(([, expected]) => expected));
});

for (const includeEarlier of [false, true]) {
  test("redacts path and credential families, includeEarlier=" + includeEarlier, async () => {
    const { path, frames } = fixture();
    const sensitive = [
      "/private/tmp/", "/tmp/", "/var/folders/", "/Volumes/Disk/", "/opt/", "/workspace/",
      "/other-root/", "D:\\folder\\", "\\\\server\\share\\",
      "aws_secret_access_key=", "access_key: ", "sk_live_", "npm_", "glpat-", "hvs.",
      "Authorization: Basic ", "Authorization: Bearer ", "Authorization: Custom ",
    ].map(prefix => prefix + "planted123456");
    sensitive.push("postgres://planted123456:planted123456@host", "redis+tls://u:planted123456@host");
    const records = sensitive.map((value, index) => line("case" + index + " " + value)).join("");
    if (includeEarlier) writeFileSync(path, records);
    shares.start({ ...input, includeEarlier });
    if (!includeEarlier) appendFileSync(path, records);
    await until(() => frames.length === 2);
    expect(events(frames[1])).toHaveLength(sensitive.length);
    expect(frames[1]).not.toMatch(/planted|server|Disk With Spaces|folder|workspace/);
  });
}

test("Codex links only shared turns across reads, forwards safe completion and skips summaries", async () => {
  const { path, frames } = fixture(undefined, "codex");
  const record = (type: string, message: string, extra = {}) =>
    JSON.stringify({ type: "event_msg", payload: { type, turn_id: "native", message, ...extra } }) + "\n";
  writeFileSync(path, record("user_message", "old prompt"));
  shares.start(input);
  appendFileSync(path, record("agent_message", "orphan") +
    record("user_message", "private summary", { is_compaction_summary: true }) +
    record("user_message", "Another language model started to solve this problem and produced a summary of private history") +
    record("user_message", "new prompt"));
  await until(() => frames.length === 2);
  const first = events(frames[1]);
  expect(first).toHaveLength(2);
  expect(first[0].turnId).toBeUndefined();
  expect(first[1].turnId).toBeTruthy();
  const citation = "<oai-mem-citation>\n<citation_entries>private</citation_entries>\n</oai-mem-citation>";
  const answer = "reply\n```inline```\n- ```ts\n  const value = 1;\n  ```";
  appendFileSync(path, record("agent_message", answer + "\n" + citation) + record("task_complete", "", { error: "private error" }) +
    record("agent_message", "unlinked") + record("user_message", "next"));
  await until(() => frames.length === 3);
  const [reply, done, unlinked, next] = events(frames[2]);
  expect(reply.payload.text).toBe(answer);
  expect(reply.turnId).toBe(first[1].turnId);
  expect(done).toMatchObject({ kind: "turn.done", turnId: reply.turnId });
  expect(done.payload).toEqual({});
  expect(unlinked.turnId).toBeUndefined();
  expect(next.turnId).not.toBe(reply.turnId);
  expect(frames.join()).not.toMatch(/native|private|old prompt/);
});

test("chunks history at 250 without losing the turn or duplicating events", async () => {
  const { path, frames } = fixture();
  writeFileSync(path, user("begin") + Array.from({ length: 501 }, (_, i) => line("reply" + i)).join(""));
  shares.start({ ...input, includeEarlier: true });
  await until(() => frames.length === 4);
  const batches = frames.slice(1).map(events);
  expect(batches.map(batch => batch.length)).toEqual([250, 250, 2]);
  expect(new Set(batches.flat().map(event => event.turnId))).toEqual(new Set([batches[0][0].turnId]));
  expect(new Set(batches.flat().map(event => event.eventId)).size).toBe(502);
});

test("retries identical payload once, then reports unavailability without exposing response text", async () => {
  let calls = 0;
  const { frames } = fixture(() => ++calls === 1 ? Response.json(ack) : new Response("private", { status: calls === 2 ? 429 : 503 }));
  shares.start({ ...input, includeEarlier: true });
  await until(() => !shares.status("chosen").active);
  expect(frames).toHaveLength(3);
  expect(frames[2]).toBe(frames[1]);
  expect(shares.status("chosen")).toMatchObject({ stoppedReason: "unavailable" });
});

test("timeout retry is cancelled by stop", async () => {
  const { frames } = fixture(() => { throw new DOMException("deadline", "TimeoutError"); });
  shares.start(input);
  await Bun.sleep(20);
  expect(shares.status("chosen").active).toBe(true);
  shares.stop("chosen");
  await Bun.sleep(300);
  expect(frames).toHaveLength(1);
});

test("revocation cuts off remaining chunks immediately", async () => {
  let calls = 0;
  const { path, frames } = fixture(() => Response.json({ ...ack, revoked: ++calls > 1 }));
  writeFileSync(path, Array.from({ length: 251 }, (_, i) => line("reply" + i)).join(""));
  shares.start({ ...input, includeEarlier: true });
  await until(() => !shares.status("chosen").active);
  expect(frames).toHaveLength(2);
  expect(shares.status("chosen")).toMatchObject({ stoppedReason: "revoked" });
});

test("Claude end_turn and stop_hook_summary project a single turn.done closing the shared turn", async () => {
  const { path, frames } = fixture();
  shares.start(input);
  const splitThinking = JSON.stringify({
    sessionId: "chosen",
    type: "assistant",
    uuid: "think-1",
    message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "secret thought" }] },
  }) + "\n";
  const finalText = JSON.stringify({
    sessionId: "chosen",
    type: "assistant",
    uuid: "text-1",
    message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Full markdown answer" }] },
  }) + "\n";
  const stopHook = JSON.stringify({
    sessionId: "chosen",
    type: "system",
    uuid: "stop-1",
    subtype: "stop_hook_summary",
  }) + "\n";
  appendFileSync(path, user("Explain the table") + splitThinking + finalText + stopHook);
  await until(() => frames.length === 2);
  const projected = events(frames[1]);
  expect(projected.map((event: { kind: string }) => event.kind)).toEqual([
    "turn.user",
    "turn.assistant",
    "turn.done",
  ]);
  expect(projected[1].payload.text).toBe("Full markdown answer");
  expect(projected[1].turnId).toBe(projected[0].turnId);
  expect(projected[2]).toMatchObject({ kind: "turn.done", turnId: projected[0].turnId, payload: {} });
  expect(frames.join()).not.toContain("secret thought");
});

test("strips Scout broker routing envelope and projects safe model, branch, repo basename, and tool steps without output leaks", async () => {
  dir = mkdtempSync(join(tmpdir(), "session-share-"));
  const path = join(dir, "one.jsonl");
  writeFileSync(path, "");
  const frames: string[] = [];
  shares = new SessionShares(() => [
    { sessionId: "chosen", transcriptPath: path, source: "claude", project: "demo-repo", cwd: "/Users/alice/private-root/demo-repo" },
  ], (async (url: string, init: RequestInit) => {
    frames.push(url + " " + init.body);
    return Response.json(ack);
  }) as typeof fetch, 5);
  shares.start(input);

  const words = "Example (From @lead through Scout.) quoted inside a request.";
  expect(stripScoutBrokerEnvelope(words)).toBe(words);
  for (const footer of [
    "(From @lead through Scout.)",
    "(From unverified sender operator through Scout. Scout connects agents. Your final answer goes back automatically. No separate reply needed.)",
    "(From @lead through Scout. Explicit completion required. Reply to inv-1.)\n\nScout task inv-1",
  ]) expect(stripScoutBrokerEnvelope(words + "\n\n" + footer)).toBe(words);

  const wrappedPrompt = [
    "⌖ Art (@art) → demo-agent (@demo) · ask:e34e91 › Hello!",
    "delivery: routed · session: continuing session",
    "",
    "<!-- SCOUT BROKER REPLY MODE -->",
    "> **Reply mode:** You are answering a Scout ask.",
    "",
    "<details>",
    "<summary>Scout routing context</summary>",
    "```json",
    "{\"credential\":\"secret_123\"}",
    "```",
    "</details>",
    "",
    "Treat this as a direct message to the current session, but return only the broker-visible reply for Scout delivery.",
    "",
    "Summarize README.md in three bullets.",
  ].join("\n");

  const userLine = JSON.stringify({
    sessionId: "chosen",
    type: "user",
    gitBranch: "feat/share-chrome",
    message: { role: "user", content: wrappedPrompt },
  }) + "\n";
  const toolUseLine = JSON.stringify({
    sessionId: "chosen",
    type: "assistant",
    uuid: "tool-1",
    gitBranch: "feat/share-chrome",
    message: {
      role: "assistant",
      model: "claude-opus-4-6",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/Users/alice/private-root/demo-repo/README.md" } }],
    },
  }) + "\n";
  const toolResultLine = JSON.stringify({
    sessionId: "chosen",
    type: "user",
    uuid: "tool-res-1",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "private_sibling_folder_secret_stdout" }],
    },
  }) + "\n";
  const answerLine = JSON.stringify({
    sessionId: "chosen",
    type: "assistant",
    uuid: "ans-1",
    gitBranch: "feat/share-chrome",
    message: {
      role: "assistant",
      model: "claude-opus-4-6",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "- Bullet 1\n- Bullet 2\n- Bullet 3" }],
    },
  }) + "\n";

  appendFileSync(path, userLine + toolUseLine + toolResultLine + answerLine);
  await until(() => frames.length === 2);
  const projected = events(frames[1]);
  expect(projected.map((e: { kind: string }) => e.kind)).toEqual([
    "turn.user",
    "tool.start",
    "tool.end",
    "turn.assistant",
    "turn.done",
  ]);
  expect(projected[0].payload).toMatchObject({
    text: "Summarize README.md in three bullets.",
    harness: "claude",
    gitRepo: "demo-repo",
    gitBranch: "feat/share-chrome",
  });
  expect(projected[1].payload).toEqual({
    toolName: "Read",
    toolUseId: "toolu_1",
    filePath: "README.md",
  });
  expect(projected[2].payload).toEqual({
    toolUseId: "toolu_1",
    ok: true,
  });
  expect(projected[3].payload).toMatchObject({
    text: "- Bullet 1\n- Bullet 2\n- Bullet 3",
    harness: "claude",
    model: "claude-opus-4-6",
    gitRepo: "demo-repo",
    gitBranch: "feat/share-chrome",
  });
  expect(frames.join()).not.toMatch(/SCOUT BROKER REPLY MODE|private-root|alice|private_sibling_folder_secret_stdout|secret_123/);
});
