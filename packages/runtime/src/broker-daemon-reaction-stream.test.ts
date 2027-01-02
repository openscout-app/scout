import { expect, test } from "bun:test";
import { createBrokerDaemonTestHarness } from "./test-helpers/broker-daemon-harness.test";

const broker = createBrokerDaemonTestHarness();

test("reaction notifications follow committed changes, skipping rejected and replayed writes", async () => {
  const harness = await broker.startBroker();
  await broker.seedBasicConversation(harness);
  const { baseUrl, nodeId } = harness;
  const channelId = "channel.shared";
  const reaction = { channelId, messageId: "msg-react", actorId: "operator", emoji: "👍" };
  await broker.postJson(baseUrl, "/v1/messages", {
    id: reaction.messageId, conversationId: channelId, actorId: reaction.actorId,
    originNodeId: nodeId, class: "person", body: "A message", visibility: "workspace",
    policy: "durable", createdAt: Date.now(),
  });

  const controller = new AbortController();
  const stream = await fetch(`${baseUrl}/v1/events/stream?reactions=1`, {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
  });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  async function next(name: "coverage" | "changed") {
    for (;;) {
      const end = pending.indexOf("\n\n");
      if (end < 0) {
        const { value, done } = await reader.read();
        if (done) throw new Error("reaction stream closed");
        pending += value;
        continue;
      }
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (frame.startsWith(`event: reaction.${name}\n`)) return JSON.parse(frame.split("data: ")[1]!);
    }
  }
  try {
    expect(await next("coverage")).toMatchObject({ sequence: 0 });
    const path = "/v1/message-reactions";
    const rejected = await broker.requestJson(baseUrl, path, {
      method: "POST", body: JSON.stringify({ ...reaction, messageId: "unknown" }),
    });
    expect(rejected.status).toBe(404);
    expect(await broker.postJson(baseUrl, path, reaction)).toEqual({ replayed: false });
    expect(await next("changed")).toEqual({ sequence: 1, channelId });
    const read = () => broker.getJson<unknown[]>(baseUrl, `${path}?channelId=${channelId}`);
    expect(await read()).toHaveLength(1);
    expect(await broker.postJson(baseUrl, path, reaction)).toEqual({ replayed: true });
    expect(await broker.postJson(baseUrl, path + "/remove", reaction)).toEqual({ replayed: false });
    expect(await next("changed")).toEqual({ sequence: 2, channelId });
    expect(await read()).toEqual([]);
    expect(await broker.postJson(baseUrl, path + "/remove", reaction)).toEqual({ replayed: true });
    await broker.postJson(baseUrl, path, reaction);
    expect(await next("changed")).toEqual({ sequence: 3, channelId });
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
  }
}, 20_000);
