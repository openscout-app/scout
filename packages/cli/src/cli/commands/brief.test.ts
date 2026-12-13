import { describe, expect, test } from "bun:test";
import type { BrokerBriefPayload } from "@openscout/runtime/client";
import {
  parseBriefCommandOptions,
  renderScoutBriefText,
  runBriefCommand,
} from "./brief.ts";
import type { ScoutCommandContext } from "../context.ts";

const BROKER_BRIEF_SCHEMA = "scout.brief/v1" as const;

describe("scout brief command", () => {
  test("parses valid flags and rejects invalid values", () => {
    expect(parseBriefCommandOptions(["--as", "codex", "--budget-ms", "800", "--limit=5", "--project", "scout", "--active"])).toEqual({
      as: "codex",
      budgetMs: 800,
      limit: 5,
      project: "scout",
      activeOnly: true,
    });
    expect(() => parseBriefCommandOptions(["--as", "--bogus"])).toThrow(/missing value/u);
    expect(() => parseBriefCommandOptions(["--as", "a", "--as", "b"])).toThrow(/only once/u);
    expect(() => parseBriefCommandOptions(["--budget-ms", "10"])).toThrow(/50 and 5000/u);
    expect(() => parseBriefCommandOptions(["--limit", "0"])).toThrow(/1 and 50/u);
    expect(() => parseBriefCommandOptions(["--limit", "5", "--limit", "6"])).toThrow(/only once/u);
    expect(() => parseBriefCommandOptions(["--active", "--active-only"])).toThrow(/only once/u);
    expect(() => parseBriefCommandOptions(["--project", "--bogus"])).toThrow(/missing value/u);
    expect(() => parseBriefCommandOptions(["--project", " --bogus"])).toThrow(/missing value/u);
    expect(() => parseBriefCommandOptions(["--bogus"])).toThrow(/unknown argument/u);
  });

  test("queries /v1/brief with caller session scope and renders text and JSON cleanly", async () => {
    const requestedPaths: string[] = [];
    let writtenValue: unknown;
    let writtenText = "";

    const samplePayload: BrokerBriefPayload = {
      schema: BROKER_BRIEF_SCHEMA,
      generatedAt: 10_000,
      node: { id: "node-1", name: "dev-mac", hostName: "dev-mac.local" },
      agents: {
        totalMatched: 1,
        truncated: false,
        candidates: [
          {
            agentId: "codex-reviewer",
            displayName: "Codex Reviewer",
            handle: "codex-reviewer",
            selector: "@codex-reviewer",
            state: "active",
            routable: true,
            harness: "codex",
            model: "gpt-6.3-astra",
            workspace: "scout",
            node: "node-1",
          },
        ],
      },
      sessions: {
        nodeId: "node-1",
        scannedAt: 9_900,
        totalMatched: 1,
        truncated: false,
        sessions: [
          {
            nodeId: "node-1",
            harness: "claude",
            nativeSessionId: "nat-1",
            state: "working",
            lastActivityAt: 9_850,
            ageSeconds: 2,
            repoName: "scout",
            branch: "main",
            changedFileCount: 2,
            hasBlocker: false,
            linkedAgentIds: ["codex-reviewer"],
          },
        ],
      },
      flights: {
        ownerId: "sess-caller-1",
        ownerScope: "session",
        totalMatched: 1,
        truncated: false,
        flights: [
          {
            id: "flt-1",
            invocationId: "inv-1",
            requesterId: "operator",
            targetAgentId: "codex-reviewer",
            state: "running",
            startedAt: 9_500,
            completedAt: null,
            labels: [],
            waitingOnKind: null,
          },
        ],
      },
      quotas: {
        availability: "unknown",
        windows: [],
        truncated: false,
      },
      coverage: {
        status: "complete",
        budgetMs: 900,
        elapsedMs: 12,
        sections: { node: "ok", agents: "ok", sessions: "ok", flights: "ok", quotas: "ok" },
        timedOut: [],
      },
    };

    const context: ScoutCommandContext = {
      cwd: "/tmp/scout",
      env: { OPENSCOUT_SESSION_ID: "sess-caller-1", OPENSCOUT_AGENT: "operator" },
      json: false,
      output: {
        writeText: (text: string) => { writtenText = text; },
        writeValue: <T>(value: T, render: (v: T) => string) => {
          writtenValue = value;
          writtenText = render(value);
        },
      },
      stderr: () => {},
    } as unknown as ScoutCommandContext;

    await runBriefCommand(
      context,
      ["--budget-ms", "900", "--limit", "6", "--active"],
      {
        resolveBrokerUrl: () => "http://127.0.0.1:43110",
        fetchBrief: async (_url, path) => {
          requestedPaths.push(path);
          return samplePayload;
        },
      },
    );

    expect(requestedPaths).toHaveLength(1);
    const parsedUrl = new URL(`http://local${requestedPaths[0]!}`);
    expect(parsedUrl.pathname).toBe("/v1/brief");
    expect(parsedUrl.searchParams.get("budgetMs")).toBe("900");
    expect(parsedUrl.searchParams.get("agentLimit")).toBe("6");
    expect(parsedUrl.searchParams.get("activeOnly")).toBe("1");
    expect(parsedUrl.searchParams.get("requesterSessionId")).toBe("sess-caller-1");

    expect((writtenValue as { schema: string; next?: unknown }).schema).toBe(BROKER_BRIEF_SCHEMA);
    expect((writtenValue as { next?: unknown }).next).toBeUndefined();
    expect(writtenText).toContain("Scout Brief · dev-mac · complete in 12ms");
    expect(writtenText).toContain("@codex-reviewer");
    expect(writtenText).toContain("flt-1 · running -> codex-reviewer");
    expect(renderScoutBriefText(samplePayload)).toContain("Sessions (1/1):");
  });

  test("renders flight waitingOnKind, labels, agent models, and inline disambiguators for shared handles", () => {
    const rendered = renderScoutBriefText({
      schema: BROKER_BRIEF_SCHEMA,
      generatedAt: 10_000,
      node: { id: "node-1", name: "dev-mac", hostName: "dev-mac.local" },
      agents: {
        totalMatched: 3,
        truncated: false,
        candidates: [
          {
            agentId: "auditor.alpha.ab",
            displayName: "Auditor Alpha",
            handle: "auditor",
            selector: "@auditor",
            state: "idle",
            routable: true,
            harness: "codex",
            model: "gpt-6.3-astra",
            workspace: "sandbox-app",
            node: "node-1",
          },
          {
            agentId: "auditor.beta.ab",
            displayName: "Auditor Beta",
            handle: "auditor",
            selector: "@auditor",
            state: "idle",
            routable: true,
            harness: "claude",
            model: "sonnet-4-6",
            workspace: "sandbox-app",
            node: "node-1",
          },
          {
            agentId: "solo.ab",
            displayName: "Solo",
            handle: "solo",
            selector: "@solo",
            state: "active",
            routable: true,
            harness: "codex",
            model: "gpt-6.3-astra",
            workspace: "sandbox-app",
            node: "node-1",
          },
        ],
      },
      sessions: { nodeId: "node-1", scannedAt: 9_900, totalMatched: 0, truncated: false, sessions: [] },
      flights: {
        ownerId: "sess-1",
        ownerScope: "session",
        totalMatched: 1,
        truncated: false,
        flights: [
          {
            id: "flt-wait-1",
            invocationId: "inv-wait-1",
            requesterId: "caller-a",
            targetAgentId: "solo.ab",
            state: "waiting",
            startedAt: 9_000,
            completedAt: null,
            labels: ["ab-own", "review"],
            waitingOnKind: "review",
          },
        ],
      },
      quotas: { availability: "unknown", windows: [], truncated: false },
      coverage: {
        status: "complete",
        budgetMs: 1_500,
        elapsedMs: 8,
        sections: { node: "ok", agents: "ok", sessions: "ok", flights: "ok", quotas: "ok" },
        timedOut: [],
      },
    });
    expect(rendered).toContain("@auditor [auditor.alpha.ab] (idle · codex · gpt-6.3-astra · sandbox-app)");
    expect(rendered).toContain("@auditor [auditor.beta.ab] (idle · claude · sonnet-4-6 · sandbox-app)");
    expect(rendered).toContain("@solo (active · codex · gpt-6.3-astra · sandbox-app)");
    expect(rendered).not.toContain("@solo [solo.ab]");
    expect(rendered).toContain("flt-wait-1 · waiting -> solo.ab [ab-own, review] (waiting: review)");
  });

  test("normalizes legacy unscoped flights coverage and excludes Herdr agent contexts from TTY fallback", async () => {
    const requestedPaths: string[] = [];
    let writtenValue: any = null;
    let writtenText = "";

    const legacyUnscopedPayload: BrokerBriefPayload = {
      schema: BROKER_BRIEF_SCHEMA,
      generatedAt: 10_000,
      node: { id: "node-1", name: "dev-mac", hostName: "dev-mac.local" },
      agents: { totalMatched: 0, truncated: false, candidates: [] },
      sessions: { nodeId: "node-1", scannedAt: 9_900, totalMatched: 0, truncated: false, sessions: [] },
      flights: { ownerId: null, ownerScope: "unavailable", totalMatched: 0, truncated: false, flights: [] },
      quotas: { availability: "unknown", windows: [], truncated: false },
      coverage: {
        status: "complete",
        budgetMs: 1_500,
        elapsedMs: 5,
        sections: { node: "ok", agents: "ok", sessions: "ok", flights: "ok", quotas: "ok" },
        timedOut: [],
      },
    };

    const prevStdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    try {
      const herdrContext = {
        cwd: "/tmp/scout",
        env: { HERDR_AGENT_NAME: "builder" },
        json: false,
        output: {
          writeText: (text: string) => { writtenText = text; },
          writeValue: <T>(value: T, render: (v: T) => string) => {
            writtenValue = value;
            writtenText = render(value);
          },
        },
        stderr: () => {},
      } as unknown as ScoutCommandContext;

      await runBriefCommand(herdrContext, [], {
        resolveBrokerUrl: () => "http://127.0.0.1:43110",
        fetchBrief: async (_url, path) => {
          requestedPaths.push(path);
          return legacyUnscopedPayload;
        },
      });

      const partialHerdrContext = {
        ...herdrContext,
        env: { HERDR_ENV: "1", HERDR_PANE_ID: "pane-1" },
      } as unknown as ScoutCommandContext;
      await runBriefCommand(partialHerdrContext, [], {
        resolveBrokerUrl: () => "http://127.0.0.1:43110",
        fetchBrief: async (_url, path) => {
          requestedPaths.push(path);
          return legacyUnscopedPayload;
        },
      });
    } finally {
      if (prevStdinTty) Object.defineProperty(process.stdin, "isTTY", prevStdinTty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }

    for (const reqPath of requestedPaths) {
      const parsedUrl = new URL(`http://local${reqPath}`);
      expect(parsedUrl.searchParams.get("requesterId")).toBeNull();
      expect(parsedUrl.searchParams.get("requesterSessionId")).toBeNull();
    }
    expect(writtenValue.coverage.sections.flights).toBe("unscoped");
    expect(writtenValue.coverage.status).toBe("partial");
    expect(writtenText).toContain("unscoped: flights");
    expect(writtenText).toContain("Flights: unscoped");
  });
});
