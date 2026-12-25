import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

test("a restarted runtime shrinks what an older build stored, and still serves it", async () => {
  const first = await broker.startBroker();
  await broker.seedBasicConversation(first);
  await broker.postJson(first.baseUrl, "/v1/messages", {
    id: "msg-kept", conversationId: "channel.shared", actorId: "operator", originNodeId: first.nodeId,
    class: "agent", body: "kept once", visibility: "workspace", policy: "durable", createdAt: Date.now(),
  });
  first.child.kill("SIGTERM");
  await first.child.exited;

  const old = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const spinePath = join(first.controlHome, "spine.sqlite");
  const auxPath = join(first.controlHome, "control-plane.sqlite");
  const spine = new Database(spinePath);
  spine.exec("UPDATE message SET body = json_extract(data_json, '$.body') WHERE body_ref_only = 0");
  spine.exec("UPDATE log SET idem = 'full key ' || seq WHERE idem IS NOT NULL");
  spine.close();
  const aux = new Database(auxPath);
  aux.exec("PRAGMA foreign_keys = OFF");
  const actor = aux.query("INSERT OR REPLACE INTO actors (id, kind, display_name, created_at) VALUES (?1, 'agent', ?1, ?2)");
  actor.run("retired-agent", old);
  actor.run("fabric", old);
  aux.close();

  const second = await broker.startBroker({ controlHome: first.controlHome });
  const read = () => {
    const s = new Database(spinePath, { readonly: true });
    const a = new Database(auxPath, { readonly: true });
    try {
      return {
        secondBodies: s.query<{ n: number }, []>("SELECT count(*) AS n FROM message WHERE body <> ''").get()!.n,
        fullKeys: s.query<{ n: number }, []>("SELECT count(*) AS n FROM log WHERE typeof(idem) = 'text'").get()!.n,
        actors: a.query<{ id: string }, []>("SELECT id FROM actors WHERE id IN ('fabric', 'retired-agent')").all().map((row) => row.id),
      };
    } finally {
      s.close();
      a.close();
    }
  };
  const settled = { secondBodies: 0, fullKeys: 0, actors: ["fabric"] };
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !Bun.deepEquals(read(), settled)) await Bun.sleep(100);
  expect(read()).toEqual(settled);
  const snapshot = await broker.readSnapshot<{ messages: Record<string, { body: string }> }>(second.baseUrl);
  expect(snapshot.messages["msg-kept"]?.body).toBe("kept once");
}, 30_000);
