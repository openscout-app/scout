import { expect, test } from "bun:test";
import type { ConversationDefinition, FlightRecord, InvocationRequest } from "@openscout/protocol";

import { findConversationBindings, listConversationThreads } from "./broker-conversation-threads.js";

function conversation(id: string, input: Partial<ConversationDefinition> = {}): ConversationDefinition {
  return {
    id,
    kind: "thread",
    title: id,
    visibility: "private",
    shareMode: "local",
    authorityNodeId: "node-1",
    participantIds: ["operator", "agent-1"],
    parentConversationId: "dm-1",
    createdAt: 100,
    ...input,
  } as ConversationDefinition;
}

function source() {
  const conversations: Record<string, ConversationDefinition> = {
    "dm-1": conversation("dm-1", { kind: "direct", parentConversationId: undefined }),
    t1: conversation("t1", { createdAt: 100 }),
    t2: conversation("t2", { createdAt: 200 }),
    t3: conversation("t3", { createdAt: 300, metadata: { archivedAt: 400 } }),
    other: conversation("other", { parentConversationId: "dm-2", createdAt: 999 }),
  };
  const invocations = { inv1: { id: "inv1", conversationId: "t1" } as InvocationRequest };
  const flights = { f1: { id: "f1", invocationId: "inv1", state: "completed", startedAt: 250, completedAt: 500 } as FlightRecord };
  return { conversations, invocations, flights };
}

test("lists one conversation's open threads, newest activity first, with their latest flight", () => {
  const list = listConversationThreads(source(), "dm-1");
  expect(list.threads.map((item) => item.conversation.id)).toEqual(["t1", "t2"]);
  expect(list.threads[0]).toMatchObject({ lastActivityAt: 500, latestFlight: { id: "f1", state: "completed", at: 500 } });
  expect(list.nextCursor).toBeUndefined();
});

test("archived threads appear only when asked for", () => {
  const list = listConversationThreads(source(), "dm-1", { includeArchived: true });
  expect(list.threads.map((item) => item.conversation.id)).toEqual(["t1", "t3", "t2"]);
  expect(list.threads[1]?.archivedAt).toBe(400);
});

test("pages with a cursor until the last page", () => {
  const first = listConversationThreads(source(), "dm-1", { limit: 1, includeArchived: true });
  expect(first.threads.map((item) => item.conversation.id)).toEqual(["t1"]);
  const second = listConversationThreads(source(), "dm-1", { limit: 1, includeArchived: true, cursor: first.nextCursor });
  expect(second.threads.map((item) => item.conversation.id)).toEqual(["t3"]);
  const third = listConversationThreads(source(), "dm-1", { limit: 1, includeArchived: true, cursor: second.nextCursor });
  expect(third.threads.map((item) => item.conversation.id)).toEqual(["t2"]);
  expect(third.nextCursor).toBeUndefined();
  expect(() => listConversationThreads(source(), "dm-1", { cursor: "nope" })).toThrow(TypeError);
});

test("binding lookups need an address or a conversation, and stay within one installation", () => {
  const binding = (id: string, installationId: string, externalThreadId?: string) => ({
    id, conversationId: `c-${id}`, platform: "slack", mode: "bidirectional" as const,
    externalChannelId: "C1", ...(externalThreadId ? { externalThreadId } : {}), metadata: { installationId },
  });
  const bindings = { a: binding("a", "T1"), b: binding("b", "T2"), c: binding("c", "T1", "171.1") };
  expect(findConversationBindings(bindings, { platform: "slack", externalChannelId: "C1", installationId: "T1" }).map((b) => b.id)).toEqual(["a", "c"]);
  expect(findConversationBindings(bindings, { platform: "slack", externalChannelId: "C1", installationId: "T1", externalThreadId: "171.1" }).map((b) => b.id)).toEqual(["c"]);
  expect(findConversationBindings(bindings, { conversationId: "c-b" }).map((b) => b.id)).toEqual(["b"]);
  expect(() => findConversationBindings(bindings, { platform: "slack" })).toThrow(TypeError);
});
