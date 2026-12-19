import { describe, expect, test } from "bun:test";
import {
  buildOrchestrationAskArguments,
  orchestrationRuntimeRouteKey,
  renderOrchestrationAskCommand,
  type OrchestrationRuntimeRoute,
} from "@openscout/protocol";

import {
  parseAskCommandOptions,
  parseCardCreateCommandOptions,
  parseChannelCommandOptions,
  parseDoctorCommandOptions,
  parseInboxCommandOptions,
  parseImplicitAskCommandOptions,
  parseLatestCommandOptions,
  parseSendCommandOptions,
  parseWatchCommandOptions,
} from "./options.ts";

describe("parseDoctorCommandOptions", () => {
  test("parses context, json, detail, and repair flags and requires --fix before --yes", () => {
    expect(
      parseDoctorCommandOptions(["--context-root", "/tmp/repo", "--json", "--detail", "--fix", "--yes"], "/tmp/workspace"),
    ).toMatchObject({ currentDirectory: "/tmp/repo", json: true, detail: true, fix: true, yes: true });

    expect(parseDoctorCommandOptions(["--capabilities", "--json"], ".")).toMatchObject({ capabilities: true, json: true });
    expect(() => parseDoctorCommandOptions(["--capabilities", "--fix"], ".")).toThrow("read-only");
    expect(() => parseDoctorCommandOptions(["--yes"], "/tmp/workspace")).toThrow("--yes requires --fix");
  });
});

describe("parseSendCommandOptions", () => {
  test("parses plain, tracked, composer-route, wake, ref, and message-file targets", () => {
    const validCases: Array<[string[], Record<string, unknown>]> = [
      [["--to", "hudson", "branch", "pushed"], { tracked: false, targetLabel: "hudson", message: "branch pushed" }],
      [["--tracked", "--to", "hudson", "--no-notifs", "run", "the", "sweep"], { tracked: true, noNotifs: true, wait: false, message: "run the sweep" }],
      [["--to", "hudson", "--tracked", "--wait", "--timeout", "300", "current", "blocker?"], { wait: true, timeoutSeconds: 300, message: "current blocker?" }],
      [["--context-root", "/tmp/repo", "--message-file", "status.md"], { message: "", messageFile: "/tmp/repo/status.md", currentDirectory: "/tmp/repo" }],
      [["--to", "hudson", "literal", "@codex", "stays", "text"], { targetLabel: "hudson", message: "literal @codex stays text" }],
      [["--ref", "7f3a9c21", "follow", "up"], { targetLabel: "ref:7f3a9c21", targetRef: "7f3a9c21", message: "follow up" }],
      [[">>", "hudson", "status", "is", "green"], { targetLabel: "hudson", message: "status is green" }],
      [[">>", "⌖mw-talkie", "status", "is", "green"], { targetLabel: "target:mw-talkie", message: "status is green" }],
      [[">>", "channel:ops", "status", "is", "green"], { channel: "ops", message: "status is green" }],
      [["--to", "hudson", "--wake", "please", "continue"], { targetLabel: "hudson", wake: true, message: "please continue" }],
    ];

    for (const [args, expected] of validCases) {
      expect(parseSendCommandOptions(args, "/tmp/workspace")).toMatchObject(expected);
    }
  });

  test("rejects invalid tracking combinations, repeated destinations, and mixed inline/file bodies", () => {
    const invalidCases: Array<[string[], string | RegExp]> = [
      [["--to", "hudson", "--no-notifs", "hello"], /add --tracked/],
      [["--to", "hudson", "--wait", "hello"], /add --tracked/],
      [["--to", "hudson", "--tracked", "--timeout", "300", "hello"], "--timeout requires --wait"],
      [["--to", "hudson", "--tracked", "--wait", "--timeout", "0", "hello"], "--timeout must be a positive number of seconds"],
      [["--to", "hudson", "--tracked", "--wait", "--no-notifs", "hello"], /mutually exclusive/],
      [["--to", "a", "--to", "b", "review"], /exactly one destination/],
      [["--to", "a", "--ref", "7f3a9c21", "review"], /exactly one destination/],
      [["--ref", "7f3a9c21", "--ref", "8e2b1d10", "review"], /exactly one destination/],
      [["--message-file", "status.md", "@hudson", "ready"], "provide either an inline message or --message-file/--body-file"],
    ];

    for (const [args, pattern] of invalidCases) {
      expect(() => parseSendCommandOptions(args, "/tmp/workspace")).toThrow(pattern);
    }
  });
});

