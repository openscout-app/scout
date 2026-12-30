import { expect, test } from "bun:test";
import { channelRead } from "./channel-read.ts";
import { openCardPage } from "./test-helpers/card-page.ts";

test("channel refresh keeps the original query and distinguishes empty history from failure", () => {
  const query = { view: "channel" as const, channel: "work/build", limit: 120, since: 500 };
  const sc = { ...query, readAs: "work-build", nameRewritten: true, conversationId: "chn-example", messages: [] };
  const empty = channelRead({ content: [], structuredContent: sc });
  expect(empty).toEqual({ query, identity: "Read as work-build · chn-example", error: null });
  for (const result of [
    { content: [], structuredContent: { ...sc, ok: false, senderId: "agent", detail: "internal" } },
    { isError: true, content: [{ type: "text", text: "internal" }] },
  ]) {
    const failure = channelRead(result, query);
    expect(failure?.query).toEqual(query);
    expect(failure?.error).toBe("Channel history is unavailable. Try again.");
  }
});

test("Messages opens the exact conversation and clears it when the result changes", async () => {
  const card = await openCardPage("rooms.html", {
    name: "Codex", manualTimers: true, callTool: () => ({ structuredContent: { opened: true } }),
  });
  try {
    const origin = "http://127.0.0.1:24410";
    const channel = { view: "channel", channel: "work/build", messages: [] };
    for (const [data, label, page] of [
      [{ ...channel, conversationId: "chn-build" }, "Open conversation", "/c/chn-build"],
      [channel, "Open chats", "/chats"],
      [{ room: { conversationId: "channel.release" } }, "Open conversation", "/c/channel.release"],
      [{ items: [] }, "Open activity", "/ops/tail"],
      [{ messages: [], senderId: "builder" }, "Open messages", "/messages/agent/builder"],
      [{ messages: [] }, "Open messages", "/messages"],
    ] as const) {
      await card.result({ _meta: { "openscout/web": origin }, structuredContent: data });
      expect(card.text()).toContain(label);
      await card.press("open");
      expect(card.calls.at(-1)).toEqual({ name: "scout_work_open", arguments: { origin, page } });
    }
    await card.result({ structuredContent: channel });
    expect(card.text()).not.toContain("Open chats");
    expect(card.links).toEqual([]);
  } finally { card.close(); }
});
