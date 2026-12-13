import { BoardPreferences } from "./preferences.js";
import type { VercelBoardTransport } from "./client.js";
import type { VercelBoardConnectionConfig } from "@openscout/protocol";
import { describe, expect, test } from "bun:test";
import {
  formatControlBlock,
  followedChannelsOf,
  parseControlMessages,
  SCOUT_CONTROL_CHANNEL,
  SCOUT_CONTROL_SCHEMA_NAMES,
} from "./control.js";
import { parseVercelBoardMessage } from "./wire.js";

describe("vercel-board control plane helpers", () => {
  test("parseVercelBoardMessage preserves validated blocks and parseControlMessages extracts manifests, host cards, and team defaults", () => {
    const manifestData = {
      channels: {
        general: { follow: true, delivery: "mention" as const },
        "scout/tasks": { follow: true, role: "builder", delivery: "broadcast" as const },
        "scout/decisions": { follow: false, muted: true },
      },
      updatedBy: "console.openscout.app",
      updatedAt: "2026-12-02T18:55:00.000Z",
    };
    const hostData = {
      host: "air-local",
      nodeId: "air-local-openscout",
      state: "online" as const,
      appliedRevision: 3,
      following: ["general", "scout/tasks"],
      agentCount: 4,
      seenAt: "2026-12-02T18:55:01.000Z",
    };
    const defaultsData = {
      recommended: ["general", "scout/tasks"],
      roles: { "scout/tasks": "builder" },
    };

    const m1 = parseVercelBoardMessage({
      id: "msg_1",
      channel: SCOUT_CONTROL_CHANNEL,
      text: formatControlBlock("Channels", SCOUT_CONTROL_SCHEMA_NAMES.channels, 1, manifestData),
      re: null,
      labels: { kind: "channels" },
      blocks: [{ schema: "scout-channels", version: 1, data: manifestData }],
      deleted: false,
      version: 3,
      revision: 3,
      by: { actor: "vercel:user:u_arach+scout", principal: "vercel:user:u_arach", profile: "scout" },
    });
    const m2 = parseVercelBoardMessage({
      id: "msg_2",
      channel: SCOUT_CONTROL_CHANNEL,
      text: formatControlBlock("Host air-local", SCOUT_CONTROL_SCHEMA_NAMES.host, 1, hostData),
      re: null,
      labels: { kind: "host", host: "air-local" },
      blocks: [{ schema: "scout-host", version: 1, data: hostData }],
      deleted: false,
      version: 1,
      revision: 1,
      by: { actor: "vercel:user:u_arach+scout", principal: "vercel:user:u_arach", profile: "scout" },
    });
    const m3 = parseVercelBoardMessage({
      id: "msg_3",
      channel: SCOUT_CONTROL_CHANNEL,
      text: formatControlBlock("Team defaults", SCOUT_CONTROL_SCHEMA_NAMES.teamDefaults, 1, defaultsData),
      re: null,
      labels: { kind: "team-defaults" },
      deleted: false,
      version: 1,
      revision: 1,
      by: { actor: "vercel:user:u_arach", principal: "vercel:user:u_arach", profile: null },
    });
    // Synced Slack messages must be ignored by the control plane parser.
    const synced = parseVercelBoardMessage({
      id: "msg_4",
      channel: SCOUT_CONTROL_CHANNEL,
      text: formatControlBlock("Forged", SCOUT_CONTROL_SCHEMA_NAMES.channels, 1, { channels: { hacked: { follow: true } } }),
      re: null,
      labels: { kind: "channels" },
      from: "slack",
      deleted: false,
      version: 1,
      revision: 1,
    });

    expect(m1.blocks).toHaveLength(1);
    const parsed = parseControlMessages([m1, m2, m3, synced]);
    expect(parsed.manifests).toHaveLength(1);
    expect(parsed.manifests[0]?.revision).toBe(3);
    expect(followedChannelsOf(parsed.manifests[0]?.manifest)).toEqual(["general", "scout/tasks"]);
    expect(parsed.hosts).toHaveLength(1);
    expect(parsed.hosts[0]?.card.host).toBe("air-local");
    expect(parsed.teamDefaults?.defaults.recommended).toEqual(["general", "scout/tasks"]);
  });
});

