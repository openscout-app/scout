import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectResponseWait, observeSlowRequest, recordSlowEvent, resolveSlowLogPath, slowRequestName, type RecordSlowEventInput, type SlowEvent } from "./slow-log.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const run of cleanup.splice(0)) run(); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "slow-log-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const read = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SlowEvent);

test("events append as one line each and the full file moves aside", () => {
  const logPath = join(tempDir(), "logs/slow-events.jsonl");
  recordSlowEvent({ source: "runtime", kind: "stall", name: "main_thread", ms: 4101.6, ts: 1_000, pid: 7, logPath });
  recordSlowEvent({ source: "web", kind: "build", name: "client", ms: 185_000, detail: "two\nlines", ts: 2_000, pid: 8, logPath });
  expect(read(logPath)).toEqual([
    { ts: 1_000, iso: "1970-01-01T00:00:01.000Z", source: "runtime", kind: "stall", name: "main_thread", ms: 4102, pid: 7 },
    { ts: 2_000, iso: "1970-01-01T00:00:02.000Z", source: "web", kind: "build", name: "client", ms: 185_000, pid: 8, detail: "two lines" },
  ]);
  recordSlowEvent({ source: "web", kind: "load", name: "/", ms: 900, logPath, maxBytes: 10 });
  expect(read(`${logPath}.1`)).toHaveLength(2);
  expect(read(logPath)).toHaveLength(1);
});

test("a log that cannot be written changes nothing, and tests never write to the installed instance", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "file"), "");
  expect(recordSlowEvent({ source: "web", kind: "load", name: "/", ms: 900, logPath: join(dir, "file/slow.jsonl") })).toBeNull();
  expect(resolveSlowLogPath({})).toBeNull();
  expect(resolveSlowLogPath({ OPENSCOUT_HOME: dir })).toEndWith("/logs/slow-events.jsonl");
  expect(existsSync(join(dir, "logs"))).toBe(false);
});

test("a request name holds the route and no id, query or token", () => {
  expect(slowRequestName("get", "/v1/agents/arc-main.2b7f91/sessions?token=secret")).toBe("GET /v1/agents/:id/sessions");
  expect(slowRequestName("POST", "/v1/invites/shorttok/accept")).toBe("POST /v1/invites/:id/accept");
  expect(slowRequestName("GET", "/v1/coordination/changes")).toBe("GET /v1/coordination/changes");
});

async function requests(handler: RequestListener, call: (url: string) => Promise<unknown>): Promise<RecordSlowEventInput[]> {
  const seen: RecordSlowEventInput[] = [];
  const server = createServer((request, response) => {
    observeSlowRequest(request, response, { source: "runtime", thresholdMs: 60, record: (event) => seen.push(event) });
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  await call(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  await Bun.sleep(30);
  return seen;
}

test("a slow response is recorded once, a quick one and an intended wait are not", async () => {
  const seen = await requests((request, response) => {
    if (request.url === "/wait") expectResponseWait(response, 5_000);
    setTimeout(() => response.writeHead(200, { "content-type": "text/plain" }).end("ok"), request.url === "/quick" ? 0 : 120);
  }, async (url) => {
    for (const path of ["/quick", "/wait", "/slow?q=1"]) expect(await (await fetch(url + path)).text()).toBe("ok");
  });
  expect(seen).toEqual([{ source: "runtime", kind: "request", name: "GET /slow", ms: expect.any(Number), detail: "status 200" }]);
  expect(seen[0]!.ms).toBeGreaterThanOrEqual(60);
});

test("a stream that stays open is not slow, and a client that gave up is", async () => {
  const seen = await requests((request, response) => {
    if (request.url !== "/stream") return;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: 1\n\n");
    setTimeout(() => response.end(), 120);
  }, async (url) => {
    await (await fetch(`${url}/stream`)).text();
    await fetch(`${url}/stuck`, { signal: AbortSignal.timeout(120) }).catch(() => undefined);
  });
  expect(seen.map(({ name, detail }) => [name, detail])).toEqual([["GET /stuck", "closed before a response"]]);
});
