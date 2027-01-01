import { resolve } from "node:path";

import { describe, expect, test } from "bun:test";

import { buildScoutAskReceipt, buildScoutAskRoute } from "./ask.ts";

describe("buildScoutAskRoute", () => {
  test("resolves bare launch profile names in --to directly to runtime_profile routes", () => {
    expect(buildScoutAskRoute({
      to: "Fable",
      currentDirectory: "/tmp/openscout",
    })).toEqual({
      kind: "runtime_profile",
      profile: "fable",
      projectPath: "/tmp/openscout",
    });

    expect(buildScoutAskRoute({
      to: "@opus",
      currentDirectory: "/tmp/openscout",
      reasoningEffort: "high",
    })).toEqual({
      kind: "runtime_profile",
      profile: "opus",
      projectPath: "/tmp/openscout",
      reasoningEffort: "high",
    });
  });

  test("keeps non-profile and qualified --to values as agent-label routes", () => {
    expect(buildScoutAskRoute({
      to: "reviewer",
      currentDirectory: "/tmp/openscout",
    })).toEqual({
      kind: "agent_label",
      label: "reviewer",
    });

    expect(buildScoutAskRoute({
      to: "fable.copy",
      currentDirectory: "/tmp/openscout",
    })).toEqual({
      kind: "agent_label",
      label: "fable.copy",
    });
  });

  test("builds explicit broker runtime-profile routes for the current project", () => {
    expect(buildScoutAskRoute({
      to: "",
      runtimeProfile: "opus",
      currentDirectory: "/tmp/openscout",
      reasoningEffort: "high",
    })).toEqual({
      kind: "runtime_profile",
      profile: "opus",
      projectPath: "/tmp/openscout",
      reasoningEffort: "high",
    });
  });

  test("normalizes a runtime profile's inferred project path to an absolute path", () => {
    expect(buildScoutAskRoute({
      to: "",
      runtimeProfile: "fable",
      currentDirectory: "relative/project",
    })).toEqual({
      kind: "runtime_profile",
      profile: "fable",
      projectPath: resolve("relative/project"),
    });
  });

  test("uses an explicit project to narrow a runtime-profile launch", () => {
    expect(buildScoutAskRoute({
      to: "",
      runtimeProfile: "fable",
      projectPath: "../talkie",
      currentDirectory: "/tmp/openscout",
    })).toEqual({
      kind: "runtime_profile",
      profile: "fable",
      projectPath: "/tmp/talkie",
    });
  });

  test("builds a distinct exact existing-handle route", () => {
    expect(buildScoutAskRoute({
      to: "",
      existingHandle: "@composer-review",
      currentDirectory: "/tmp/openscout",
    })).toEqual({
      kind: "existing_handle",
      handle: "composer-review",
      value: "@composer-review",
    });
  });

  test("preserves explicit route-alias scope without changing direct target semantics", () => {
    expect(buildScoutAskRoute({
      to: "alias:review",
      currentDirectory: "/tmp/openscout",
      aliasScope: { projectRoot: "/tmp/talkie", nodeId: "mini" },
    })).toEqual({
      kind: "route_alias",
      alias: "review",
      value: "alias:review",
      scope: { projectRoot: "/tmp/talkie", nodeId: "mini" },
    });
  });

  test("a bare native UUID uses the exact session route while explicit agent selectors keep their meaning", () => {
    const id = "019251b8-10cf-7abc-a123-000000000001";
    const route = (to: string) => buildScoutAskRoute({ to, currentDirectory: "." });
    expect(route(id)).toEqual(route(`session:${id}`));
    expect(route(`@${id}`)).toEqual({ kind: "agent_label", label: id });
    expect(route(`agent:${id}`)).toEqual({ kind: "agent_label", label: id });
    expect(route(`id:${id}`)).toEqual({ kind: "agent_id", agentId: id });
    expect(route(id.slice(0, 8))?.kind).toBe("agent_label");
  });

  test("an opaque native id keeps its @ even when the caller supplies a separate host", () => {
    const input = { to: "session:tmux@pane", currentDirectory: "." };
    expect(buildScoutAskRoute(input)).toEqual({
      kind: "session_id", sessionId: "tmux@pane", value: input.to,
    });
    expect(buildScoutAskRoute({ ...input, host: "build-host" })).toMatchObject({
      kind: "session_id", sessionId: "tmux@pane", host: "build-host",
    });
  });

  test("routes a copied session address to that exact host-scoped session", () => {
    expect(buildScoutAskRoute({
      to: "sess.6773faf3c863ce885044@arts-mini",
      currentDirectory: "/tmp/openscout",
    })).toEqual({
      kind: "session_id",
      sessionId: "sess.6773faf3c863ce885044",
      host: "arts-mini",
      value: "session:sess.6773faf3c863ce885044@arts-mini",
    });
  });
});

