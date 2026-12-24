import { corpusSchema, digest, replayResponses, type Corpus } from "./corpus";
import { fixture } from "./fixtures";
import { project } from "./project";
import {
  COORDINATION_MOCK_SCENARIOS,
  schema,
  type Base,
  type Head,
  type Scenario,
  type WorkEvent,
} from "./types";
export * from "./types";
export * from "./corpus";
export * from "./fixtures";
export * from "./sqlite";

type Options = { scenario?: Scenario; seed?: number; corpus?: Corpus };
const prefix = "/v1/coordination/";
const budget = 256 * 1024;
const filters = {
  reach: ["this_host", "my_hosts", "outside"],
  authority: ["owner", "control", "observe", "scoped", "external"],
  executionMode: ["work", "workload"],
  source: ["scout", "vercel", "slack", "linear", "a2a", "hosted"],
};
function fail(status: number, error: string): never {
  throw Response.json({ error }, { status });
}
function integer(n: unknown, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < min || n > max) fail(400, "Invalid integer");
  return n;
}
export function createCoordinationMockEngine(options: Options = {}) {
  let scenario: Scenario | "corpus" = options.corpus ? "corpus" : (options.scenario ?? "multi-host-fleet");
  let seed = options.seed ?? 1;
  let corpus: Corpus,
    storeId: string,
    step = 0,
    view: ReturnType<typeof project> | undefined;
  const subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  const resume = (n: number) => storeId + "." + n;
  function state() {
    return {
      scenario,
      seed,
      step,
      cursor: resume(step),
      virtualClockMs: corpus.events[step - 1]?.createdAt ?? corpus.startMs,
      totalSteps: corpus.events.length,
    };
  }
  function frame(n: number, reset = false) {
    return encoder.encode(
      `id: ${resume(n)}\nevent: ${reset ? "reset" : "coordination"}\ndata: ${JSON.stringify(reset ? state() : corpus.events[n - 1])}\n\n`,
    );
  }
  function broadcast(reset = false) {
    const bytes = frame(step, reset);
    for (const client of subscribers) client.enqueue(bytes);
  }
  function seek(n: number) {
    step = integer(n, 0, corpus.events.length);
    view = undefined;
    broadcast(true);
    return state();
  }
  function reset(next: Options = {}) {
    const name = next.corpus ? "corpus" : (next.scenario ?? scenario);
    const value = integer(next.seed ?? seed, Number.MIN_SAFE_INTEGER);
    if (name !== "corpus" && !COORDINATION_MOCK_SCENARIOS.includes(name)) fail(400, "Unknown scenario");
    const data = name === "corpus" ? structuredClone(next.corpus ?? corpus) : fixture(name, value);
    if (
      data.schema !== corpusSchema ||
      !Array.isArray(data.initial) ||
      !Array.isArray(data.events) ||
      !Number.isSafeInteger(data.startMs)
    )
      fail(400, "Unknown corpus");
    scenario = name;
    seed = value;
    corpus = data;
    storeId = digest(JSON.stringify([scenario, seed, data]));
    return seek(0);
  }
  reset(options);
  function advance(count = 1) {
    const end = Math.min(step + integer(count, 1), corpus.events.length);
    while (step < end) {
      step++;
      view = undefined;
      broadcast();
    }
    return state();
  }
  function stream(request: Request) {
    const last = request.headers.get("Last-Event-ID");
    const n = last === null ? step : Number(last.split(".")[1]);
    if (last !== null && (!Number.isSafeInteger(n) || n < 0 || n > step || resume(n) !== last))
      fail(410, "Expired event id");
    let client: ReadableStreamDefaultController<Uint8Array>;
    const close = () => {
      if (subscribers.delete(client)) client.close();
    };
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        client = c;
        subscribers.add(c);
        if (n === step) c.enqueue(encoder.encode(": ready\n\n"));
        for (let i = n + 1; i <= step; i++) c.enqueue(frame(i));
        if (request.signal.aborted) close();
        else request.signal.addEventListener("abort", close, { once: true });
      },
      cancel() {
        subscribers.delete(client);
        request.signal.removeEventListener("abort", close);
      },
    });
    return new Response(body, {
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    });
  }
  function page(path: string, q: URLSearchParams) {
    const p = (view ??= project(corpus, step));
    const [route, id, child, extra] = path.split("/");
    if (extra !== undefined) fail(404, "Unknown route");
    const lens = q.get("lens") ?? "list";
    const allowed = new Set(["before", "limit", ...Object.keys(filters)]);
    if (path === "work") allowed.add("lens");
    if (path === "audit") allowed.add("withoutOperator");
    for (const key of q.keys())
      if (!allowed.has(key) || q.getAll(key).length !== 1) fail(400, "Unknown or duplicate filter");
    if (
      !["list", "map", "flights"].includes(lens) ||
      (q.has("withoutOperator") && q.get("withoutOperator") !== "1")
    )
      fail(400, "Invalid filter");
    const raw = q.get("limit") ?? "40";
    if (!/^\d+$/.test(raw)) fail(400, "Invalid limit");
    const limit = integer(Number(raw), 1, 100);
    let rows: (Base | WorkEvent)[];
    if (path === "inbox") rows = p.inbox;
    else if (path === "audit")
      rows = q.has("withoutOperator") ? p.audit.filter((a) => a.withoutOperator) : p.audit;
    else if (path === "chats") rows = p.chats;
    else if (path === "work") rows = lens === "map" ? p.map : lens === "flights" ? p.flights : p.items;
    else if (id && route === "work" && child === "events" && p.items.some((i) => i.ref === id))
      rows = p.history.filter((e) => e.workRef === id);
    else if (id && route === "chats" && child === "messages" && p.chats.some((c) => c.ref === id))
      rows = p.turns.filter((t) => t.chatRef === id);
    else if (id && !child && ["inbox", "work", "flights"].includes(route)) {
      const list = route === "inbox" ? p.decisions : route === "work" ? p.items : p.flights;
      rows = list.filter((i) => i.ref === id);
      if (!rows.length) fail(404, "Unknown ref");
    } else fail(404, "Unknown route");
    for (const key of Object.keys(filters) as (keyof typeof filters)[]) {
      const value = q.get(key);
      if (value === null) continue;
      if (!filters[key].includes(value)) fail(400, "Invalid " + key);
      const item = p.items.find((i) => i.ref === id);
      rows = rows.filter((r) => ("source" in r ? r : item)?.[key] === value);
    }
    const before = q.get("before");
    q.delete("before");
    q.delete("limit");
    q.sort();
    const cursor = (n: number) => n + "." + digest(JSON.stringify([resume(step), path, q.toString(), n]));
    const start = before === null ? 0 : Number(before.split(".")[0]);
    if (
      before !== null &&
      (!Number.isSafeInteger(start) || start < 1 || start >= rows.length || before !== cursor(start))
    )
      fail(410, "Expired page cursor");
    const head: Head = {
      nodeId: scenario === "corpus" ? "local" : "arts-mini",
      storeId,
      storeEpoch: 1,
      seq: step,
      minSeq: 0,
      mirrorSeq: step,
      auxSeq: 0,
      viewEpoch: 1,
      volatileSeq: 0,
    };
    const header = {
      schema,
      head,
      resume: resume(step),
      asOf: state().virtualClockMs,
      sources: p.sources,
      ...(path === "inbox" ? { total: rows.length } : {}),
    };
    // Serialize each candidate once; include cursor and UTF-8 framing in the cap.
    const parts: string[] = [];
    let bytes = 0;
    for (const row of rows.slice(start, start + limit)) {
      const json = JSON.stringify(row);
      bytes += Buffer.byteLength(json) + (parts.length ? 1 : 0);
      parts.push(json);
      if (bytes > budget) break;
    }
    while (true) {
      const end = start + parts.length;
      const meta = JSON.stringify({ ...header, next: end < rows.length ? cursor(end) : null });
      const json = meta.slice(0, -1) + ',"items":[' + parts.join(",") + "]}";
      if (Buffer.byteLength(json) <= budget)
        return new Response(json, { headers: { "Content-Type": "application/json" } });
      if (parts.length <= 1) fail(413, "Row exceeds page budget");
      parts.pop();
    }
  }
  async function fetch(request: Request) {
    try {
      const { pathname, searchParams: q } = new URL(request.url);
      if (!pathname.startsWith(prefix)) fail(404, "Unknown route");
      const path = pathname.slice(prefix.length);
      if ((path.startsWith("_mock/") || path === "stream") && q.size) fail(400, "Unexpected query");
      if (request.method === "GET") {
        if (path === "stream") return stream(request);
        if (path === "_mock/state") return Response.json(state());
        return page(path, q);
      }
      if (request.method !== "POST" || !path.startsWith("_mock/")) fail(405, "Method not allowed");
      const raw = await request.text();
      const body = raw ? JSON.parse(raw) : {};
      if (!body || typeof body !== "object" || Array.isArray(body)) fail(400, "Expected object");
      if (path === "_mock/reset") {
        if (body.seed !== undefined) integer(body.seed, Number.MIN_SAFE_INTEGER);
        if (body.scenario !== undefined && !COORDINATION_MOCK_SCENARIOS.includes(body.scenario))
          fail(400, "Unknown scenario");
        return Response.json(reset({ scenario: body.scenario, seed: body.seed }));
      }
      if (path === "_mock/seek") return Response.json(seek(body.step));
      if (path === "_mock/step") {
        if (body.ref !== undefined || body.expectedVersion !== undefined) {
          const p = (view ??= project(corpus, step));
          const row = [...p.items, ...p.decisions, ...p.flights].find((r) => r.ref === body.ref);
          if (!row) fail(404, "Unknown ref");
          if (row.version !== integer(body.expectedVersion, 1)) fail(409, "Version conflict");
        }
        return Response.json(advance(body.count));
      }
      fail(404, "Unknown control");
    } catch (error) {
      if (error instanceof Response) return error;
      if (error instanceof SyntaxError) return Response.json({ error: "Invalid JSON" }, { status: 400 });
      throw error;
    }
  }
  return {
    fetch,
    state,
    step: advance,
    seek,
    reset,
    respond: (invocationId: string) => replayResponses(corpus, step, invocationId),
  };
}
export function createCoordinationMockServer(options: Options & { port?: number } = {}) {
  const engine = createCoordinationMockEngine(options);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 24555,
    idleTimeout: 0,
    fetch: engine.fetch,
  });
}
if (import.meta.main) {
  const corpus = process.argv[2] ? await Bun.file(process.argv[2]).json() : undefined;
  console.log(createCoordinationMockServer({ corpus }).url.href + "v1/coordination/");
}
