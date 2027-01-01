import { required } from "../errors.ts";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutCommandContext } from "../context.ts";
import { VERCEL_BOARD_VERBS } from "./integration.ts";
import {
  formatPlanPreview,
  parseVercelBoardCommand,
  readVercelBoardDispatchFile,
  resolveLocalBoardCredentialReference,
  runVercelBoardCommand,
  VERCEL_BOARD_HELP,
} from "./vercel-board.ts";

test("connect names a team board by team and board, and the credential by reference", () => {
  const parsed = parseVercelBoardCommand(["connect", "--team", "team_abc", "--board", "scout", "--credential", "secret_cli:scout-vercel"]);
  expect(parsed.body).toEqual({ team: "team_abc", board: "scout", credential: { backend: "secret_cli", key: "scout-vercel" } });
  expect(parseVercelBoardCommand(["connect", "--team", "team_abc", "--credential", "secret_cli:scout-vercel"]).body).toEqual({ team: "team_abc", credential: { backend: "secret_cli", key: "scout-vercel" } });
});

test("connect takes a url or a team, not both", () => {
  expect(() => parseVercelBoardCommand(["connect", "--url", "http://127.0.0.1:4100/api/board", "--team", "team_abc", "--credential", "env:BOARD"])).toThrow(/not both/);
  expect(() => parseVercelBoardCommand(["connect", "--board", "scout", "--credential", "env:BOARD"])).toThrow(/--board needs --team/);
  expect(() => parseVercelBoardCommand(["connect", "--credential", "env:BOARD"])).toThrow(/requires --team/);
  expect(parseVercelBoardCommand(["connect", "--url", "http://127.0.0.1:4100/api/board", "--credential", "env:BOARD"]).body).toMatchObject({ url: "http://127.0.0.1:4100/api/board" });
});

test("connect --read-only asks for a connection that never writes to the board", () => {
  expect(parseVercelBoardCommand(["connect", "--team", "team_abc", "--credential", "env:BOARD", "--read-only"]).body)
    .toEqual({ team: "team_abc", credential: { backend: "env", key: "BOARD" }, readOnly: true });
  expect(parseVercelBoardCommand(["connect", "--team", "team_abc", "--credential", "env:BOARD"]).body).not.toHaveProperty("readOnly");
});

test("connect takes the mirrored channels as a list", () => {
  expect(parseVercelBoardCommand(["connect", "--team", "team_abc", "--credential", "env:BOARD", "--channels", "scout/work,scout/notes", "--mirror", "scout/work"]).body)
    .toMatchObject({ channels: ["scout/work", "scout/notes"], mirror: ["scout/work"] });
});

test("messages and handoffs are reads with their filters in the query", () => {
  const messages = parseVercelBoardCommand(["messages", "--connection", "c1", "--channel", "scout/work", "--limit", "50"]);
  expect(messages).toMatchObject({ kind: "messages", method: "GET" });
  expect(messages.path).toBe("/v1/integrations/vercel-board/messages?connection=c1&channel=scout%2Fwork&limit=50");
  expect(() => parseVercelBoardCommand(["messages", "--connection", "c1"])).toThrow(/requires --channel/);
  expect(parseVercelBoardCommand(["handoffs", "--connection", "c1", "--task", "42"]).path).toBe("/v1/integrations/vercel-board/handoffs?connection=c1&task=42");
  expect(() => parseVercelBoardCommand(["handoffs", "--connection", "c1", "--limit", "many"])).toThrow(/whole number/);
});

test("claim reports the calling session separately from the assigned agent", () => {
  const command = parseVercelBoardCommand(["claim", "--connection", "c1", "--task", "42", "--agent", "worker"],
    { CODEX_THREAD_ID: "calling-session", OPENSCOUT_AGENT: "planner" });
  expect(command.body).toMatchObject({ agentId: "worker", reportedCallerId: "session:calling-session" });
});

const PLAN_FILE = JSON.stringify({ planningTaskId: "work-1", lead: "coordinator", tasks: [
  { key: "build", text: "Build the thing\nWith details", for: "builder" },
  { key: "review", text: "Review it", for: "reviewer", needs: [{ key: "build" }, "msg_earlier"] },
] });