describe("parseAskCommandOptions", () => {
  test("a Radar UUID and its explicit session route deduplicate before fan-out and avoid a new session", () => {
    const id = "019251b8-10cf-7abc-a123-000000000001";
    const parsed = parseAskCommandOptions(["--to", id, "--to", `session:${id}`, "--harness", "codex", "hello"], "/tmp");
    expect(parsed.targetLabel).toBe(`session:${id}`);
    expect(new Set(parsed.targets).size).toBe(1);
    expect(parsed.session).toBeUndefined();
    const mixed = parseAskCommandOptions(["--to", "agent:worker", "--to", id, "--harness", "codex", "hello"], "/tmp");
    expect(mixed.session).toBeUndefined();
  });

  test("parses remote --on/--host routes and rejects missing --project or mixed targets", () => {
    expect(
      parseAskCommandOptions(
        ["--on", "archie", "--project", "~/renders/arsenal-x", "--runtime", "codex/gpt-6-astra/high", "build the arsenal"],
        "/Users/you/dev/openscout",
      ),
    ).toMatchObject({
      onHost: "archie",
      projectPath: "~/renders/arsenal-x",
      harness: "codex",
      model: "gpt-6-astra",
      reasoningEffort: "high",
      session: "new",
      message: "build the arsenal",
    });
    expect(parseAskCommandOptions(["--host=archie", "--project", "/srv/x", "go"], "/tmp").onHost).toBe("archie");
    expect(() => parseAskCommandOptions(["--on", "archie", "go"], "/tmp")).toThrow("--on archie needs --project <path on archie>");
    expect(() => parseAskCommandOptions(["--on", "archie", "--project", "/srv/x", "--to", "@talkie", "go"], "/tmp")).toThrow("drop --to/--ref");
    expect(
      parseAskCommandOptions(["--on", "archie", "--project", "demo-repo", "--profile", "opus", "review"], "/tmp/work"),
    ).toMatchObject({
      onHost: "archie",
      projectPath: "demo-repo",
      runtimeProfile: "opus",
      session: "new",
      message: "review",
    });
    expect(
      parseAskCommandOptions(["--on", "archie", "--to", "opus", "review"], "/tmp/work"),
    ).toMatchObject({
      onHost: "archie",
      projectPath: "/tmp/work",
      runtimeProfile: "opus",
      session: "new",
      message: "review",
    });
  });

  test("round-trips orchestration advisor routes through supported ask flags", () => {
    const routes: OrchestrationRuntimeRoute[] = [
      { providerId: "claude", harness: "claude", model: "claude-fable-5", effort: "max", profile: "Fable" },
      { providerId: "codex", harness: "codex", model: "gpt-5.6-sol", effort: "xhigh", profile: null },
      { providerId: "opencode", harness: "opencode", model: "opencode-go/glm-5.2", effort: null, profile: "OpenCode" },
    ];

    const parsed = routes.map((route) => parseAskCommandOptions(buildOrchestrationAskArguments(route, "review this"), "/tmp/openscout"));
    expect(parsed[0]).toMatchObject({ runtimeProfile: "fable", reasoningEffort: "max", message: "review this" });
    expect(parsed[1]).toMatchObject({ harness: "codex", model: "gpt-5.6-sol", reasoningEffort: "xhigh", message: "review this" });
    expect(parsed[2]).toMatchObject({ harness: "opencode", model: "opencode-go/glm-5.2", message: "review this" });
    expect(renderOrchestrationAskCommand(routes[0]!)).toBe("scout ask --profile Fable --effort max '<request>'");
    expect(renderOrchestrationAskCommand(routes[2]!)).toBe("scout ask --harness opencode --model opencode-go/glm-5.2 '<request>'");
    expect(new Set(routes.map(orchestrationRuntimeRouteKey)).size).toBe(routes.length);

    const openCodeVariants = ["glm-5.2", "minimax-m3", "deepseek-v4-pro"].map((model) => ({
      providerId: "opencode",
      harness: "opencode",
      model: `opencode-go/${model}`,
      effort: null,
      profile: "OpenCode",
    } satisfies OrchestrationRuntimeRoute));
    expect(new Set(openCodeVariants.map(orchestrationRuntimeRouteKey)).size).toBe(3);
  });

  test("parses profiles, --to targets, refs, project/harness launches, runtime specs, labels, and prompt files", () => {
    const validCases: Array<[string[], string, Record<string, unknown>]> = [
      [["--to", "Fable", "review", "this"], "/tmp/workspace", { targetLabel: undefined, runtimeProfile: "fable", message: "review this" }],
      [["--to", "@Opus", "--project", "../talkie", "review"], "/tmp/workspace", { targetLabel: undefined, runtimeProfile: "opus", projectPath: "/tmp/talkie", message: "review" }],
      [["--to", "fable.copy", "review", "this"], "/tmp/workspace", { targetLabel: "fable.copy", runtimeProfile: undefined, message: "review this" }],
      [["--to", "composer-review", "fix", "the", "tests"], "/tmp/workspace", { targetLabel: "composer-review", message: "fix the tests" }],
      [["--to", "session:codex:native-thread-123", "continue", "there"], "/tmp/workspace", { targetLabel: "session:codex:native-thread-123", message: "continue there" }],
      [["--profile", "Fable", "review", "this"], "/tmp/workspace", { runtimeProfile: "fable", projectPath: undefined, session: undefined, message: "review this" }],
      [["--profile", "Opus", "--effort", "high", "fix", "the", "tests"], "/tmp/workspace", { runtimeProfile: "opus", reasoningEffort: "high", targetLabel: undefined, message: "fix the tests" }],
      [["--profile", "Carbon", "--effort", "high", "audit", "tests"], "/tmp/workspace", { runtimeProfile: "carbon", reasoningEffort: "high", message: "audit tests" }],
      [["--profile", "Neon", "--effort", "xhigh", "audit", "tests"], "/tmp/workspace", { runtimeProfile: "neon", reasoningEffort: "xhigh", message: "audit tests" }],
      [["--effort", "high", "--profile", "Opus", "review", "this"], "/tmp/workspace", { runtimeProfile: "opus", reasoningEffort: "high" }],
      [["--reasoning-effort=xhigh", "--profile", "Fable", "review", "this"], "/tmp/workspace", { runtimeProfile: "fable", reasoningEffort: "xhigh" }],
      [["--profile", "Grok", "--effort", "high", "review", "this"], "/tmp/workspace", { runtimeProfile: "grok", reasoningEffort: "high" }],
      // A user profile (execute profiles.add) passes through; the runtime knows the list.
      [["--profile", "Review Bot", "check", "this"], "/tmp/workspace", { runtimeProfile: "review-bot", message: "check this" }],
      [["--profile", "Fable", "--prompt-file=review.md"], "/tmp/workspace", { runtimeProfile: "fable", message: "", promptFile: "/tmp/workspace/review.md" }],
      [["--to", "composer-review", "--prompt-file=fix.md"], "/tmp/workspace", { targetLabel: "composer-review", message: "", promptFile: "/tmp/workspace/fix.md" }],
      [["--to", "hudson", "--body-file", "/tmp/handoff.md"], "/tmp/workspace", { promptFile: "/tmp/handoff.md" }],
      [["--ref=7f3a9c21", "continue"], "/tmp/workspace", { task: { ref: "7f3a9c21" }, targetLabel: undefined, targetRef: "7f3a9c21", message: "continue" }],
      [["--project", "../talkie", "compare", "auth"], "/tmp/workspace", { projectPath: "/tmp/talkie", targetLabel: undefined, message: "compare auth" }],
      [["--harness", "codex", "review", "this"], "/tmp/workspace", { projectPath: "/tmp/workspace", targetLabel: undefined, harness: "codex", session: "new", message: "review this" }],
      [["--new", "--harness", "codex", "review", "this"], "/tmp/workspace", { projectPath: "/tmp/workspace", session: "new" }],
      [["--project", "../talkie", "--harness", "codex", "--model", "gpt-5.6-sol", "--effort", "xhigh", "review"], "/tmp/openscout", { projectPath: "/tmp/talkie", harness: "codex", model: "gpt-5.6-sol", reasoningEffort: "xhigh", session: "new" }],
      [["--runtime", "codex/gpt-5.6-sol/xhigh", "review", "the", "diff"], "/tmp/openscout", { projectPath: "/tmp/openscout", runtimeLiteral: "codex/gpt-5.6-sol/xhigh", harness: "codex", model: "gpt-5.6-sol", reasoningEffort: "xhigh", message: "review the diff", session: "new" }],
      [["--runtime", "antigravity-acp/gemini-4-neon/xhigh", "--harness", "agy", "review"], "/repo", { harness: "antigravity", model: "gemini-4-neon", reasoningEffort: "xhigh" }],
      [["--profile", "fable", "--model", "claude-opus-5", "--effort", "max", "review"], "/tmp/openscout", { runtimeProfile: "fable", model: "claude-opus-5", reasoningEffort: "max" }],
      [["--project", "../talkie", "--profile", "fable", "review"], "/tmp/openscout", { projectPath: "/tmp/talkie", runtimeProfile: "fable", message: "review" }],
      [["--project", "../talkie", "--runtime", "codex/gpt-5.6-sol/xhigh", "review"], "/tmp/openscout", { projectPath: "/tmp/talkie", runtimeLiteral: "codex/gpt-5.6-sol/xhigh", harness: "codex", model: "gpt-5.6-sol", reasoningEffort: "xhigh" }],
      [["--runtime", "codex/gpt-published-next/ultra", "review"], "/repo", { harness: "codex", model: "gpt-published-next", reasoningEffort: "ultra", message: "review", session: "new" }],
      [["--runtime", "codex/gpt-published-next/max", "review"], "/repo", { harness: "codex", model: "gpt-published-next", reasoningEffort: "max", message: "review", session: "new" }],
      [["--to", "hudson", "--label", "release:0.2.66", "--labels=goal:hook,release:0.2.66", "review"], "/tmp/workspace", { labels: ["release:0.2.66", "goal:hook"] }],
      [["--to", "worker", "--skill=review", "Check notes."], "/repo", { task: { skill: "review" }, message: "Check notes." }],
    ];

    for (const [args, cwd, expected] of validCases) {
      const parsed = parseAskCommandOptions(args, cwd) as unknown as Record<string, unknown>;
      const definedExpected: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(expected)) {
        if (value === undefined) {
          expect(parsed[key]).toBeUndefined();
        } else {
          definedExpected[key] = value;
        }
      }
      expect(parsed).toMatchObject(definedExpected);
    }

    for (const ref of ["ref:1-ti4i2u", "1-ti4i2u", "flt-example"]) {
      expect(parseAskCommandOptions(["--continue", ref, "next"], "/tmp/workspace").task?.continue).toBe(ref.replace(/^ref:/, ""));
    }
  });

  test("parses placement, explicit completion/relations, callbacks, and --role precedence flags", () => {
    expect(parseAskCommandOptions(["--harness", "codex", "--foreground", "review", "this"], "/tmp/workspace"))
      .toMatchObject({ placement: "foreground", session: "new" });
    expect(parseAskCommandOptions(["--harness", "codex", "--foreground", "review", "this"], "/tmp/workspace").replyMode ?? "notify")
      .toBe("notify");
    expect(parseAskCommandOptions(["--harness", "codex", "--placement", "attached", "review"], "/tmp/workspace").placement)
      .toBe("attached");
    expect(parseAskCommandOptions(["--to", "reviewer", "--sandbox", "linux-clean", "run tests"], "/tmp/workspace").sandbox)
      .toEqual({ profile: "linux-clean" });
    expect(parseAskCommandOptions(["--to", "reviewer", "--sandbox=none", "run local"], "/tmp/workspace").sandbox)
      .toEqual({ profile: "none" });
    expect(parseAskCommandOptions(["--to", "reviewer", "--sandbox", "linux-clean", "--placement", "sandboxed", "run tests"], "/tmp/workspace").placement)
      .toBe("sandboxed");
    expect(() => parseAskCommandOptions(["--to", "reviewer", "--sandbox", "linux-clean", "--sandbox", "other", "bad"], "/tmp/workspace"))
      .toThrow("conflicting sandbox profile");
    expect(() => parseAskCommandOptions(["--to", "reviewer", "--sandbox", "../escape", "bad"], "/tmp/workspace"))
      .toThrow("invalid sandbox profile");
    expect(() => parseAskCommandOptions(["--to", "reviewer", "--sandbox", "linux-clean", "--placement", "foreground", "bad"], "/tmp/workspace"))
      .toThrow("cannot be combined with --placement foreground");
    expect(parseAskCommandOptions(["--to", "reviewer", "--execution-mode", "workload", "review PR"], "/tmp/workspace"))
      .toMatchObject({ executionMode: "workload" });
    expect(parseAskCommandOptions(["--to", "reviewer", "--workload", "hook:pr-review", "review PR"], "/tmp/workspace"))
      .toMatchObject({ executionMode: "workload", workload: "hook:pr-review" });
    expect(() => parseAskCommandOptions(["--to", "reviewer", "--execution-mode", "work", "--workload", "hook:pr-review", "bad"], "/tmp/workspace"))
      .toThrow("cannot be combined with --workload");
    expect(() => parseAskCommandOptions(["--to", "reviewer", "--workload", "../escape", "bad"], "/tmp/workspace"))
      .toThrow("invalid workload slug");
    expect(() => parseAskCommandOptions(["--to", "reviewer", "--execution-mode", "assisted", "bad"], "/tmp/workspace"))
      .toThrow("invalid execution mode");
    expect(() => parseAskCommandOptions(["--ref=7f3a9c21", "--workload", "hook:review", "next"], "/tmp/workspace"))
      .toThrow("--ref/--fyi cannot be combined with --execution-mode, --workload, or --sandbox");
    expect(() => parseAskCommandOptions(["--channel", "shared", "--fyi", "--execution-mode", "workload", "note"], "/tmp/workspace"))
      .toThrow("--ref/--fyi cannot be combined with --execution-mode, --workload, or --sandbox");

    expect(parseAskCommandOptions([
      "--to", "id:reviewer", "--completion", "explicit", "--join-to", "flight-parent",
      "--request-id", "child-command", "Review this",
    ], "/tmp")).toMatchObject({
      completion: { mode: "explicit" },
      relation: { kind: "joined", parentFlightId: "flight-parent" },
      requestId: "child-command",
      targetLabel: "id:reviewer",
      message: "Review this",
    });
    expect(parseAskCommandOptions(["--to", "session:worker", "--continue-for=parent", "Continue"], "/tmp"))
      .toMatchObject({ relation: { kind: "continuation", parentFlightId: "parent" }, message: "Continue" });

    const withCallback = parseAskCommandOptions(["--to", "researcher", "--callback", "open-page.js", "Write the study"], "/tmp/work");
    expect(withCallback).toMatchObject({ callbackFile: "/tmp/work/open-page.js", targetLabel: "researcher", message: "Write the study" });
    expect(withCallback.task).not.toHaveProperty("callback");
    expect(parseAskCommandOptions(["--project", ".", "--callback=/hooks/open-page.js", "Run the suite"], "/tmp"))
      .toMatchObject({ callbackFile: "/hooks/open-page.js", message: "Run the suite" });

    expect(parseAskCommandOptions(["--role", "worker", "run the tests"], "/tmp/repo"))
      .toMatchObject({ role: "worker", projectPath: "/tmp/repo", session: "new", message: "run the tests" });
    expect(parseAskCommandOptions(["--role", "worker", "--runtime", "antigravity/gemini-fixture", "run the tests"], "/tmp/repo"))
      .toMatchObject({ role: "worker", runtimeLiteral: "antigravity/gemini-fixture", harness: "antigravity", model: "gemini-fixture", message: "run the tests" });
    expect(parseAskCommandOptions(["--role", "worker", "--to", "reviewer", "check this"], "/tmp/repo"))
      .toMatchObject({ role: "worker", targetLabel: "reviewer", message: "check this" });
  });

  test("rejects invalid routes, flags, placements, completions, callbacks, and positional recipients", () => {
    const invalidCases: Array<[string[], string, string | RegExp]> = [
      [["--to", "worker", "--skill", "a", "--skill", "b", "Check."], "/repo", "only once"],
      [["Opus", "with", "xhigh", "effort", "to", "review", "this"], "/tmp/workspace", "exactly one routing mode"],
      [["--profile", "Kimi", "--effort", "medium", "review", "this"], "/tmp/workspace", "kimi runtime profile does not support reasoning effort through its ACP transport"],
      [["--harness", "codex", "--placement", "visible", "review"], "/tmp/workspace", "invalid placement: visible"],
      [["--harness", "codex", "--foreground", "--placement", "attached", "review"], "/tmp/workspace", "conflicting placement"],
      [["--harness", "codex", "--foreground", "--placement", "background", "review"], "/tmp/workspace", "conflicting placement"],
      [["--runtime", "codex/gpt-5.6-sol/xhigh", "--model", "gpt-5.6-terra", "review"], "/tmp/openscout", "conflicting runtime model"],
      [["--session", "reuse", "--harness", "codex", "review", "this"], "/tmp/workspace", "invalid session: reuse"],
      [["--to", "hudson", "--project", "../talkie", "review"], "/tmp/workspace", "exactly one routing mode"],
      [["--to", "hudson", "--prompt-file", "handoff.md", "review", "this"], "/tmp/workspace", "provide either an inline question or --prompt-file/--body-file"],
      [["--to", "hudson", "--reply-mode", "inline", "--timeout", "91", "review", "this"], "/tmp/workspace", "invalid timeout: 91 (must be between 1 and 90 seconds)"],
      [["--completion", "automatic", "hi"], "/tmp", "must be explicit"],
      [["--join-to", "one", "--continue-for", "two", "hi"], "/tmp", "mutually exclusive"],
      [["--join-to=", "hi"], "/tmp", /./],
      [["--to", "a", "--callback", "", "hi"], "/tmp", /./],
      [["--to", "a", "--callback", "a.js", "--callback", "b.js", "hi"], "/tmp", "--callback may appear only once"],
      [["--to", "a", "--callback-file", "a.js", "hi"], "/tmp", /./],
      [["--ref", "task-1", "--callback", "a.js", "hi"], "/tmp", "--callback belongs"],
      [["--operator", "--callback", "a.js", "hi"], "/tmp", "--callback belongs"],
      [["--as", "sender", "@worker", "--fyi", "--image", "shot.png", "news $HOME"], "/repo", "scout ask --as sender --to worker --fyi --image shot.png 'news $HOME'"],
    ];

    for (const [args, cwd, pattern] of invalidCases) {
      expect(() => parseAskCommandOptions(args, cwd)).toThrow(pattern);
    }
  });
});

