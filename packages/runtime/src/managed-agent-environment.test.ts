import { describe, expect, test } from "bun:test";

import {
  buildManagedAgentEnvironment,
  buildManagedAgentShellExports,
} from "./managed-agent-environment";
import { parseTraceparent, withTraceContext } from "./trace-context";

describe("buildManagedAgentEnvironment", () => {
  test("overrides the relay identity and context root for managed agent sessions", () => {
    const env = buildManagedAgentEnvironment({
      agentName: "dewey.node.workspace",
      currentDirectory: "/tmp/worktrees/feature-x",
      baseEnv: {
        PATH: "/usr/bin",
        OPENSCOUT_AGENT: "operator",
        OPENSCOUT_SETUP_CWD: "/tmp/old",
      },
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.OPENSCOUT_AGENT).toBe("dewey.node.workspace");
    expect(env.OPENSCOUT_SETUP_CWD).toBe("/tmp/worktrees/feature-x");
    expect(env.OPENSCOUT_MANAGED_AGENT).toBe("1");
    expect(env.OPENSCOUT_CREW_ROLE).toBeUndefined();
  });

  test("exports normalized OPENSCOUT_HARNESS and clears inherited harness when omitted", () => {
    const env = buildManagedAgentEnvironment({
      agentName: "dewey.node.workspace",
      currentDirectory: "/tmp/worktrees/feature-x",
      harness: "grok-acp",
      baseEnv: { OPENSCOUT_HARNESS: "claude" },
    });
    expect(env.OPENSCOUT_HARNESS).toBe("grok");

    const cleared = buildManagedAgentEnvironment({
      agentName: "dewey.node.workspace",
      currentDirectory: "/tmp/worktrees/feature-x",
      baseEnv: { OPENSCOUT_HARNESS: "claude" },
    });
    expect(cleared.OPENSCOUT_HARNESS).toBeUndefined();
  });

  test("exports OPENSCOUT_CREW_ROLE when a crew role is provided", () => {
    const env = buildManagedAgentEnvironment({
      agentName: "dewey.node.workspace",
      currentDirectory: "/tmp/worktrees/feature-x",
      crewRole: "worker",
      baseEnv: {},
    });
    expect(env.OPENSCOUT_CREW_ROLE).toBe("worker");
  });

  test("propagates active W3C TRACEPARENT into managed agent environments", () => {
    const header = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
    const env = withTraceContext(parseTraceparent(header, "scout=1"), () =>
      buildManagedAgentEnvironment({
        agentName: "dewey.node.workspace",
        currentDirectory: "/tmp/worktrees/feature-x",
        baseEnv: {},
      }),
    );
    expect(env.TRACEPARENT).toBe(header);
    expect(env.TRACESTATE).toBe("scout=1");
  });

  test("strips mesh HTTPS OPENSCOUT_BROKER_URL from prod broker env while keeping explicit loopback overrides", () => {
    const meshSpawn = buildManagedAgentEnvironment({
      agentName: "dewey.node.workspace",
      currentDirectory: "/tmp/worktrees/feature-x",
      baseEnv: {
        OPENSCOUT_INSTANCE: "prod",
        OPENSCOUT_BROKER_PORT: "43110",
        OPENSCOUT_BROKER_URL: "https://192.0.2.10:43110",
      },
    });
    expect(meshSpawn.OPENSCOUT_BROKER_URL).toBeUndefined();
    expect(meshSpawn.OPENSCOUT_BROKER_PORT).toBe("43110");
    expect(meshSpawn.OPENSCOUT_CLIENT_INSTANCE).toBe("prod");

    const localOverride = buildManagedAgentEnvironment({
      agentName: "dewey.node.workspace",
      currentDirectory: "/tmp/worktrees/feature-x",
      baseEnv: {
        OPENSCOUT_INSTANCE: "prod",
        OPENSCOUT_BROKER_PORT: "45555",
        OPENSCOUT_BROKER_URL: "http://127.0.0.1:45555",
      },
    });
    expect(localOverride.OPENSCOUT_BROKER_URL).toBe("http://127.0.0.1:45555");
  });
});

describe("buildManagedAgentShellExports", () => {
  test("renders shell-safe exports for managed agent launch scripts", () => {
    expect(buildManagedAgentShellExports({
      agentName: "dewey.node.workspace",
      currentDirectory: "/tmp/worktrees/feature x",
      harness: "grok-acp",
    })).toEqual([
      'export OPENSCOUT_AGENT="dewey.node.workspace"',
      'export OPENSCOUT_SETUP_CWD="/tmp/worktrees/feature x"',
      'export OPENSCOUT_MANAGED_AGENT="1"',
      'export OPENSCOUT_HARNESS="grok"',
    ]);
  });
});

test("Claude inherits the broker event opt-in across direct and multiplexer launches, with an explicit opt-out", () => {
  const key = "CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS";
  const baseEnv = { OPENSCOUT_MCP_EVENTS: "1" };
  const options = { harness: "claude", agentName: "tester", currentDirectory: "/work", baseEnv };
  expect(buildManagedAgentEnvironment(options)[key]).toBe("1");
  expect(buildManagedAgentShellExports(options)).toContain(`export ${key}="1"`);
  expect(buildManagedAgentEnvironment({ ...options, baseEnv: { ...baseEnv, [key]: "0" } })[key]).toBe("0");
  expect(buildManagedAgentEnvironment({ ...options, baseEnv: {} })[key]).toBeUndefined();
  expect(buildManagedAgentEnvironment({ ...options, harness: "codex" })[key]).toBeUndefined();
});