test("plan previews by default and posts only with --post, as the operator with the calling session reported", () => {
  const env = { CODEX_THREAD_ID: "planner-session" };
  const read = (path: string) => { expect(path).toBe("plan.json"); return PLAN_FILE; };
  const preview = parseVercelBoardCommand(["plan", "--connection", "c1", "--channel", "scout/work", "--file", "plan.json"], env, read);
  expect(preview).toMatchObject({ kind: "plan", method: "POST", path: "/v1/integrations/vercel-board/plan", post: false });
  expect(preview.body).toMatchObject({ connectionId: "c1", channel: "scout/work", planningTaskId: "work-1", lead: "coordinator", actorId: "operator", reportedCallerId: "session:planner-session" });
  expect(preview.body?.tasks).toEqual(JSON.parse(PLAN_FILE).tasks);
  const posted = parseVercelBoardCommand(["plan", "--connection", "c1", "--channel", "scout/work", "--file", "plan.json", "--post"], env, read);
  expect(posted.post).toBe(true);
  // The same plan gets the same request ID, so a second --post returns the same tasks.
  expect(required(posted.body, "posted.body").requestId).toBe(required(preview.body, "preview.body").requestId);
  expect(String(required(preview.body, "preview.body").requestId)).toMatch(/^cli-plan-[0-9a-f]{24}$/);
  const overridden = parseVercelBoardCommand(["plan", "--connection", "c1", "--channel", "scout/work", "--file", "plan.json", "--planning-task", "work-2", "--request-id", "req-9"], {}, read);
  expect(overridden.body).toMatchObject({ planningTaskId: "work-2", requestId: "req-9" });
  expect(overridden.body).not.toHaveProperty("reportedCallerId");
});

test("the plan preview shows each task's title, key, role and needs, and says nothing was written", () => {
  const plan = parseVercelBoardCommand(["plan", "--connection", "c1", "--channel", "scout/work", "--file", "p"], {}, () => PLAN_FILE).body as Parameters<typeof formatPlanPreview>[0];
  const text = formatPlanPreview(plan);
  expect(text).toContain("Nothing was written.");
  expect(text).toContain("  1. Build the thing (key build; for builder)");
  expect(text).toContain("  2. Review it (key review; for reviewer; needs {build}, msg_earlier)");
  expect(text).toContain("lead: coordinator");
  expect(text).toContain("--post");
});

test("plan refuses a file the runtime would refuse, before anything is sent", () => {
  const parse = (file: unknown, extra: string[] = []) => parseVercelBoardCommand(["plan", "--connection", "c1", "--channel", "w", "--file", "p", ...extra], {}, () => typeof file === "string" ? file : JSON.stringify(file));
  expect(() => parseVercelBoardCommand(["plan", "--connection", "c1", "--channel", "w"], {}, () => "[]")).toThrow(/requires --file/);
  expect(() => parse("{nope")).toThrow(/not JSON/);
  expect(() => parse([{ text: "x" }])).toThrow(/--planning-task/);
  expect(parse([{ text: "x" }], ["--planning-task", "p1"]).body).toMatchObject({ planningTaskId: "p1", tasks: [{ text: "x" }] });
  expect(() => parse({ planningTaskId: "p", lead: "two\nlines", tasks: [{ text: "x" }] })).toThrow(/lead/);
  expect(() => parse({ planningTaskId: "p", tasks: [] })).toThrow(/1 to 50 tasks/);
  expect(() => parse({ planningTaskId: "p", tasks: Array.from({ length: 51 }, () => ({ text: "x" })) })).toThrow(/1 to 50 tasks/);
  expect(() => parse({ planningTaskId: "p", tasks: [{ text: " " }] })).toThrow(/tasks\[0\]\.text/);
  expect(() => parse({ planningTaskId: "p", tasks: [{ key: "a", text: "x" }, { key: "a", text: "y" }] })).toThrow(/unique/);
  expect(() => parse({ planningTaskId: "p", tasks: [{ text: "x", needs: [{ key: "later" }] }, { key: "later", text: "y" }] })).toThrow(/earlier task/);
  expect(() => parse({ planningTaskId: "p", tasks: [{ text: "x", labels: { a: 1 } }] })).toThrow(/labels/);
  expect(() => parse({ planningTaskId: "p", lineage: { bogus: "x" }, tasks: [{ text: "x" }] })).toThrow(/bogus/);
});

