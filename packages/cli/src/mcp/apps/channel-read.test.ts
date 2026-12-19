import { expect, test } from "bun:test";
import { channelRead } from "./channel-read.ts";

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