describe("buildScoutAskReceipt", () => {
  test("retains the broker session identity for cardless receipt links", () => {
    const receipt = buildScoutAskReceipt({
      result: { usedBroker: true, accepted: true, flight: {
        id: "flight-1", invocationId: "inv-1", targetAgentId: "session-1", requesterId: "operator",
        state: "queued", metadata: { targetSessionId: "session-1" },
      } },
      target: { target: { kind: "agent_id", agentId: "session-1", value: "session-1" }, display: "project" },
      currentDirectory: "/tmp/openscout",
    });
    expect(receipt.ids).toMatchObject({ targetAgentId: "session-1", sessionId: "session-1" });
  });

  const sessionId = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000";
  const sessionTarget = {
    target: { kind: "session_id" as const, sessionId, value: `session:${sessionId}` },
    display: `session:${sessionId}`,
  };

  test("a refused exact session says why, with the runtime's code", () => {
    const receipt = buildScoutAskReceipt({
      target: sessionTarget,
      currentDirectory: "/tmp/openscout",
      result: {
        usedBroker: true,
        targetDiagnostic: {
          agentId: `session:${sessionId}`,
          state: "unknown",
          registrationKind: null,
          projectRoot: null,
          detail: `session ${sessionId} is already running without a verified Scout endpoint`,
          sessionWakeReason: "session_live_unbound",
        },
      },
    });

    expect(receipt.ok).toBe(false);
    expect(receipt.state).toBe("failed");
    expect(receipt.error).toEqual({
      code: "target_unroutable",
      message: `session ${sessionId} is already running without a verified Scout endpoint`,
      reason: "session_live_unbound",
    });
    // An agent search cannot find another route to an exact session id.
    expect(receipt.next).toBeUndefined();
  });

  test("a refusal with a code and no detail still reports the code", () => {
    const receipt = buildScoutAskReceipt({
      target: sessionTarget,
      currentDirectory: "/tmp/openscout",
      result: {
        usedBroker: true,
        targetDiagnostic: {
          agentId: `session:${sessionId}`,
          state: "unknown",
          registrationKind: null,
          projectRoot: null,
          sessionWakeReason: "session_unknown",
        },
      },
    });
    expect(receipt.error).toEqual({ code: "target_unroutable", message: "session_unknown", reason: "session_unknown" });
  });

  test("an unknown agent label keeps its search hint and gains the reason", () => {
    const receipt = buildScoutAskReceipt({
      target: { target: { kind: "agent_label", label: "@nobody" }, display: "@nobody" },
      currentDirectory: "/tmp/openscout",
      result: {
        usedBroker: true,
        targetDiagnostic: {
          agentId: "@nobody",
          state: "unknown",
          registrationKind: null,
          projectRoot: null,
          detail: "no agent matches @nobody",
        },
      },
    });
    expect(receipt.next?.tool).toBe("agent_search");
    expect(receipt.error).toEqual({ code: "target_unroutable", message: "no agent matches @nobody" });
  });

  test("an accepted ask carries no error", () => {
    const receipt = buildScoutAskReceipt({
      target: sessionTarget,
      currentDirectory: "/tmp/openscout",
      result: { usedBroker: true, accepted: true, conversationId: "c1", messageId: "m1" },
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.error).toBeUndefined();
  });

  test("buildScoutAskRoute preserves host and raw logical projectPath on runtime_profile routes", () => {
    expect(buildScoutAskRoute({
      to: "",
      runtimeProfile: "opus",
      projectPath: "example-org/demo-repo",
      host: "peer-box",
      currentDirectory: "/tmp/local-checkout",
      reasoningEffort: "high",
    })).toEqual({
      kind: "runtime_profile",
      profile: "opus",
      projectPath: "example-org/demo-repo",
      reasoningEffort: "high",
      host: "peer-box",
    });

    expect(buildScoutAskRoute({
      to: "",
      runtimeProfile: "opus",
      host: "peer-box",
      currentDirectory: "/tmp/local-checkout",
    })).toEqual({
      kind: "runtime_profile",
      profile: "opus",
      projectPath: "/tmp/local-checkout",
      host: "peer-box",
    });
  });

  test("buildScoutAskRoute allows host: 'cloud' without requiring a local projectPath", () => {
    expect(buildScoutAskRoute({
      to: "",
      host: "cloud",
      currentDirectory: "/tmp/local-checkout",
    })).toEqual({
      kind: "project_path",
      projectPath: "cloud",
      host: "cloud",
    });

    expect(buildScoutAskRoute({
      to: "",
      host: "CLOUD",
      projectPath: "my-cloud-env",
      currentDirectory: "/tmp/local-checkout",
    })).toEqual({
      kind: "project_path",
      projectPath: "my-cloud-env",
      host: "CLOUD",
    });

    expect(buildScoutAskRoute({
      to: "",
      runtimeProfile: "opus",
      host: "cloud",
      currentDirectory: "/tmp/local-checkout",
    })).toEqual({
      kind: "runtime_profile",
      profile: "opus",
      projectPath: "cloud",
      host: "cloud",
    });
  });

  test("buildScoutAskRoute resolves canonical <nodeId>/<harness>/<sessionId> refs with host, sessionProjectPath, and forkIfLive", () => {
    expect(buildScoutAskRoute({
      to: "peer-box-openscout/claude/5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38",
      sessionProjectPath: "/Users/dev/site",
      forkIfLive: true,
      host: "peer-box",
      currentDirectory: "/tmp/local-checkout",
    })).toEqual({
      kind: "session_id",
      sessionId: "5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38",
      harness: "claude",
      host: "peer-box-openscout",
      projectPath: "/Users/dev/site",
      forkIfLive: true,
      value: "session:claude:5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38@peer-box-openscout",
    });
  });
});
