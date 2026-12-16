import { expect, test } from "bun:test";
import type { AgentThreading, ConversationDefinition } from "@openscout/protocol";
import { readAgentThreadingSettings, setAgentThreadingSettings, UnknownAgentThreadingTargetError, type AgentThreadingSettingsDeps } from "./broker-agent-threading-settings.js";

function fixture(options: { configured?: boolean; dmExists?: boolean } = {}) {
  let agentValue: AgentThreading | undefined;
  let created = options.dmExists ?? true;
  const dm: ConversationDefinition = {
    id: "dm-coder", kind: "direct", title: "coder", visibility: "private", shareMode: "local",
    authorityNodeId: "node-1", participantIds: ["coder", "operator"], metadata: {},
  };
  const deps: AgentThreadingSettingsDeps = {
    resolveAgentId: (label) => ["coder", "@coder"].includes(label) ? "coder" : undefined,
    nodeId: "node-1",
    findOperatorDirectConversation: () => created ? dm : undefined,
    ensureOperatorDirectConversation: async () => { created = true; return dm; },
    readAgentThreading: async () => agentValue,
    setAgentThreading: async (_id, value, { dryRun }) => {
      if (options.configured === false) return null;
      const previous = agentValue ?? null;
      if (!dryRun) agentValue = value ?? undefined;
      return { previous, next: value, changed: previous !== value };
    },
    setConversationThreading: async (_id, value, { dryRun }) => {
      const previous = (dm.metadata?.threading as string | undefined) ?? null;
      if (!dryRun) dm.metadata = value === null ? {} : { threading: value };
      return { previous, next: value, changed: previous !== value };
    },
  };
  return { deps, dm, created: () => created };
}

test("the agent default applies until the DM overrides it", async () => {
  const { deps } = fixture();
  expect((await readAgentThreadingSettings("@coder", deps)).effective).toEqual({ threading: "off", source: "default" });
  const agent = await setAgentThreadingSettings("coder", { threading: "fork" }, deps);
  expect(agent).toMatchObject({ scope: "agent", previous: null, next: "fork", changed: true, effective: { threading: "fork", source: "agent" } });
  const dm = await setAgentThreadingSettings("coder", { threading: "off", scope: "dm" }, deps);
  expect(dm).toMatchObject({ scope: "dm", agent: "fork", dm: { conversationId: "dm-coder", threading: "off" }, effective: { threading: "off", source: "conversation" } });
  const cleared = await setAgentThreadingSettings("coder", { threading: null, scope: "dm" }, deps);
  expect(cleared.effective).toEqual({ threading: "fork", source: "agent" });
});

test("a dry run reports the outcome and writes nothing", async () => {
  const { deps } = fixture();
  const preview = await setAgentThreadingSettings("coder", { threading: "fork", dryRun: true }, deps);
  expect(preview).toMatchObject({ dryRun: true, changed: true, effective: { threading: "fork", source: "agent" } });
  expect((await readAgentThreadingSettings("coder", deps)).agent).toBeNull();
});

test("bad values, unknown agents and unconfigured agents fail with a next step", async () => {
  const { deps } = fixture();
  await expect(setAgentThreadingSettings("coder", { threading: "sometimes" }, deps)).rejects.toThrow("fork");
  await expect(setAgentThreadingSettings("coder", { threading: "fork", scope: "room" }, deps)).rejects.toThrow("scope");
  await expect(readAgentThreadingSettings("ghost", deps)).rejects.toBeInstanceOf(UnknownAgentThreadingTargetError);
  await expect(setAgentThreadingSettings("coder", { threading: "fork" }, fixture({ configured: false }).deps)).rejects.toThrow("scope \"dm\"");
});

test("reads and DM previews create no DM; a DM owned elsewhere is refused", async () => {
  const f = fixture({ dmExists: false });
  expect((await readAgentThreadingSettings("coder", f.deps)).dm).toEqual({ conversationId: null, threading: null });
  const preview = await setAgentThreadingSettings("coder", { threading: "fork", scope: "dm", dryRun: true }, f.deps);
  expect(preview).toMatchObject({ changed: true, effective: { threading: "fork", source: "conversation" } });
  expect(f.created()).toBe(false);
  await setAgentThreadingSettings("coder", { threading: "fork", scope: "dm" }, f.deps);
  expect(f.created()).toBe(true);

  const remote = fixture();
  remote.dm.authorityNodeId = "node-2";
  await expect(setAgentThreadingSettings("coder", { threading: "off", scope: "dm" }, remote.deps)).rejects.toThrow("node-2");
});
