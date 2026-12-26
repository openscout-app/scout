import { expect, test } from "bun:test";
import { cloudSandboxConnections, CloudSandboxError } from "./index.js";
import { cursorCloudSandbox } from "./cursor.js";

const connection = { provider: "cursor", id: "test", tokenEnv: "TEST_TOKEN" } as const;
const env = { TEST_TOKEN: "fake" };
const id = "bc-" + crypto.randomUUID();
const rid = "run-" + crypto.randomUUID();
const base = "https://api.cursor.com/v1/agents";
const runs = base + "/" + id + "/runs";
const timestamps = { createdAt: "2026-01-01", updatedAt: "2026-01-02" };
const agent = { ...timestamps, id, status: "NEW_STATE", env: { type: "cloud" }, url: "https://example.org" };
const run = { ...timestamps, id: rid, agentId: id, status: "FINISHED", result: "ok" };
const input = { text: "work", model: "m", mode: "plan" } as const;
const wire = { prompt: { text: "work" }, model: { id: "m" }, mode: "plan" };

function fake(...responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = cursorCloudSandbox(connection, env, async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (next instanceof Response) return next;
    throw next ?? new Error("unexpected fetch");
  });
  return { client, calls };
}

test("operator-only config is off by default; malformed, duplicate or inline secrets fail closed", async () => {
  const load = (raw: string) => cloudSandboxConnections({ OPENSCOUT_CLOUD_SANDBOX_CONNECTIONS: raw });
  expect(cloudSandboxConnections({})).toEqual([]);
  expect(load(JSON.stringify([connection]))).toEqual([connection]);
  for (const raw of ["{", "null", "{}", JSON.stringify([connection, connection]),
    JSON.stringify([{ ...connection, tokenEnv: "bad-key" }]), JSON.stringify([{ ...connection, token: "fake" }])]) {
    expect(() => load(raw)).toThrow("cloud_sandbox_config_invalid");
  }
  await expect(cursorCloudSandbox(connection, {}, async () => { throw Error(); }).launch(input))
    .rejects.toMatchObject({ code: "cloud_sandbox_credential_missing", uncertain: false });
});

test("launch pins a generated identity, looks up the token per request and verifies both records", async () => {
  const credentials = { ...env };
  const seen: Request[] = [];
  const client = cursorCloudSandbox(connection, credentials, async (url, init) => {
    const request = new Request(url, init);
    seen.push(request);
    const { agentId } = await request.clone().json();
    return Response.json({ agent: { ...agent, id: agentId }, run: { ...run, agentId } }, { status: 201 });
  });
  const launched = await client.launch({ ...input, name: "demo" });
  credentials.TEST_TOKEN = "rotated";
  await client.launch(input);
  expect(launched.agent.id).toMatch(/^bc-[0-9a-f-]{36}$/);
  expect(launched.run.agentId).toBe(launched.agent.id);
  expect(seen[0].url).toBe(base);
  expect(seen[0].redirect).toBe("error");
  expect(seen[0].method).toBe("POST");
  expect(await seen[0].json()).toEqual({ ...wire, name: "demo", agentId: launched.agent.id });
  expect(seen.map(r => r.headers.get("authorization"))).toEqual(["Bearer fake", "Bearer rotated"]);
});

test("agent and run inventory expose truncation and encode opaque cursors; unknown statuses survive", async () => {
  const page = () => Response.json({ items: [agent], nextCursor: "x&=" });
  const future = { ...run, status: "FUTURE" };
  const { client, calls } = fake(page(), page(), Response.json({ items: [] }), Response.json(agent),
    Response.json({ items: [future], nextCursor: "more" }), Response.json(future));
  expect(await client.listAgents()).toEqual({ items: [agent], nextCursor: "x&=", truncated: true });
  expect(await client.listAgents({ limit: 1, includeArchived: false, maxPages: 2 })).toMatchObject({ items: [agent], truncated: false });
  expect(calls[2].url).toBe(base + "?limit=1&includeArchived=false&cursor=x%26%3D");
  expect(await client.getAgent(id)).toEqual(agent);
  expect(await client.listRuns(id)).toEqual({ items: [future], truncated: true, nextCursor: "more" });
  expect(await client.getRun(id, rid)).toEqual(future);
  expect(calls.slice(3).map(c => c.url)).toEqual([base + "/" + id, runs + "?limit=20", runs + "/" + rid]);
});

test("follow-up starts one ordinary run; cancel targets that run only", async () => {
  const { client, calls } = fake(Response.json({ run }, { status: 201 }), Response.json({ id: rid }));
  expect(await client.followUp(id, input)).toEqual(run);
  expect(await client.cancel(id, rid)).toEqual({ id: rid });
  expect(calls.map(c => c.url)).toEqual([runs, runs + "/" + rid + "/cancel"]);
  expect(JSON.parse(String(calls[0].init.body))).toEqual(wire);
  for (const { init } of calls) {
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  }
});