test("plan parses lineage from the file and --lead / --origin-session overrides and shows them in preview", () => {
  const file = JSON.stringify({
    planningTaskId: "work-lineage",
    lineage: { originHost: "origin-host", parentPlanId: "env-root" },
    tasks: [{ text: "Ship it" }],
  });
  const parsed = parseVercelBoardCommand(
    [
      "plan",
      "--connection", "c1",
      "--channel", "scout/work",
      "--file", "plan.json",
      "--lead", "sess.5555666677778888@worker-host",
      "--origin-session", "sess.1111222233334444@origin-host",
    ],
    {},
    () => file,
  );
  expect(parsed.body).toMatchObject({
    lead: "sess.5555666677778888@worker-host",
    lineage: {
      originSession: "sess.1111222233334444@origin-host",
      originHost: "origin-host",
      parentPlanId: "env-root",
    },
  });
  const preview = formatPlanPreview(parsed.body as Parameters<typeof formatPlanPreview>[0]);
  expect(preview).toContain("lead: sess.5555666677778888@worker-host");
  expect(preview).toContain("lineage: originSession=sess.1111222233334444@origin-host, originHost=origin-host, parentPlanId=env-root");
});

test("lead attaches, migrates, or clears a plan's lead and factual lineage", () => {
  const set = parseVercelBoardCommand([
    "lead",
    "--connection", "c1",
    "--plan", "env-demo",
    "--channel", "scout/work",
    "--lead", "sess.5555666677778888@worker-host",
    "--origin-session", "sess.1111222233334444@origin-host",
    "--parent-plan", "env-root",
  ]);
  expect(set).toMatchObject({
    kind: "lead",
    method: "POST",
    path: "/v1/integrations/vercel-board/lead",
    body: {
      connectionId: "c1",
      planId: "env-demo",
      channel: "scout/work",
      actorId: "operator",
      lead: "sess.5555666677778888@worker-host",
      lineage: {
        originSession: "sess.1111222233334444@origin-host",
        parentPlanId: "env-root",
      },
    },
  });
  const cleared = parseVercelBoardCommand(["lead", "--connection", "c1", "--plan", "env-demo", "--clear"]);
  expect(cleared.body).toEqual({ connectionId: "c1", planId: "env-demo", actorId: "operator", lead: null });
  expect(() => parseVercelBoardCommand(["lead", "--connection", "c1", "--plan", "env-demo", "--lead", "a", "--clear"])).toThrow(/not both/);
  expect(() => parseVercelBoardCommand(["lead", "--connection", "c1", "--plan", "env-demo"])).toThrow(/requires --lead/);
});

test("role declares the calling agent, or another agent as the operator", () => {
  const own = parseVercelBoardCommand(["role", "--connection", "c1", "--role", "reviewer"], { OPENSCOUT_AGENT: "agent-r" });
  expect(own).toMatchObject({ kind: "role", method: "POST", path: "/v1/integrations/vercel-board/roles", body: { connectionId: "c1", role: "reviewer", agentId: "agent-r", actorId: "agent-r" } });
  const other = parseVercelBoardCommand(["role", "--connection", "c1", "--role", "builder", "--agent", "agent-b", "--remove"], {});
  expect(other.body).toEqual({ connectionId: "c1", role: "builder", agentId: "agent-b", actorId: "operator", remove: true });
  expect(() => parseVercelBoardCommand(["role", "--connection", "c1", "--role", "reviewer"], {})).toThrow(/--agent/);
  const connect = parseVercelBoardCommand(["connect", "--team", "t", "--credential", "env:T", "--roles", "scout,reviewer", "--self-serve", "scout/work", "--sync-channels", "scout/work"], {});
  expect(connect.body).toMatchObject({ roles: ["scout", "reviewer"], selfServe: ["scout/work"], syncChannels: ["scout/work"] });
});

test("the integration command dispatches every verb the Board help names", () => {
  const named = [...VERCEL_BOARD_HELP.matchAll(/^scout integration (\w+) vercel-board/gm)].map(match => match[1]);
  expect(named).toContain("role");
  expect(named).toContain("dispatcher");
  expect(named).toContain("plan");
  expect(VERCEL_BOARD_HELP).toContain("OUTWARD-FACING");
  expect(named.filter(verb => !VERCEL_BOARD_VERBS.has(verb))).toEqual([]);
});

