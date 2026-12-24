import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPINE_SCHEMA_DDL } from "../spine/schema";
import {
  createCoordinationMockEngine,
  extractCorpusFromSqlite,
  exportCorpusFromSnapshot,
  fixture,
  type Scenario,
  type Corpus,
} from "./index";

function client(scenario: Scenario = "multi-host-fleet", corpus?: Corpus) {
  const engine = createCoordinationMockEngine({ scenario, corpus });
  const call = (path: string, body?: object, headers?: HeadersInit) =>
    engine.fetch(
      new Request("http://localhost/v1/coordination/" + path, {
        headers,
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      }),
    );
  async function json(path: string, body?: object) {
    const res = await call(path, body);
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  }
  return { engine, call, json };
}
test("fleet topology, version gate, proof, feedback and completion replay from the same corpus", async () => {
  const { engine, call, json } = client();
  const map = await json("work?lens=map");
  const [mission, , builder, review] = map.items;
  expect(mission.rollup.childCounts).toEqual({ yours: 2, working: 2, blocked: 2, done: 2 });
  expect(builder.workloadId).toStartWith("wl_");
  expect(review.unmetNeeds).toEqual([builder.ref]);
  expect(review.loopTargets).toEqual([builder.ref]);
  expect(review.edges.map((e: any) => [e.kind, e.loop])).toEqual([
    ["needs", false],
    ["feedsBackTo", true],
  ]);
  expect(JSON.parse(Buffer.from(builder.ref, "base64url").toString())).toEqual([
    "scout",
    "air-local",
    "work",
    "w1",
  ]);
  await json("_mock/step", { count: 11, ref: builder.ref, expectedVersion: 1 });
  expect((await call("_mock/step", { ref: builder.ref, expectedVersion: 1 })).status).toBe(409);
  const inbox = await json("inbox");
  expect(inbox.total).toBe(1);
  expect((await json("work")).items[0].rollup.openDecisions).toBe(1);
  const f = (await json("work?lens=flights")).items[0];
  expect((await json("flights/" + f.ref)).items[0].state).toBe("waiting");
  await json("_mock/seek", { step: 15 });
  expect((await json("inbox/" + inbox.items[0].ref)).items[0].state).toBe("approved");
  expect((await json("work/" + builder.ref)).items[0].proof).toContain("acknowledged");
  await json("_mock/step", { count: 3 });
  expect((await json("work/" + builder.ref)).items[0].group).toBe("working");
  engine.step(100);
  expect((await json("work")).items[0].rollup.childCounts.done).toBe(8);
  expect((await json("work/" + builder.ref + "/events")).items.length).toBeGreaterThan(5);
  expect(
    (await json("audit?withoutOperator=1")).items.some((r: any) => r.actorId === "operator"),
  ).toBeFalse();
  expect(engine.respond("i").at(-1)?.state).toBe("completed");
  const chat = (await json("chats")).items[0];
  expect((await json("chats/" + chat.ref + "/messages")).items.at(-1).body).toContain("Verified");
  await json("_mock/reset", { seed: 1 });
  expect(await json("work?lens=map")).toEqual(map);
  const other = client("multi-host-fleet", JSON.parse(JSON.stringify(fixture("multi-host-fleet", 1))));
  other.engine.seek(11);
  engine.step(11);
  expect((await other.json("inbox")).items).toEqual((await json("inbox")).items);
});
test("scale pages shrink at the byte cap without gaps, cluster and filter", async () => {
  const { call, json } = client("scale-1000x");
  const ids = new Set();
  let next = "",
    first = "";
  do {
    const res = await call("work?limit=100" + (next ? "&before=" + next : ""));
    const bytes = await res.bytes();
    expect(bytes.length).toBeLessThanOrEqual(256 * 1024);
    const page = JSON.parse(new TextDecoder().decode(bytes));
    if (!next) {
      expect(page.items.length).toBeLessThan(100);
      first = page.next;
      expect(Object.values<number>(page.items[0].rollup.childCounts).reduce((a, b) => a + b)).toBe(249);
    }
    page.items.forEach((i: any) => ids.add(i.ref));
    next = page.next;
  } while (next);
  expect(ids.size).toBe(1012);
  const inbox = await json("inbox?limit=100");
  expect(inbox.total).toBe(80);
  expect(new Set(inbox.items.map((d: any) => d.policyKey)).size).toBe(8);
  expect(inbox.items.every((d: any) => d.clusterCount === 10)).toBeTrue();
  expect((await json("chats")).items).toHaveLength(40);
  let flightCount = 0;
  do {
    const page = await json("work?lens=flights&limit=100" + (next ? "&before=" + next : ""));
    flightCount += page.items.length;
    next = page.next;
  } while (next);
  expect(flightCount).toBe(250);
  // Warm page projection, independent of fixture generation and cold start.
  const times = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    await call("work?lens=map&limit=100");
    times.push(performance.now() - start);
  }
  expect(times.sort((a, b) => a - b)[3]).toBeLessThan(50);
  const subset = await json("work?source=scout&authority=control&reach=my_hosts&executionMode=workload");
  expect(subset.items.length).toBeGreaterThan(0);
  expect(subset.items.every((r: any) => r.authorityNodeId === "air-local" && r.workloadId)).toBeTrue();
  for (const q of ["limit=0", "limit=101", "reach=no", "x=1", "lens=bad"])
    expect((await call("work?" + q)).status).toBe(400);
  for (const q of ["before=bad", "lens=map&before=" + first])
    expect((await call("work?" + q)).status).toBe(410);
  await json("_mock/step", {});
  expect((await call("work?before=" + first)).status).toBe(410);
});
test("SSE resumes exclusively, observes live steps and invalidates on rewind", async () => {
  const { engine, call, json } = client();
  const id = (await json("_mock/state")).cursor;
  engine.step(2);
  const headers = { "Last-Event-ID": id };
  const stream = await call("stream", undefined, headers);
  const reader = stream.body!.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  expect(await read()).toContain('"kind":"request"');
  expect(await read()).toContain('"kind":"message"');
  const future = engine.step().cursor;
  expect(await read()).toContain("id: " + future + "\n");
  engine.seek(0);
  expect(await read()).toContain("event: reset");
  await reader.cancel();
  expect((await call("stream", undefined, { "Last-Event-ID": future })).status).toBe(410);
});
test("snapshot drops free text, nested tool data, actor names and arbitrary attributes", () => {
  const corpus = exportCorpusFromSnapshot([
    {
      kind: "message",
      record: {
        id: "secret",
        actorId: "secret",
        createdAt: 10,
        body: "secret",
        metadata: { token: "secret" },
        traceparent: "secret",
        summary: "secret",
        state: "secret",
        needs: ["secret"],
      },
    },
  ]);
  expect(JSON.stringify(corpus)).not.toContain("secret");
});
test("read-only real spine schema replay retains joins, spans and outcomes, not payloads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coordination-"));
  try {
    const path = join(dir, "fixture.sqlite");
    const db = new Database(path);
    db.exec(SPINE_SCHEMA_DDL);
    db.exec(`
 INSERT INTO request_receipt VALUES('secret','ask','r','hash',1,'invocation','i',1,NULL,1);
 INSERT INTO invocation VALUES('i','a','n','b','m',NULL,'c','ask','ask',2,1,'{"task":"secret","trace":{"traceId":"11111111111111111111111111111111","spanId":"2222222222222222"}}');
 INSERT INTO delivery(id,invocation_id,target_id,transport,status,rev,updated_at,data_json) VALUES('h','i','b','mesh','peer_acked',1,3,'{}');
 INSERT INTO decision(id,kind,status,flight_id,rev,created_at,updated_at,data_json) VALUES('d','permission','approved','f',2,4,5,'{}');
 INSERT INTO flight(id,invocation_id,requester_id,target_actor_id,state,rev,updated_at,data_json) VALUES('f','i','a','b','completed',1,6,'{"output":"secret"}');
 INSERT INTO message(conversation_id,seq,id,actor_id,origin_node_id,msg_class,body,reply_to_message_id,visibility,policy,created_at,rev,data_json) VALUES('c',1,'reply','b','m','reply','secret','ask','local','local',7,1,'{}');
 INSERT INTO work VALUES('w','n','local','done',NULL,8,1,'{"id":"w","authorityNodeId":"n","shareMode":"local"}');
 INSERT INTO work_event VALUES('e','w',9,1,'{"workId":"w","id":"e","summary":"secret"}');
 `);
    db.close();
    const original = readFileSync(path);
    const corpus = extractCorpusFromSqlite(path);
    expect(readFileSync(path)).toEqual(original);
    expect(JSON.stringify(corpus)).not.toContain("secret");
    expect(corpus.events.map((r) => r.kind)).toEqual([
      "request",
      "invocation",
      "span",
      "hop",
      "decision",
      "decision",
      "flight",
      "message",
      "work",
      "event",
    ]);
    const { engine, json } = client("multi-host-fleet", corpus);
    engine.seek(5);
    expect((await json("inbox")).total).toBe(1);
    engine.step(5);
    const responses = engine.respond(corpus.events[1].id);
    expect(responses.map((r) => r.kind)).toEqual(["decision", "decision", "flight", "message"]);
    expect((await json("inbox")).total).toBe(0);
    engine.reset();
    expect(engine.respond(corpus.events[1].id)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
