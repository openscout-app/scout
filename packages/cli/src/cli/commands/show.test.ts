import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutCommandContext } from "../context.ts";
import { runShowCommand } from "./show.ts";
const originalFetch = globalThis.fetch;
const ENV_KEYS = ["OPENSCOUT_BROKER_URL", "OPENSCOUT_BROKER_PORT", "OPENSCOUT_BROKER_SOCKET_PATH", "OPENSCOUT_BROKER_SOCKET_ONLY"] as const;
const savedEnv = new Map<string, string | undefined>();
let dir: string;
let server: ReturnType<typeof Bun.serve> | undefined;
beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  dir = mkdtempSync(join(tmpdir(), "scout-show-"));
  // Only a local daemon URL can select the local socket. Reject HTTP fallback.
  process.env.OPENSCOUT_BROKER_PORT = "1";
  process.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:1";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(dir, "broker.sock");
  delete process.env.OPENSCOUT_BROKER_SOCKET_ONLY;
  globalThis.fetch = (() => { throw new Error("show must use the broker socket, not fetch the broker URL"); }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  server?.stop(true); server = undefined;
  for (const [key, value] of savedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(dir, { recursive: true, force: true });
});
function serveSocket(handler: (request: Request) => Response | Promise<Response>) {
  server = Bun.serve({ unix: process.env.OPENSCOUT_BROKER_SOCKET_PATH!, fetch: handler });
}
test("remove and restore use the selected show ID and support previews without publishing", async () => {
  const id = "52ae8692-7e4c-4f1d-93bd-1c13a55e644b";
  const requests: unknown[] = [];
  serveSocket(async request => {
    const body = await request.json() as { removed: boolean; dryRun: boolean };
    requests.push([request.method, new URL(request.url).pathname, body]);
    return Response.json({ id, ...body, changed: true, count: 2 });
  });
  const out: string[] = [];
  const context = createScoutCommandContext({ stdout: line => out.push(line) });
  await runShowCommand(context, ["--remove", id, "--dry-run"]);
  await runShowCommand(context, ["--remove", id]);
  await runShowCommand(context, ["--restore", id]);
  for (const args of [
    ["--remove", "../wrong"], ["--restore"], ["--remove", id, "demo.txt"], ["--remove", id, "--restore", id],
    ["--remove", id, "--dry-run", "--dry-run"], ["demo.txt", "--dry-run"], ["demo.txt", "--caption", "--remove", id],
  ]) {
    await expect(runShowCommand(context, args)).rejects.toThrow("Usage:");
  }
  expect(requests).toEqual([ [true, true], [true, false], [false, false] ].map(([removed, dryRun]) =>
    ["POST", `/v1/shows/${id}/visibility`, { removed, dryRun }]));
  expect(out.join("\n")).toContain("Would remove");
  expect(out.join("\n")).toContain(`scout show --restore ${id}`);
  expect(out.join("\n")).toContain("Restored");
});
test("show reports an idempotent preview as JSON and never reports an unconfirmed change as success", async () => {
  const id = "a9370e69-a54f-45bd-a0fe-2266d35c7875";
  const preview = { id, removed: true, dryRun: true, changed: false, count: 1 };
  let response = Response.json(preview);
  serveSocket(() => response);
  const out: string[] = [];
  const context = createScoutCommandContext({ outputMode: "json", stdout: line => out.push(line) });
  await runShowCommand(context, ["--dry-run", "--remove", id]);
  expect(JSON.parse(out[0]!)).toEqual(preview);
  const receipt = { ...preview, dryRun: false };
  for (const bad of [preview, {}, { ...receipt, id: "other" }, { ...receipt, removed: false }, { ...receipt, count: 0 }, { ...receipt, error: "failed" }]) {
    response = Response.json(bad);
    await expect(runShowCommand(context, ["--remove", id])).rejects.toThrow("did not confirm");
  }
  response = Response.json({ error: "show_forbidden" }, { status: 403 });
  await expect(runShowCommand(context, ["--restore", id])).rejects.toThrow("show_forbidden");
  response = Response.json({ error: "show_not_found" }, { status: 404 });
  await expect(runShowCommand(context, ["--remove", id])).rejects.toThrow("show_not_found");
  response = Response.json({ error: "not_found" }, { status: 404 });
  await expect(runShowCommand(context, ["--remove", id])).rejects.toThrow("shows.visibility");
  expect(out).toHaveLength(1);
});