test("dispatcher shows the policy, explains one task, or runs a pass", () => {
  expect(parseVercelBoardCommand(["dispatcher", "--connection", "c1"])).toMatchObject({ kind: "dispatcher", method: "GET", path: "/v1/integrations/vercel-board/dispatcher?connection=c1" });
  expect(parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--explain", "42"]).path).toBe("/v1/integrations/vercel-board/dispatcher?connection=c1&explain=42");
  expect(parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--run"])).toMatchObject({ kind: "dispatcher-run", method: "POST", path: "/v1/integrations/vercel-board/dispatcher/run", body: { connectionId: "c1", actorId: "operator" } });
  expect(() => parseVercelBoardCommand(["dispatcher"])).toThrow(/--connection/);
  expect(() => parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--run", "--explain", "42"])).toThrow(/one of/);
});

test("dispatcher changes one channel's settings on top of the saved block, and relaxing a guard names a channel", () => {
  const current = { policy: "manual", capabilities: { "area=docs": ["agent-docs"] }, channels: { "scout/ops": { policy: "role-only" } } };
  const set = parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--channel", "scout/work", "--policy", "trusted-channel", "--trust-authors", "allowlist", "--trust-synced", "github", "--trust-any-epoch"]);
  expect(set).toMatchObject({ kind: "dispatcher-set", method: "POST", path: "/v1/integrations/vercel-board/dispatcher", body: { connectionId: "c1", actorId: "operator" } });
  expect(required(set.change, "set.change")(current)).toEqual({ policy: "manual", capabilities: { "area=docs": ["agent-docs"] }, channels: {
    "scout/ops": { policy: "role-only" },
    "scout/work": { policy: "trusted-channel", trust: { authors: "allowlist", anyEpoch: true, synced: ["github"] } },
  } });
  expect(current.channels).toEqual({ "scout/ops": { policy: "role-only" } }); // the saved block is not changed in place
  const reset = parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--channel", "scout/ops", "--default"]);
  expect(required(reset.change, "reset.change")(current)).toEqual({ policy: "manual", capabilities: { "area=docs": ["agent-docs"] } });
  expect(required(parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--policy", "role-only"]).change, "result")({})).toEqual({ policy: "role-only" });
  expect(required(parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--pause"]).change, "result")({ policy: "role-only" })).toEqual({ policy: "role-only", enabled: false });
  expect(required(parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--resume"]).change, "result")({ enabled: false })).toEqual({});
  expect(() => parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--trust-authors", "any"])).toThrow(/add --channel/);
  expect(() => parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--channel", "w", "--trust-authors", "everyone"])).toThrow(/operator, allowlist or any/);
  expect(parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--file", "rules.json"])).toMatchObject({ kind: "dispatcher-set", file: "rules.json" });
  expect(() => parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--file", "rules.json", "--pause"])).toThrow(/alone/);
});

test("--swarm turns the swarm for operator plans off or on, for the connection or one channel", () => {
  const swarm = (...args: string[]) => parseVercelBoardCommand(["dispatcher", "--connection", "c1", "--swarm", ...args]);
  expect(required(swarm("off").change, "swarm(\"off\").change")({ policy: "role-only" })).toEqual({ policy: "role-only", swarm: { enabled: false } });
  expect(required(swarm("on").change, "swarm(\"on\").change")({ swarm: { enabled: false, channels: { work: false } } })).toEqual({});
  expect(required(swarm("off", "--channel", "work").change, "result")({})).toEqual({ swarm: { channels: { work: false } } });
  expect(required(swarm("on", "--channel", "work").change, "swarm(\"on\", \"--channel\", \"work\").change")({ swarm: { enabled: false } })).toEqual({ swarm: { enabled: false, channels: { work: true } } });
  expect(() => swarm("maybe")).toThrow(/on or off/);
  expect(() => swarm("off", "--file", "rules.json")).toThrow(/alone/);
});

test("a dispatch settings file holds the block or wraps it in dispatch", () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-dispatch-"));
  try {
    writeFileSync(join(dir, "a.json"), JSON.stringify({ dispatch: { policy: "role-only" } }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ channels: { "scout/work": { policy: "manual" } } }));
    writeFileSync(join(dir, "c.json"), "[1]");
    expect(readVercelBoardDispatchFile("a.json", dir)).toEqual({ policy: "role-only" });
    expect(readVercelBoardDispatchFile(join(dir, "b.json"))).toEqual({ channels: { "scout/work": { policy: "manual" } } });
    expect(() => readVercelBoardDispatchFile("c.json", dir)).toThrow(/JSON object/);
    expect(() => readVercelBoardDispatchFile("missing.json", dir)).toThrow(/Could not read/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function withBrokerSocket(handler: (request: Request) => Response | Promise<Response>, run: (env: NodeJS.ProcessEnv, output: string[]) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "vb-cli-"));
  const socket = join(dir, "broker.sock");
  const server = Bun.serve({ unix: socket, fetch: handler });
  const output: string[] = [];
  // The https LAN address is unreachable here: only the socket can answer.
  const env = { OPENSCOUT_BROKER_URL: "http://127.0.0.1:9", OPENSCOUT_BROKER_SOCKET_PATH: socket, OPENSCOUT_AGENT: "agent-b" };
  try { await run(env, output); } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
}

test("dispatcher reads settings then posts the change over the broker socket", async () => {
  const seen: unknown[] = [];
  await withBrokerSocket(async request => {
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.json() : undefined;
    seen.push([request.method, url.pathname + url.search, body]);
    return Response.json({ config: body?.dispatch ?? { policy: "role-only" } });
  }, async (env, output) => {
    await runVercelBoardCommand(createScoutCommandContext({ env, outputMode: "json", stdout: line => output.push(line) }), ["dispatcher", "--connection", "c1", "--pause"]);
    expect(JSON.parse(output[0])).toEqual({ config: { enabled: false, policy: "role-only" } });
  });
  expect(seen).toEqual([
    ["GET", "/v1/integrations/vercel-board/dispatcher?connection=c1", undefined],
    ["POST", "/v1/integrations/vercel-board/dispatcher", { connectionId: "c1", actorId: "operator", dispatch: { policy: "role-only", enabled: false } }],
  ]);
});

test("broker errors keep the runtime's message and fix", async () => {
  await withBrokerSocket(() => Response.json({ error: "unknown_connection", message: "No Vercel Board connection c1.", fix: "Run: scout integration status vercel-board" }, { status: 404 }), async env => {
    const context = createScoutCommandContext({ env, outputMode: "plain", stdout: () => {} });
    await expect(runVercelBoardCommand(context, ["status", "--connection", "c1"])).rejects.toThrow("No Vercel Board connection c1.\nFix: Run: scout integration status vercel-board");
  });
  await withBrokerSocket(() => new Response("", { status: 502 }), async env => {
    const context = createScoutCommandContext({ env, outputMode: "plain", stdout: () => {} });
    await expect(runVercelBoardCommand(context, ["status"])).rejects.toThrow("Broker returned HTTP 502");
  });
});

test("plan without --post never calls the runtime; with --post it goes over the broker socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vb-plan-"));
  const file = join(dir, "plan.json");
  writeFileSync(file, PLAN_FILE);
  const seen: { path: string; body: Record<string, unknown> }[] = [];
  try {
    await withBrokerSocket(async request => {
      seen.push({ path: new URL(request.url).pathname, body: await request.json() });
      return Response.json({ connectionId: "c1", channel: "scout/work", conversationId: "room-1", tasks: [{ taskId: "t1", key: "build", state: "ready" }, { taskId: "t2", key: "review", state: "waiting" }] });
    }, async (env, output) => {
      const args = ["plan", "--connection", "c1", "--channel", "scout/work", "--file", "plan.json"];
      await runVercelBoardCommand(createScoutCommandContext({ cwd: dir, env, outputMode: "plain", stdout: line => output.push(line) }), args);
      expect(seen).toEqual([]);
      expect(output.join("\n")).toContain("Nothing was written.");
      output.length = 0;
      await runVercelBoardCommand(createScoutCommandContext({ cwd: dir, env, outputMode: "plain", stdout: line => output.push(line) }), [...args, "--post"]);
      expect(output.join("\n")).toContain("Posted 2 tasks to scout/work on c1. Room: room-1");
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(seen.map(call => call.path)).toEqual(["/v1/integrations/vercel-board/plan"]);
  expect(seen[0].body).toMatchObject({ connectionId: "c1", channel: "scout/work", planningTaskId: "work-1", lead: "coordinator", actorId: "operator", reportedCallerId: "agent-b" });
});

test("connect supports --follow-mode board|channels and rejects unknown modes", () => {
  expect(parseVercelBoardCommand(["connect", "--url", "https://board.example/t/space1", "--credential", "file:/tmp/tok", "--follow-mode", "board"]).body)
    .toMatchObject({ url: "https://board.example/t/space1", followMode: "board" });
  expect(parseVercelBoardCommand(["connect", "--url", "https://board.example/t/space1", "--credential", "file:/tmp/tok", "--follow-mode", "channels"]).body)
    .toMatchObject({ followMode: "channels" });
  expect(() => parseVercelBoardCommand(["connect", "--url", "https://board.example/t/space1", "--credential", "file:/tmp/tok", "--follow-mode", "everything"]))
    .toThrow(/channels or board/);
});

test("follow parses add and --remove channel mutations", () => {
  expect(parseVercelBoardCommand(["follow", "--connection", "c1", "--channel", "scout/work"])).toEqual({
    kind: "follow",
    method: "POST",
    path: "/v1/integrations/vercel-board/follow",
    body: { connectionId: "c1", channel: "scout/work", actorId: "operator" },
  });
  expect(parseVercelBoardCommand(["follow", "--connection", "c1", "--channel", "scout/work", "--remove"])).toEqual({
    kind: "follow",
    method: "POST",
    path: "/v1/integrations/vercel-board/follow",
    body: { connectionId: "c1", channel: "scout/work", actorId: "operator", remove: true },
  });
  expect(() => parseVercelBoardCommand(["follow", "--connection", "c1"])).toThrow(/--channel/);
});

test("connect --local auto-discovers local vb serve token and sets standard #525 channels", () => {
  const root = mkdtempSync(join(tmpdir(), "scout-local-board-cred-"));
  try {
    const configDir = join(root, "board", "local");
    const tokenDir = join(root, "tokens");
    const { mkdirSync, readFileSync, statSync } = require("node:fs");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "abc.json"), JSON.stringify({
      url: "http://127.0.0.1:4100/api/board",
      token: "vb_local_test_token_123456",
      handle: "art",
    }));

    const ref = resolveLocalBoardCredentialReference("http://127.0.0.1:4100/api/board", {
      configRoot: configDir,
      tokenDir,
    });
    expect(ref.backend).toBe("file");
    expect(readFileSync(ref.key, "utf8").trim()).toBe("vb_local_test_token_123456");
    expect(statSync(ref.key).mode & 0o777).toBe(0o600);

    const parsed = parseVercelBoardCommand(["connect", "--local"], {
      XDG_CONFIG_HOME: root,
      OPENSCOUT_CONTROL_HOME: tokenDir,
    });
    expect(parsed.body).toMatchObject({
      url: "http://127.0.0.1:4100/api/board",
      id: "local",
      channels: ["general", "work"],
      selfServe: ["work"],
      roles: ["scout", "builder", "reviewer"],
      credential: { backend: "file" },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan supports --mode independent|dag|sequential|freeform and --assurance presets", () => {
  const independentJson = JSON.stringify({
    planningTaskId: "p-ind",
    tasks: [{ text: "Task A" }, { text: "Task B" }],
  });
  const ind = parseVercelBoardCommand(
    ["plan", "--connection", "local", "--channel", "work", "--file", "p.json", "--mode", "independent", "--assurance", "only-once"],
    {},
    () => independentJson,
  );
  expect(ind.body?.tasks).toEqual([
    { text: "Task A", labels: { "scout.mode": "independent", "scout.assurance": "only-once" } },
    { text: "Task B", labels: { "scout.mode": "independent", "scout.assurance": "only-once" } },
  ]);

  const dagJson = JSON.stringify({
    planningTaskId: "p-dag",
    tasks: [{ key: "a", text: "A" }, { key: "b", text: "B", needs: [{ key: "a" }] }],
  });
  expect(() => parseVercelBoardCommand(
    ["plan", "--connection", "local", "--channel", "work", "--file", "p.json", "--mode", "independent"],
    {},
    () => dagJson,
  )).toThrow(/not allowed in independent mode/);

  const seq = parseVercelBoardCommand(
    ["plan", "--connection", "local", "--channel", "work", "--file", "p.json", "--mode", "sequential", "--assurance", "at-least-once"],
    {},
    () => independentJson,
  );
  expect(seq.body?.tasks).toEqual([
    { key: "step-1", text: "Task A", labels: { "scout.mode": "sequential", "scout.assurance": "at-least-once" } },
    { key: "step-2", text: "Task B", needs: [{ key: "step-1" }], labels: { "scout.mode": "sequential", "scout.assurance": "at-least-once" } },
  ]);
});

test("dispatcher --assurance maps at-least-once and at-most-once to trust.anyEpoch", () => {
  const atLeastOnce = parseVercelBoardCommand(["dispatcher", "--connection", "local", "--channel", "work", "--assurance", "at-least-once"]);
  expect(required(atLeastOnce.change, "atLeastOnce.change")({})).toEqual({ channels: { work: { trust: { anyEpoch: true } } } });

  const atMostOnce = parseVercelBoardCommand(["dispatcher", "--connection", "local", "--channel", "work", "--assurance", "at-most-once"]);
  expect(required(atMostOnce.change, "atMostOnce.change")({ channels: { work: { trust: { anyEpoch: true } } } })).toEqual({ channels: { work: {} } });
});

test("plain output says when posting followed the channel, which ID a role names, and why an agent or a dispatch is not routable", async () => {
  const responses: Record<string, unknown> = {
    "/v1/integrations/vercel-board/plan": { connectionId: "c1", channel: "search", conversationId: "room-2", planId: "p1", lead: "agent-next", tasks: [{ taskId: "t9", state: "ready" }], swarm: true, followedChannel: true },
    "/v1/integrations/vercel-board/roles": { connectionId: "c1", notes: ["session-abc is agent session-abc.main.laptop; the role names session-abc.main.laptop, the ID a dispatch routes to."],
      declared: [{ agentId: "session-abc.main.laptop", role: "builder", declaredAt: 1, route: { agentId: "session-abc.main.laptop", state: "unroutable", detail: "Session Abc is Gone: not_alive." } }] },
    "/v1/integrations/vercel-board/dispatcher": { connectionId: "c1", enabled: true, policy: "manual", channels: [], capabilities: {}, policies: {}, steps: [], wakes: { events: true, sweepMs: 5000 },
      recent: [{ taskId: "t9", channel: "search", policy: "role-only", outcome: "claim", agentId: "a1", profile: "builder", trail: [], claimed: false, error: "dispatch failed", at: 0,
        refusal: { kind: "question", reason: "unavailable", remediation: "retry_later", detail: "A1 is Gone: busy_without_queue." } }],
      claims: [], config: {}, swarm: true, leads: [], agents: [{ agentId: "a1", roles: ["builder"], route: { agentId: "a1", state: "unknown", detail: "no Scout agent card is named a1" } }] },
  };
  const dir = mkdtempSync(join(tmpdir(), "vb-out-"));
  writeFileSync(join(dir, "plan.json"), JSON.stringify({ planningTaskId: "p1", tasks: [{ text: "Search" }] }));
  try {
    await withBrokerSocket(request => Response.json(responses[new URL(request.url).pathname] ?? {}), async (env, output) => {
      const run = (args: string[]) => runVercelBoardCommand(createScoutCommandContext({ cwd: dir, env, outputMode: "plain", stdout: line => output.push(line) }), args);
      await run(["plan", "--connection", "c1", "--channel", "search", "--file", "plan.json", "--post"]);
      expect(output.join("\n")).toContain("Followed search on c1, so Scout keeps a copy of the plan and dispatches from it.");
      expect(output.join("\n")).toContain("Plan p1 · Lead agent-next");
      output.length = 0;
      await run(["role", "--connection", "c1", "--role", "builder", "--agent", "session-abc"]);
      expect(output.join("\n")).toBe([
        "session-abc is agent session-abc.main.laptop; the role names session-abc.main.laptop, the ID a dispatch routes to.",
        "session-abc.main.laptop: builder: not routable now (unroutable): Session Abc is Gone: not_alive.",
      ].join("\n"));
      output.length = 0;
      await run(["dispatcher", "--connection", "c1"]);
      const text = output.join("\n");
      expect(text).toContain("a1 (builder): not routable now (unknown): no Scout agent card is named a1");
      expect(text).toContain("runtime refused (question, unavailable, retry_later): A1 is Gone: busy_without_queue.");
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