test("bad identifiers and header injection never reach fetch", async () => {
  const { client, calls } = fake();
  await expect(client.followUp(id + "/..", input)).rejects.toThrow("invalid_cursor_agent_id");
  await expect(client.cancel(id, rid + "?")).rejects.toThrow("invalid_cursor_run_id");
  await expect(client.streamRun(id, rid, { lastEventId: "a\nb" }).next()).rejects.toThrow("invalid_last_event_id");
  expect(calls).toHaveLength(0);
});

test("POST failures are ambiguous, sanitized and never replayed; launch is recoverable by id", async () => {
  for (const response of [new Error("fake"), new DOMException("fake", "TimeoutError"),
    new Response("fake", { status: 503 }), new Response("fake"), Response.json({ agent, run })]) {
    const { client, calls } = fake(response);
    const error = await client.launch(input).catch(e => e);
    expect(error).toBeInstanceOf(CloudSandboxError);
    expect(error.uncertain).toBe(true);
    expect(error.agentId).toBe(JSON.parse(String(calls[0].init.body)).agentId);
    expect(error.message + JSON.stringify(error)).not.toContain("fake");
    expect(calls).toHaveLength(1);
  }
  const { client } = fake(Response.json({ run: { ...run, agentId: "bc-" + crypto.randomUUID() } }),
    Response.json({ id }), new Error("fake"));
  await expect(client.followUp(id, input)).rejects.toMatchObject({ uncertain: true });
  await expect(client.cancel(id, rid)).rejects.toMatchObject({ uncertain: true });
  await expect(client.getAgent(id)).rejects.toMatchObject({ uncertain: false });
});

test("busy means not delivered; unknown provider text is private and 429 exposes seconds", async () => {
  const { client, calls } = fake(
    Response.json({ error: { code: "agent_busy", message: "fake" } }, { status: 409 }),
    Response.json({ error: { code: "fake" } }, { status: 409 }),
    new Response("fake", { status: 429, headers: { "Retry-After": "17" } }),
  );
  for (const code of ["agent_busy", "cursor_http_409"]) {
    await expect(client.followUp(id, input)).rejects.toMatchObject({ uncertain: false, code, message: code });
  }
  await expect(client.streamRun(id, rid).next()).rejects.toMatchObject({ status: 429, retryAfterSeconds: 17 });
  expect(calls).toHaveLength(3);
});

test("SSE resumes after split UTF-8, CRLF and multiline data; shared result/done ids both survive", async () => {
  const bytes = new TextEncoder().encode('id: 2\r\nevent: assistant\r\ndata: {\r\ndata: "text":"✓"}\r\n\r\nid: 2\nevent: interaction_update\ndata: {}\n\n');
  const { client, calls } = fake(new Response(new ReadableStream({ start(c) {
    for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
    c.close();
  } })), new Response('event: status\ndata: {"status":"RUNNING"}\n\nid: 3\nevent: result\ndata: {"status":"FINISHED"}\n\nid: 3\nevent: done\ndata: {}\n\n'));
  const events = await Array.fromAsync(client.streamRun(id, rid, { lastEventId: "1" }));
  expect(events.map(e => e.type)).toEqual(["assistant", "status", "result", "done"]);
  expect(events[0]).toMatchObject({ data: { text: "✓" } });
  expect(calls.map(c => new Headers(c.init.headers).get("last-event-id"))).toEqual(["1", "2"]);
  expect(calls[0].url).toBe(runs + "/" + rid + "/stream");
});

test("expired stream falls back to snapshots until the run finishes", async () => {
  const { client, calls } = fake(new Response(null, { status: 410 }),
    Response.json({ ...run, status: "WAITING_FOR_BACKGROUND_WORK" }), Response.json(run));
  const events = await Array.fromAsync(client.streamRun(id, rid));
  expect(events).toHaveLength(2);
  expect(events[1]).toEqual({ source: "poll", type: "snapshot", run });
  expect(calls.slice(1).map(c => c.url)).toEqual([runs + "/" + rid, runs + "/" + rid]);
});

test("oversize frames fail closed and abort cancels a stalled reader without polling", async () => {
  let cancelled = false;
  const controller = new AbortController();
  const { client, calls } = fake(new Response("x".repeat(300000)),
    new Response(new ReadableStream({ cancel() { cancelled = true; } })));
  await expect(client.streamRun(id, rid).next()).rejects.toThrow("cursor_stream_frame_too_large");
  const pending = client.streamRun(id, rid, { signal: controller.signal }).next();
  await Bun.sleep(1);
  controller.abort();
  await expect(pending).rejects.toThrow("cloud_sandbox_aborted");
  expect(cancelled).toBe(true);
  expect(calls).toHaveLength(2);
});