describe("parseImplicitAskCommandOptions", () => {
  test("matches the strict ask parser for explicit routes and rejects positional recipients or unknown flags", () => {
    const equivalentArgs = [
      ["--to", "worker", "review"],
      ["--operator", "--fyi", "news"],
      ["--ref", "inv-1", "context"],
      ["--continue", "inv-1", "next"],
      ["--project", ".", "--harness", "codex", "review"],
      ["--profile", "fable", "review"],
      ["--runtime", "codex/gpt-5.6-sol/xhigh", "review"],
    ];
    for (const args of equivalentArgs) {
      expect(parseImplicitAskCommandOptions(args, "/tmp/workspace")).toEqual(parseAskCommandOptions(args, "/tmp/workspace"));
    }

    expect(() => parseImplicitAskCommandOptions(["@worker", "--fyi", "news"], "/tmp/workspace")).toThrow("scout ask --to worker --fyi news");
    expect(parseImplicitAskCommandOptions(["--to", "worker", "hey @other review this"], "/tmp/workspace"))
      .toMatchObject({ targetLabel: "worker", message: "hey @other review this" });
    for (const args of [["hey", "@worker", "review"], [">>", "worker", "review"], ["Opus", "to", "review"]]) {
      expect(() => parseImplicitAskCommandOptions(args, "/tmp/workspace")).toThrow("exactly one routing mode");
    }
    expect(() => parseImplicitAskCommandOptions(["--to", "worker", "--message-file", "brief.md"], "/tmp/workspace")).toThrow("unknown flag");
    expect(parseImplicitAskCommandOptions(["--to", "worker", "--notify", "review"], "/tmp/workspace").task).toMatchObject({ notify: true });
  });
});