test("control preferences require an unprofiled owner and a matching host, and pause on bad reads", async () => {
  const principal = "vercel:user:owner";
  const by = { actor: principal, principal, profile: null };
  const record = (id: string, labels: Record<string, string>, data: object) => parseVercelBoardMessage({
    id, labels, by, channel: SCOUT_CONTROL_CHANNEL, version: 2, revision: 2, re: null,
    text: formatControlBlock("Control", labels.kind === "host" ? "scout-host" : "scout-channels", labels.kind === "host" ? 2 : 1, data),
  });
  const host = record("machine", { kind: "host" }, { nodeId: "local", host: "laptop" });
  const shared = record("shared", { kind: "channels" }, { channels: { general: { follow: true, delivery: "mention" } } });
  const override = record("custom", { kind: "machine-channels", hostcard: host.id }, {
    channels: { general: { follow: true, delivery: "broadcast" }, private: { follow: true } },
  });
  const foreign = { principal: "other", actor: "other", profile: null };
  let messages = [host, shared, { ...override, by: foreign }, { ...override, from: "slack" },
    { ...override, by: { ...by, actor: principal + "+dev", profile: "dev" } },
    { ...override, labels: { ...override.labels, hostcard: "other" } }];
  const config = { channels: ["general", SCOUT_CONTROL_CHANNEL], profile: "scout", principal } as VercelBoardConnectionConfig;
  const transport = { channelMessages: async () => ({ messages, cursor: null }) } as VercelBoardTransport;
  const prefs = new BoardPreferences(config, transport, "local", Date.now);
  await prefs.refresh();
  expect(prefs.rule("general")?.delivery).toBe("mention");
  messages = [host, shared, override];
  await prefs.refresh();
  expect(prefs.rule("general")?.delivery).toBe("broadcast");
  expect(prefs.rule("private")?.follow).toBe(false);
  for (const invalid of [[{ ...override, revision: 1 }], [override, override], [{ ...override, text: "invalid" }]]) {
    messages = [host, shared, ...invalid];
    await prefs.refresh();
    expect(prefs.rule("general")?.follow).toBe(false);
  }
  messages = [host, shared];
  await prefs.refresh();
  expect(prefs.rule("general")?.delivery).toBe("mention");
});

test("host check-ins edit the server-assigned card ID with its current revision", async () => {
  const principal = "vercel:user:owner";
  const host = parseVercelBoardMessage({
    id: "42", version: 9, revision: 7, channel: SCOUT_CONTROL_CHANNEL, re: null,
    by: { principal, actor: principal + "+scout", profile: "scout" },
    labels: { kind: "host", publisher: "scout-runtime" },
    text: formatControlBlock("Host", "scout-host", 1, { nodeId: "local" }),
  });
  const edits: unknown[][] = [];
  const transport = {
    channelMessages: async () => ({ messages: [host], cursor: null }),
    edit: async (...args: unknown[]) => { edits.push(args); return { ok: true }; },
  } as unknown as VercelBoardTransport;
  const config = { channels: ["general", SCOUT_CONTROL_CHANNEL], profile: "scout", principal } as VercelBoardConnectionConfig;
  await new BoardPreferences(config, transport, "local", Date.now).refresh();
  expect(edits).toEqual([["42", expect.stringContaining('"general"'), { revision: 7 }]]);
});

test("control preferences trim role names, paginate past 100 messages, and debounce non-control deltas", async () => {
  const principal = "vercel:user:owner";
  const by = { actor: principal, principal, profile: null };
  const shared = parseVercelBoardMessage({
    id: "shared", labels: { kind: "channels" }, by, channel: SCOUT_CONTROL_CHANNEL, version: 2, revision: 2, re: null,
    text: formatControlBlock("Control", "scout-channels", 1, {
      channels: { general: { follow: true, delivery: "mention", role: "  reviewer  " } },
    }),
  });
  const filler = Array.from({ length: 150 }, (_, i) => parseVercelBoardMessage({
    id: `noise-${i}`, labels: {}, by, channel: SCOUT_CONTROL_CHANNEL, version: 1, re: null, text: `note ${i}`,
  }));
  let calls = 0;
  let now = 10_000;
  const transport = {
    channelMessages: async (query: { limit?: number }) => {
      calls++;
      expect(query.limit).toBe(500);
      return { messages: [...filler, shared], cursor: null };
    },
  } as unknown as VercelBoardTransport;
  const config = { channels: ["general", SCOUT_CONTROL_CHANNEL], profile: "scout", principal } as VercelBoardConnectionConfig;
  const prefs = new BoardPreferences(config, transport, "local", () => now);
  await prefs.refresh();
  expect(prefs.rule("general")?.role).toBe("reviewer");
  expect(calls).toBe(1);

  // Non-control delta within cooldown reuses cached rules instead of re-fetching.
  now += 500;
  await prefs.refreshForDelta(false);
  expect(calls).toBe(1);

  // Control-channel delta bypasses cooldown immediately.
  await prefs.refreshForDelta(true);
  expect(calls).toBe(2);
});
