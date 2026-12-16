import { expect, test } from "bun:test";
import type { ConversationDefinition } from "@openscout/protocol";
import { BrokerDurableRecordStore } from "./broker-durable-record-store.js";

function fixture(conversation: ConversationDefinition) {
  const conversations: Record<string, ConversationDefinition> = { [conversation.id]: conversation };
  const commits: unknown[] = [];
  const store = new BrokerDurableRecordStore({
    durableStore: {
      runWrite: async (work: () => Promise<unknown>) => work(),
      commitEntries: async (entry: unknown, apply: () => Promise<void>) => { commits.push(entry); await apply(); },
    } as never,
    runtime: {
      peek: () => ({ conversations }),
      upsertConversation: async (next: ConversationDefinition) => { conversations[next.id] = next; },
    } as never,
    knownInvocations: new Map(),
  });
  return { store, conversations, commits };
}

const dm: ConversationDefinition = {
  id: "dm-1", kind: "direct", title: "coder", visibility: "private", shareMode: "local",
  authorityNodeId: "node-1", participantIds: ["operator", "coder"], metadata: { keep: true },
};

test("sets, reports and clears a DM's threading override", async () => {
  const f = fixture(dm);
  const set = await f.store.setConversationThreading("dm-1", "fork");
  expect(set).toMatchObject({ previous: null, next: "fork", changed: true });
  expect(f.conversations["dm-1"]?.metadata).toEqual({ keep: true, threading: "fork" });

  const again = await f.store.setConversationThreading("dm-1", "fork");
  expect(again?.changed).toBe(false);
  expect(f.commits).toHaveLength(1);

  const cleared = await f.store.setConversationThreading("dm-1", null);
  expect(cleared).toMatchObject({ previous: "fork", next: null, changed: true });
  expect(f.conversations["dm-1"]?.metadata).toEqual({ keep: true });
});

test("a dry run reports the change and writes nothing", async () => {
  const f = fixture(dm);
  const preview = await f.store.setConversationThreading("dm-1", "fork", { dryRun: true });
  expect(preview).toMatchObject({ previous: null, next: "fork", changed: true });
  expect(f.commits).toHaveLength(0);
  expect(f.conversations["dm-1"]?.metadata).toEqual({ keep: true });
});

test("refuses unknown values and non-DM conversations; unknown ids return null", async () => {
  const f = fixture(dm);
  await expect(f.store.setConversationThreading("dm-1", "always")).rejects.toThrow("threading must be");
  expect(await f.store.setConversationThreading("missing", "fork")).toBeNull();
  const channel = fixture({ ...dm, id: "chan-1", kind: "channel" });
  await expect(channel.store.setConversationThreading("chan-1", "fork")).rejects.toThrow("direct conversation");
});