describe("other CLI command option parsers", () => {
  test("parseLatestCommandOptions and parseWatchCommandOptions parse filters and reject channel+conversation", () => {
    expect(parseLatestCommandOptions(["--channel", "homepage-polish", "--messages", "--limit", "1"], "/tmp/workspace"))
      .toMatchObject({ channel: "homepage-polish", messages: true, limit: 1 });
    expect(() => parseLatestCommandOptions(["--channel", "ops", "--conversation", "channel.ops"], "/tmp/workspace"))
      .toThrow("provide either --channel or --conversation, not both");

    const before = Date.now();
    const watchChannel = parseWatchCommandOptions(["--channel", "homepage-polish", "--since", "1h", "--limit", "20", "--once"], "/tmp/workspace");
    expect(watchChannel).toMatchObject({ channel: "homepage-polish", limit: 20, once: true });
    expect(watchChannel.since ?? 0).toBeGreaterThanOrEqual(before - 3_600_000 - 1_000);
    expect(watchChannel.since ?? 0).toBeLessThanOrEqual(Date.now() - 3_600_000 + 1_000);

    expect(parseWatchCommandOptions(["--conversation", "dm.operator.hudson", "--since", "1700000000", "--limit", "20", "--once"], "/tmp/workspace"))
      .toMatchObject({ conversationId: "dm.operator.hudson", limit: 20, once: true, since: 1_700_000_000_000 });
    expect(() => parseWatchCommandOptions(["--channel", "ops", "--conversation", "dm.operator.hudson"], "/tmp/workspace"))
      .toThrow("provide either --channel or --conversation, not both");
  });

  test("parseInboxCommandOptions, parseChannelCommandOptions, and parseCardCreateCommandOptions enforce mode contracts", () => {
    const before = Date.now();
    const inferredInbox = parseInboxCommandOptions(["--latest", "5", "--since", "30m"], "/tmp/workspace");
    expect(inferredInbox).toMatchObject({ agentName: null, latest: 5 });
    expect(inferredInbox.since ?? 0).toBeGreaterThanOrEqual(before - 1_800_000 - 1_000);
    expect(inferredInbox.since ?? 0).toBeLessThanOrEqual(Date.now() - 1_800_000 + 1_000);
    expect(parseInboxCommandOptions(["--as", "hudson-site.main.mini", "--limit", "3"], "/tmp/workspace"))
      .toMatchObject({ agentName: "hudson-site.main.mini", latest: 3 });

    expect(parseChannelCommandOptions(["--latest", "10"], "/tmp/workspace")).toMatchObject({ latest: 10, channel: undefined, markRead: false });
    expect(parseChannelCommandOptions(["homepage-polish", "--latest=3"], "/tmp/workspace")).toMatchObject({ channel: "homepage-polish", latest: 3, markRead: false });
    expect(parseChannelCommandOptions(["triage", "--mark-read"], "/tmp/workspace")).toMatchObject({ channel: "triage", latest: undefined, markRead: true });
    expect(parseChannelCommandOptions(["shared", "--clear"], "/tmp/workspace")).toMatchObject({ channel: "shared", markRead: true });
    expect(() => parseChannelCommandOptions(["triage", "--latest=3", "--mark-read"], "/tmp/workspace"))
      .toThrow("provide either --latest or --mark-read, not both");
    expect(() => parseChannelCommandOptions(["homepage-polish"], "/tmp/workspace"))
      .toThrow("channel name is only valid with --latest or --mark-read");

    expect(parseCardCreateCommandOptions(
      ["--name", "shellfix", "--harness", "pi", "--provider", "minimax", "--model", "MiniMax-M3", "--reasoning-effort", "xhigh", "/tmp/worktree"],
      "/tmp/workspace",
    )).toMatchObject({
      agentName: "shellfix",
      harness: "pi",
      provider: "minimax",
      model: "MiniMax-M3",
      reasoningEffort: "xhigh",
      projectPath: "/tmp/worktree",
    });
  });
});

