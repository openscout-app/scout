import { required } from "../../lib/shared/errors.ts";
import { describe, expect, test } from "bun:test";
import { basename } from "node:path";

import {
  buildScoutChannelCardRecords,
  resolveScoutChannelDirectory,
  resolveScoutChannelIdentity,
  type ScoutChannelIdentityDeps,
} from "./scout-channel-identity.ts";

const HOME = "/home/op";
const SESSION_A = "7d4f98dc-a46e-4759-b118-ee15960643fc";
const SESSION_B = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000";

function deps(input: {
  projectRoot: string | null;
  sharedId: string;
  operator?: string;
}): ScoutChannelIdentityDeps {
  return {
    resolveSenderId: async () => input.sharedId,
    findProjectRoot: async () => input.projectRoot,
    buildInstance: (definitionId) => ({
      id: `${definitionId}.node`,
      selector: `@${definitionId}.node:node`,
      defaultSelector: `@${definitionId}`,
      nodeQualifier: "node",
    }),
    operatorName: () => input.operator ?? "op",
    homeDirectory: HOME,
  };
}

describe("resolveScoutChannelDirectory", () => {
  test("prefers the session folder over the host's setup folder", () => {
    expect(resolveScoutChannelDirectory({
      CLAUDE_PROJECT_DIR: "/work/app",
      PWD: "/work/other",
      OPENSCOUT_SETUP_CWD: HOME,
    }, HOME)).toBe("/work/app");
  });

  test("falls back to PWD, then the setup folder, then the default", () => {
    expect(resolveScoutChannelDirectory({ PWD: "/work/other", OPENSCOUT_SETUP_CWD: HOME }, "/x")).toBe("/work/other");
    expect(resolveScoutChannelDirectory({ OPENSCOUT_SETUP_CWD: HOME }, "/x")).toBe(HOME);
    expect(resolveScoutChannelDirectory({}, "/x")).toBe("/x");
  });
});

describe("resolveScoutChannelIdentity", () => {
  test("a session in a folder under home gets its own card, never the operator's", async () => {
    // The home folder passes for a project, so plain sender resolution
    // gives every session the operator's address.
    const identity = await resolveScoutChannelIdentity(
      { currentDirectory: "/home/op/dev/app", env: { CLAUDE_CODE_SESSION_ID: SESSION_A } },
      deps({ projectRoot: HOME, sharedId: "op.node" }),
    );
    expect(identity.agentId).toBe("app-7d4f98dc.node");
    expect(identity.sharedAgentId).toBeNull();
    expect(identity.projectRoot).toBe("/home/op/dev/app");
    expect(identity.card?.definitionId).toBe("app-7d4f98dc");
  });

  test("two sessions in one folder get different cards", async () => {
    const shared = deps({ projectRoot: "/work/app", sharedId: "app.main.node" });
    const first = await resolveScoutChannelIdentity(
      { currentDirectory: "/work/app", env: { CLAUDE_CODE_SESSION_ID: SESSION_A } }, shared);
    const second = await resolveScoutChannelIdentity(
      { currentDirectory: "/work/app", env: { CLAUDE_CODE_SESSION_ID: SESSION_B } }, shared);
    expect(first.agentId).not.toBe(second.agentId);
    expect(second.agentId).toBe("app-0199aaaa.node");
    // Both still answer for the project's shared card.
    expect(first.sharedAgentId).toBe("app.main.node");
    expect(second.sharedAgentId).toBe("app.main.node");
  });

  test("OPENSCOUT_AGENT names the address outright", async () => {
    const identity = await resolveScoutChannelIdentity(
      { currentDirectory: "/work/app", env: { OPENSCOUT_AGENT: "reviewer", CLAUDE_CODE_SESSION_ID: SESSION_A } },
      deps({ projectRoot: "/work/app", sharedId: "app.node" }),
    );
    expect(identity.agentId).toBe("reviewer");
    expect(identity.card).toBeNull();
  });

  test("without a session id, a project keeps its shared card", async () => {
    const identity = await resolveScoutChannelIdentity(
      { currentDirectory: "/work/app", env: {} },
      deps({ projectRoot: "/work/app", sharedId: "app.node" }),
    );
    expect(identity.agentId).toBe("app.node");
    expect(identity.card).toBeNull();
  });

  test("without a session id, the operator's address is still refused", async () => {
    const identity = await resolveScoutChannelIdentity(
      { currentDirectory: HOME, env: {} },
      deps({ projectRoot: HOME, sharedId: "op.node" }),
    );
    expect(identity.agentId).not.toBe("op.node");
    expect(identity.agentId.startsWith(`${basename(HOME)}-channel-`)).toBe(true);
    expect(identity.sharedAgentId).toBeNull();
  });
});

describe("buildScoutChannelCardRecords", () => {
  test("makes a manual-wake local card that records the session", async () => {
    const identity = await resolveScoutChannelIdentity(
      { currentDirectory: "/work/app", env: { CLAUDE_CODE_SESSION_ID: SESSION_A } },
      deps({ projectRoot: "/work/app", sharedId: "app.node" }),
    );
    const { actor, agent } = buildScoutChannelCardRecords({ identity, card: required(identity.card, "identity"), nodeId: "node-1" });
    expect(actor.id).toBe(identity.agentId);
    expect(agent.id).toBe(identity.agentId);
    expect(agent.wakePolicy).toBe("manual");
    expect(agent.homeNodeId).toBe("node-1");
    expect(agent.displayName).toBe("app (Claude 7d4f98dc)");
    expect(agent.metadata?.sessionId).toBe(SESSION_A);
    expect(agent.metadata?.sharedAgentId).toBe("app.node");
  });
});