test("show posts path and caption over the local broker socket for the local daemon", async () => {
  const proof = "st1.synthetic.fixture";
  const context = JSON.stringify({ mode: "broker_reply", fromAgentId: "sender", toAgentId: "agent-test",
    conversationId: "conversation", messageId: "message", replyToMessageId: "message",
    replyPath: "final_response", turn: { credential: proof } });
  let body: unknown; let pathname: string | undefined;
  let received = false;
  serveSocket(async request => { received = request.headers.get("x-openscout-show-proof") === proof; pathname = new URL(request.url).pathname; body = await request.json(); return Response.json({ show: { id: "version-one" } }, { status: 201 }); });
  const output: string[] = [];
  await runShowCommand(createScoutCommandContext({ cwd: "/work/project", env: { OPENSCOUT_AGENT: "agent-test", CODEX_THREAD_ID: "session-test", OPENSCOUT_REPLY_CONTEXT: context }, stdout: line => output.push(line) }), ["preview.png", "--caption", "Ready to review"]);
  expect(pathname).toBe("/v1/shows");
  expect(received).toBe(true);
  expect(JSON.stringify(body).includes(proof)).toBe(false);
  expect(body).toMatchObject({ path: "/work/project/preview.png", caption: "Ready to review", caller: { actorId: "agent-test", currentDirectory: "/work/project", metadata: { sessionId: "session-test", harness: "codex" } } });
  expect(output.join("\n")).toContain("version-one");
});
test("show prefers the active harness session over a leaked foreign CODEX_THREAD_ID", async () => {
  const bodies: Array<{ caller: { actorId: string; metadata: { sessionId?: string; harness?: string } } }> = [];
  serveSocket(async request => {
    bodies.push(await request.json() as { caller: { actorId: string; metadata: { sessionId?: string; harness?: string } } });
    return Response.json({ show: { id: "version-claude" } }, { status: 201 });
  });
  await runShowCommand(createScoutCommandContext({
    cwd: "/work/project",
    env: {
      OPENSCOUT_AGENT: "opus-agent",
      OPENSCOUT_HARNESS: "claude",
      CODEX_THREAD_ID: "01a2b366-leaked-codex",
      CODEX_SESSION_ID: "01a2b366-leaked-codex",
      CLAUDE_CODE_SESSION_ID: "claude-real-session",
    },
    stdout: () => {},
  }), ["preview.png"]);
  await runShowCommand(createScoutCommandContext({
    cwd: "/work/project",
    env: {
      OPENSCOUT_AGENT: "opus-agent",
      OPENSCOUT_HARNESS: "claude",
      CODEX_THREAD_ID: "01a2b366-leaked-codex",
      CODEX_SESSION_ID: "01a2b366-leaked-codex",
    },
    stdout: () => {},
  }), ["preview.png"]);
  expect(bodies[0]?.caller.metadata).toEqual({ sessionId: "claude-real-session", harness: "claude" });
  expect(bodies[1]?.caller.metadata).toEqual({ harness: "claude" });
});
test("show reports the broker's refusal code", async () => {
  serveSocket(() => Response.json({ error: "show_outside_worktree" }, { status: 403 }));
  const context = createScoutCommandContext({ cwd: "/work/project", env: { OPENSCOUT_AGENT: "agent-test" }, stdout: () => {} });
  await expect(runShowCommand(context, ["/tmp/x.html"])).rejects.toThrow("show_outside_worktree");
});
test("show validates arguments and offers setup-free help without fetching", async () => {
  const output: string[] = []; const context = createScoutCommandContext({ stdout: line => output.push(line) });
  await runShowCommand(context, ["--help"]);
  expect(output.join("\n")).toContain("scout show <path>");
  expect(output.join("\n")).toContain("--restore <show-id> [--dry-run]");
  expect(output.join("\n")).toContain("*.arc.json");
  expect(output.join("\n")).toContain("*.openapi.yaml");
  expect(output.join("\n")).toContain("/show/agent.md");
  for (const args of [[], ["x", "--bad"], ["x", "--caption"], ["x", "--title"], ["x", "--question"]]) await expect(runShowCommand(context, args)).rejects.toThrow("Usage:");
});
test("show bundles multiple paths with title, questions, and prints the returned Scout URL", async () => {
  let body: unknown;
  serveSocket(async request => {
    body = await request.json();
    return Response.json({
      show: { id: "packet-lead", title: "Memory architecture" },
      shows: [{ id: "packet-lead" }, { id: "packet-2" }],
      url: "http://127.0.0.1:43120/show/packet-lead",
    }, { status: 201 });
  });
  const output: string[] = [];
  await runShowCommand(
    createScoutCommandContext({ cwd: "/work/project", env: { OPENSCOUT_AGENT: "agent-test" }, stdout: line => output.push(line) }),
    ["brief.md", "diagram.html", "--title", "Memory architecture", "--question", "SQLite or Markdown?", "--question", "Ship Slice 1?"],
  );
  expect(body).toMatchObject({
    paths: ["/work/project/brief.md", "/work/project/diagram.html"],
    title: "Memory architecture",
    questions: ["SQLite or Markdown?", "Ship Slice 1?"],
  });
  expect(output.join("\n")).toContain("Shown packet-lead (2 files)");
  expect(output.join("\n")).toContain("http://127.0.0.1:43120/show/packet-lead");
});