test("remote URL asks reject conflicting routes and report ignored flags together", () => {
  const url = "https://example.org/task";
  for (const flags of [
    ["--harness", "codex"], ["--operator"], ["--project", "."], ["--on", "peer"],
    ["--ref", "abc"], ["--continue", "abc"], ["--to", "local"], ["--channel", "team", "--fyi"],
    ["--callback", "script"], ["--decision", "card"], ["--timeout", "30"],
  ]) {
    expect(() => parseAskCommandOptions([...flags, url, "explain"], process.cwd())).toThrow(/Remote A2A/);
  }
  expect(() => parseAskCommandOptions([url, "explain", "--notify", "--label=x", "--image", "pic"], process.cwd()))
    .toThrow(/--notify, --label, --image/);
  expect(() => parseAskCommandOptions(["--to", url, "--to", "local", "hi"], process.cwd())).toThrow(/local target/);
  expect(() => parseAskCommandOptions([url, "--reply-mode", "inline", "--timeout", "91", "hi"], process.cwd())).toThrow(/90/);
});

test("ask --steer pairs with --ref and rejects invalid combinations", () => {
  const parsed = parseAskCommandOptions(["--ref", "flt-123", "--steer", "Focus on parser tests"], "/tmp/workspace");
  expect(parsed.task).toMatchObject({ version: 1, ref: "flt-123", steer: true });
  expect(parsed.message).toBe("Focus on parser tests");
  expect(() => parseAskCommandOptions(["--to", "worker", "--steer", "Focus"], "/tmp/workspace"))
    .toThrow("--steer requires --ref");
  expect(() => parseAskCommandOptions(["--ref", "flt-123", "--steer", "--cancel", "Stop"], "/tmp/workspace"))
    .toThrow("--steer cannot be combined with --cancel");
});
