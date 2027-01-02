import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ScoutBrokerHttpError } from "@openscout/runtime/client";
import { setCrewRole, type CrewReachabilityChecker } from "@openscout/runtime/crew";

import { createScoutCommandContext } from "../context.ts";
import { parseAskCommandOptions } from "../options.ts";
import { DEFAULT_INLINE_ASK_TIMEOUT_SECONDS } from "../../lib/core/broker/ask-inline.ts";
import { ScoutFlightWaitError } from "@openscout/runtime/client";
import { resolveCliCrewRoleForAsk } from "../../lib/core/crew.ts";
import {
  formatScoutAskReceiptError,
  formatScoutAskRoutingError,
  renderAskCommandHelp,
  renderScoutAskReceipt,
  resolveCrewRoleForAskOptions,
  runAskWithOptions,
} from "./ask.ts";
import { buildScoutAskReceipt } from "../../lib/core/broker/ask.ts";

describe("formatScoutAskReceiptError", () => {
  const sessionId = "0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000";

  test("a refused exact session prints the runtime's reason", () => {
    expect(formatScoutAskReceiptError({
      ok: false,
      state: "failed",
      ids: {},
      error: {
        code: "target_unroutable",
        message: `session ${sessionId} is already running without a verified Scout endpoint`,
        reason: "session_live_unbound",
      },
    }, `session:${sessionId}`)).toBe(
      `target session:${sessionId} is not currently routable; nothing was sent. Session ${sessionId} is already running without a verified Scout endpoint.`,
    );
  });

  test("a search hint that already carries the reason is not repeated", () => {
    const rendered = formatScoutAskReceiptError({
      ok: false,
      state: "failed",
      ids: {},
      next: { tool: "agent_search", arguments: {}, reason: "No agent matches @nobody. Find a routable target, then retry the ask." },
      error: { code: "target_unroutable", message: "no agent matches @nobody" },
    }, "@nobody");
    expect(rendered.match(/o agent matches @nobody/gu)).toHaveLength(1);
  });

  test("other errors keep their own message", () => {
    expect(formatScoutAskReceiptError({
      ok: false,
      state: "failed",
      ids: {},
      error: { code: "broker_unreachable", message: "broker is not reachable" },
    }, "@nobody")).toBe("broker is not reachable");
  });
});

describe("renderAskCommandHelp", () => {
  test("documents owned-work semantics and DM default routing", () => {
    const help = renderAskCommandHelp();

    for (const expected of ["returns on acceptance", "--to <agent>", "--project <path>", "--ref <task>",
      "--continue <task>", "--fyi", "--operator", "--default-action", "--notify", "--image",
      "--completion explicit", "--join-to <task>", "--continue-for <task>", "Unknown flags are errors",
      "scout wait <handle>", "scout reply --ref"]) expect(help).toContain(expected);
  });
});

describe("formatScoutAskRoutingError", () => {
  test("explains discovered targets with an explicit startup command", () => {
    expect(formatScoutAskRoutingError(
      {
        targetDiagnostic: {
          agentId: "talkie.arachs-mac-mini-local.master",
          state: "discovered",
          registrationKind: "discovered",
          projectRoot: "/tmp/dev/talkie",
        },
      },
      "talkie",
    )).toBe(
      'target @talkie is discovered but not online yet; nothing was sent. Start it with `scout up "/tmp/dev/talkie"` or wait for it to come online.',
    );
  });

  test("falls back to a generic undelivered message when there is no diagnostic", () => {
    expect(formatScoutAskRoutingError({}, "talkie")).toBe(
      "target @talkie is not currently routable; nothing was sent.",
    );
  });

  test("says plainly when there is no such target", () => {
    expect(formatScoutAskRoutingError(
      {
        targetDiagnostic: {
          agentId: "@mars",
          state: "unknown",
          registrationKind: null,
          projectRoot: null,
        },
      },
      "mars",
    )).toBe(
      "there is no @mars; nothing was sent.",
    );
  });

  test("calls out known but unavailable targets directly", () => {
    expect(formatScoutAskRoutingError(
      {
        targetDiagnostic: {
          agentId: "newell",
          state: "unavailable",
          detail: "Newell is currently offline with a manual wake policy, so the broker cannot bring it online without operator help.",
          wakePolicy: "manual",
          transport: "pairing_bridge",
          projectRoot: null,
        },
      },
      "newell",
    )).toContain("known but currently unavailable");
  });

  test("lists candidates when the short @name matches multiple agents", () => {
    const message = formatScoutAskRoutingError(
      {
        targetDiagnostic: {
          state: "ambiguous",
          candidates: [
            { agentId: "vox.mini.codex", label: "@vox.harness:codex" },
            { agentId: "vox.mini.claude", label: "@vox.harness:claude" },
          ],
        },
      },
      "vox",
    );
    expect(message).toContain("target @vox matches multiple agents");
    expect(message).toContain("@vox.harness:codex");
    expect(message).toContain("@vox.harness:claude");
    expect(message).toContain("Re-run with the fully qualified form");
  });

  test("preserves harness-qualified recovery for a native session collision", () => {
    const message = formatScoutAskRoutingError(
      {
        targetDiagnostic: {
          state: "ambiguous",
          candidates: [],
          detail: "session:native-shared exists in multiple harnesses (claude, codex); use session:<harness>:native-shared",
        },
      },
      "session:native-shared",
    );

    expect(message).toBe(
      "session:native-shared exists in multiple harnesses (claude, codex); use session:<harness>:native-shared Nothing was sent.",
    );
  });
});

describe("renderScoutAskReceipt", () => {
  test("makes offline queued delivery explicit in notify mode", () => {
    expect(renderScoutAskReceipt({
      replyMode: "notify",
      receipt: {
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "talkie-shell-claude",
          invocationId: "inv-1",
          flightId: "flt-1",
          conversationId: "dm.operator.talkie-shell-claude",
        },
      },
      flight: {
        id: "flt-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "talkie-shell-claude",
        state: "queued",
        summary: "Message stored for Talkie Shell Claude. Will deliver when online.",
        metadata: {
          dispatchOutcome: {
            status: "queued_until_online",
            reason: "no_runnable_endpoint",
          },
        },
      },
    })).toContain("Queued until target is online: Message stored for Talkie Shell Claude. Will deliver when online.");
  });

  test("calls out acknowledged dispatch separately from final completion", () => {
    expect(renderScoutAskReceipt({
      replyMode: "notify",
      receipt: {
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "openscout-card",
          invocationId: "inv-2",
          flightId: "flt-2",
        },
      },
      flight: {
        id: "flt-2",
        invocationId: "inv-2",
        requesterId: "operator",
        targetAgentId: "openscout-card",
        state: "running",
        summary: "Openscout Card acknowledged via spawn.",
      },
    })).toContain("Dispatch acknowledged: Openscout Card acknowledged via spawn.");
  });

  test("includes session alias pointers in ask receipts", () => {
    expect(renderScoutAskReceipt({
      replyMode: "notify",
      receipt: {
        ok: true,
        state: "queued",
        ids: {
          targetAgentId: "session-chopin-1",
          flightId: "flt-3",
          sessionAlias: "project-chopin",
          bindingRef: "abc12345",
        },
      },
      flight: {
        id: "flt-3",
        invocationId: "inv-3",
        requesterId: "operator",
        targetAgentId: "session-chopin-1",
        state: "running",
        summary: "alias project-chopin → session-chop…pin-1 (scope, codex) acknowledged via spawn.",
      },
    })).toContain("alias project-chopin");
  });
});

describe("ask receipt follow-up clarity", () => {
  const receipt = {
    ok: true, state: "queued" as const,
    ids: { targetAgentId: "project-hudson-3", invocationId: "inv-1", flightId: "flt-1", bindingRef: "abc12345" },
  };

  test("shares a work ticket separately from the completion wait command", () => {
    const text = renderScoutAskReceipt({ replyMode: "notify", receipt, links: {
      work: "http://scout.test/work/work-1", follow: "http://scout.test/work/work-1",
      tail: "http://scout.test/follow?view=tail&flightId=flt-1", session: null, agent: null,
    } });
    expect(text).toContain("Follow the task: http://scout.test/work/work-1");
    expect(text).toContain("scout wait ref:abc12345 --timeout 600");
    expect(text).not.toContain("view=tail");
  });

  test("notify shows destination, selected harness, and one wait command using the short ref", () => {
    const text = renderScoutAskReceipt({ replyMode: "notify", receipt: {
      ...receipt,
      executionResolution: {
        schemaVersion: "openscout.execution-resolution.v1",
        harness: { requested: "codex", resolved: "codex", drift: "unknown" },
        model: { drift: "unknown" }, reasoningEffort: { drift: "unknown" },
      },
    } });
    expect(text).toContain("Routed to project-hudson-3 · harness codex (selected) · ref:abc12345");
    expect(text).toContain("Scout will surface the completion when it arrives.");
    expect(text).toContain("Follow: scout wait ref:abc12345 --timeout 600");
    expect(text.match(/scout wait/g)).toHaveLength(1);
  });

  test("requested-only harness is not presented as confirmed execution", () => {
    const text = renderScoutAskReceipt({ replyMode: "notify", receipt: {
      ...receipt,
      executionResolution: {
        schemaVersion: "openscout.execution-resolution.v1",
        harness: { requested: "codex", drift: "unknown" },
        model: { drift: "unknown" }, reasoningEffort: { drift: "unknown" },
      },
    } });
    expect(text).toContain("harness codex (requested; unconfirmed)");
  });

  test("observed mismatch remains visible", () => {
    const text = renderScoutAskReceipt({ replyMode: "notify", receipt: {
      ...receipt,
      executionResolution: {
        schemaVersion: "openscout.execution-resolution.v1",
        harness: { requested: "codex", resolved: "codex", observed: "claude", drift: "mismatch" },
        model: { drift: "unknown" }, reasoningEffort: { drift: "unknown" },
      },
    } });
    expect(text).toContain("harness claude (observed; requested codex)");
  });

  test("dispatch metadata supplies harness when the receipt has no resolution", () => {
    const text = renderScoutAskReceipt({ replyMode: "notify", receipt, flight: {
      id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "project-hudson-3", state: "running",
      metadata: { dispatchAck: { sessionId: "session-1", acknowledgedAt: 1, harness: "codex" } },
    } });
    expect(text).toContain("harness codex (dispatched)");
  });

  test("missing metadata stays pending while in-flight, unconfirmed once terminal, and full handles remain usable fallbacks", () => {
    for (const replyMode of ["notify", "none"] as const) {
      const text = renderScoutAskReceipt({ replyMode, receipt: { ...receipt, ids: { targetAgentId: "codex-named-agent", invocationId: "inv-1", flightId: "flt-1" } } });
      expect(text).toContain("harness pending");
      expect(text).toContain("scout wait inv-1 --timeout 600");
    }
    expect(renderScoutAskReceipt({ replyMode: "none", receipt: { ...receipt, ids: { flightId: "flt-1" } } })).toContain("scout wait flt-1 --timeout 600");
    for (const state of ["queued", "waking", "running", "waiting"] as const) {
      const inFlight = renderScoutAskReceipt({
        replyMode: "notify",
        receipt,
        flight: { id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "project-hudson-3", state },
      });
      expect(inFlight).toContain("harness pending");
    }
    const completed = renderScoutAskReceipt({
      replyMode: "notify",
      receipt,
      flight: { id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "project-hudson-3", state: "completed" },
    });
    expect(completed).toContain("harness unconfirmed");
  });

  test("already prefixed references are preserved and shell-sensitive references are quoted", () => {
    const render = (bindingRef: string) => renderScoutAskReceipt({ replyMode: "notify", receipt: { ...receipt, ids: { ...receipt.ids, bindingRef } } });
    expect(render("ref:abc12345")).toContain("scout wait ref:abc12345 --timeout 600");
    expect(render("ref:a'b")).toContain("scout wait 'ref:a'\\''b' --timeout 600");
  });

  test("terminal receipts preserve outcome and do not promise a future completion", () => {
    for (const state of ["completed", "failed", "cancelled"] as const) {
      const text = renderScoutAskReceipt({ replyMode: "notify", receipt, flight: {
        id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "project-hudson-3", state, summary: "Recorded outcome",
      } });
      expect(text).toContain("Recorded outcome");
      expect(text).not.toContain("Scout will surface the completion");
      expect(text).toContain("scout wait ref:abc12345");
    }
  });

  test("newer dispatch does not inherit observed harness from an earlier receipt session", () => {
    const text = renderScoutAskReceipt({ replyMode: "notify", receipt: {
      ok: true, state: "queued", ids: { flightId: "flt-1" },
      executionResolution: {
        schemaVersion: "openscout.execution-resolution.v1", sessionId: "old-session",
        harness: { observed: "codex", drift: "match" }, model: { drift: "unknown" }, reasoningEffort: { drift: "unknown" },
      },
    }, flight: {
      id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "worker", state: "running",
      metadata: { dispatchAck: { sessionId: "new-session", acknowledgedAt: 2, harness: "claude" } },
    } });
    expect(text).toContain("harness claude (dispatched)");
    expect(text).not.toContain("codex (observed)");
  });
});

describe("resolveCrewRoleForAskOptions", () => {
  const checkerFor = (available: string[]): CrewReachabilityChecker => {
    const set = new Set(available);
    return {
      checkHarness: (harness) => set.has(harness)
        ? { harness, available: true, state: "ready", detail: `${harness} ready` }
        : { harness, available: false, state: "missing", detail: `${harness} missing` },
    };
  };

  test("resolves configured role and walks fallback when primary harness is unavailable", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-ask-role-"));
    try {
      const home = join(root, "openscout-home");
      setCrewRole("worker", {
        runtime: "codex/gpt-fixture",
        fallback: ["antigravity/gemini-fixture"],
      }, { env: { OPENSCOUT_HOME: home } });

      const context = createScoutCommandContext({
        cwd: root,
        env: { OPENSCOUT_HOME: home },
        stdout: () => undefined,
        stderr: () => undefined,
      });
      const parsed = parseAskCommandOptions(["--role", "worker", "run tests"], root);
      const resolved = await resolveCrewRoleForAskOptions(
        parsed,
        context,
        (role, opts) => resolveCliCrewRoleForAsk(role, { ...opts, checker: checkerFor(["antigravity"]) }),
      );

      expect(resolved.harness).toBe("antigravity");
      expect(resolved.model).toBe("gemini-fixture");
      expect(resolved.runtimeLiteral).toBe("antigravity/gemini-fixture");
      expect(resolved.role).toBe("worker");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("explicit --runtime and --to always take precedence over --role", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-ask-role-override-"));
    try {
      const context = createScoutCommandContext({
        cwd: root,
        env: { OPENSCOUT_HOME: join(root, "empty-home") },
        stdout: () => undefined,
        stderr: () => undefined,
      });

      const withRuntime = parseAskCommandOptions(
        ["--role", "unconfigured", "--runtime", "claude/sonnet", "review"],
        root,
      );
      const resolvedRuntime = await resolveCrewRoleForAskOptions(withRuntime, context);
      expect(resolvedRuntime.harness).toBe("claude");
      expect(resolvedRuntime.model).toBe("sonnet");

      const withTo = parseAskCommandOptions(
        ["--role", "unconfigured", "--to", "reviewer", "review"],
        root,
      );
      const resolvedTo = await resolveCrewRoleForAskOptions(withTo, context);
      expect(resolvedTo.targetLabel).toBe("reviewer");
      expect(resolvedTo.harness).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fails with an actionable error naming scout crew set when role is unconfigured", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-ask-role-missing-"));
    try {
      const context = createScoutCommandContext({
        cwd: root,
        env: { OPENSCOUT_HOME: join(root, "empty-home") },
        stdout: () => undefined,
        stderr: () => undefined,
      });
      const parsed = parseAskCommandOptions(["--role", "systems", "check races"], root);
      await expect(
        resolveCrewRoleForAskOptions(
          parsed,
          context,
          (role, opts) => resolveCliCrewRoleForAsk(role, { ...opts, checker: checkerFor(["claude"]) }),
        ),
      ).rejects.toThrow("scout crew set systems <runtime>");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("runAskWithOptions inline wait parity", () => {
  const acceptedReceipt = {
    ok: true,
    state: "queued" as const,
    ids: {
      targetAgentId: "worker.main",
      invocationId: "inv-inline",
      flightId: "flight-inline",
      conversationId: "dm.operator.worker",
      messageId: "msg-inline",
      workId: "work-inline",
      bindingRef: "abc12345",
    },
  };

  function captureAskContext() {
    const stdout: string[] = [];
    const stderr: string[] = [];
    let writtenValue: Record<string, unknown> | undefined;
    const base = createScoutCommandContext({
      cwd: "/tmp",
      env: { OPENSCOUT_SENDER_ID: "operator.main" },
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    const context = {
      ...base,
      output: {
        ...base.output,
        writeValue: <T>(value: T, render: (value: T) => string) => {
          writtenValue = value as Record<string, unknown>;
          base.output.writeValue(value, render);
        },
      },
    };
    return { context, stdout, stderr, getValue: () => writtenValue };
  }

  test("a completed inline answer keeps the full receipt outside the text", async () => {
    const { context, stdout, getValue } = captureAskContext();
    await runAskWithOptions(
      context,
      parseAskCommandOptions(["--to", "worker", "--reply-mode", "inline", "Review"], "/tmp"),
      {
        brokerUrl: "http://broker.test",
        askHandler: async () => acceptedReceipt,
        waitForFlight: async () => ({
          id: "flight-inline", invocationId: "inv-inline", requesterId: "operator.main",
          targetAgentId: "worker.main", state: "completed", output: "Review complete.",
        }),
        loadFlight: async () => null,
      },
    );
    expect(stdout.join("").trim()).toBe("Review complete.");
    expect(getValue()).toMatchObject({ receipt: { ids: acceptedReceipt.ids }, wait: { status: "completed" } });
  });

  test("inline ask without --timeout uses the finite default budget and returns on acknowledgement", async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const { context, stdout, getValue } = captureAskContext();
      let receivedOptions: { timeoutSeconds?: number; invocationId?: string; waitUntil?: string } | undefined;

      await runAskWithOptions(
        context,
        parseAskCommandOptions(["--to", "worker", "--reply-mode", "inline", "Check status"], "/tmp"),
        {
          brokerUrl: "http://broker.test",
          askHandler: async () => acceptedReceipt,
          waitForFlight: async (_baseUrl, _flightId, options) => {
            receivedOptions = options;
            return {
              id: "flight-inline",
              invocationId: "inv-inline",
              requesterId: "operator.main",
              targetAgentId: "worker.main",
              state: "running",
            };
          },
          loadFlight: async () => null,
        },
      );

      expect(receivedOptions?.timeoutSeconds).toBe(DEFAULT_INLINE_ASK_TIMEOUT_SECONDS);
      expect(receivedOptions?.invocationId).toBe("inv-inline");
      expect(receivedOptions?.waitUntil).toBe("completed");
      expect(process.exitCode).toBe(0);
      expect(getValue()).toMatchObject({
        timedOut: false,
        receipt: {
          ok: true,
          state: "queued",
          delivery: "inline",
          ids: acceptedReceipt.ids,
          wait: {
            status: "acknowledged",
            timeoutSeconds: DEFAULT_INLINE_ASK_TIMEOUT_SECONDS,
            flightState: "running",
            taskOpen: true,
          },
        },
      });
      expect(stdout.join("\n")).toContain("acknowledged worker.main");
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("inline ask surfaces a failed flight with accepted IDs and non-zero exit code", async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const { context, stdout, getValue } = captureAskContext();

      await runAskWithOptions(
        context,
        parseAskCommandOptions(["--to", "worker", "--reply-mode", "inline", "Run checks"], "/tmp"),
        {
          brokerUrl: "http://broker.test",
          askHandler: async () => acceptedReceipt,
          waitForFlight: async () => {
            throw new ScoutFlightWaitError({
              kind: "terminal_failure",
              message: "Harness exited: no session",
              flightId: "flight-inline",
              originalFlightId: "flight-inline",
              invocationId: "inv-inline",
              flight: {
                id: "flight-inline",
                invocationId: "inv-inline",
                requesterId: "operator.main",
                targetAgentId: "worker.main",
                state: "failed",
                error: "Harness exited: no session",
              },
            });
          },
          loadFlight: async () => null,
        },
      );

      expect(process.exitCode).toBe(1);
      expect(getValue()).toMatchObject({
        receipt: {
          ok: false,
          state: "failed",
          delivery: "inline",
          ids: acceptedReceipt.ids,
          wait: {
            status: "terminal_failure",
            flightState: "failed",
            taskOpen: false,
            error: "Harness exited: no session",
          },
          error: {
            code: "flight_failed",
            message: "Harness exited: no session",
          },
        },
      });
      expect(stdout.join("\n")).toContain("failed worker.main");
      expect(stdout.join("\n")).toContain("Harness exited: no session");
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("inline ask timeout preserves accepted IDs and reports the task remains open", async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const { context, stdout, getValue } = captureAskContext();

      await runAskWithOptions(
        context,
        parseAskCommandOptions(["--to", "worker", "--reply-mode", "inline", "--timeout", "2", "Slow wake"], "/tmp"),
        {
          brokerUrl: "http://broker.test",
          askHandler: async () => acceptedReceipt,
          waitForFlight: async () => {
            throw new ScoutFlightWaitError({
              kind: "timeout",
              message: "Timed out waiting for flight flight-inline.",
              flightId: "flight-inline",
              originalFlightId: "flight-inline",
              invocationId: "inv-inline",
              flight: {
                id: "flight-inline",
                invocationId: "inv-inline",
                requesterId: "operator.main",
                targetAgentId: "worker.main",
                state: "queued",
              },
            });
          },
          loadFlight: async () => null,
        },
      );

      expect(process.exitCode).toBe(0);
      expect(getValue()).toMatchObject({
        timedOut: true,
        receipt: {
          ok: true,
          state: "queued",
          delivery: "inline",
          ids: acceptedReceipt.ids,
          wait: {
            status: "timed_out",
            timeoutSeconds: 2,
            flightState: "queued",
            taskOpen: true,
          },
        },
      });
      expect(stdout.join("\n")).toContain("timed out after 2s; task remains open");
      expect(stdout.join("\n")).toContain("scout wait inv-inline");
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("inline ask distinguishes transport failure without undoing acceptance", async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const { context, stdout, getValue } = captureAskContext();

      await runAskWithOptions(
        context,
        parseAskCommandOptions(["--to", "worker", "--reply-mode", "inline", "Transient error"], "/tmp"),
        {
          brokerUrl: "http://broker.test",
          askHandler: async () => acceptedReceipt,
          waitForFlight: async () => {
            throw new ScoutBrokerHttpError(503, "/v1/invocations/inv-inline", "broker unavailable");
          },
          loadFlight: async () => null,
        },
      );

      expect(process.exitCode).toBe(1);
      expect(getValue()).toMatchObject({
        receipt: {
          ok: false,
          state: "queued",
          delivery: "inline",
          ids: acceptedReceipt.ids,
          wait: {
            status: "transport_error",
            taskOpen: true,
          },
          error: {
            code: "wait_transport_failed",
            reason: "http_503",
          },
        },
      });
      expect(stdout.join("\n")).toContain("accepted worker.main");
      expect(stdout.join("\n")).toContain("Wait failed due to transport error");
      expect(stdout.join("\n")).toContain("Task may still be open");
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("inline ask follows a peer handoff and exposes the updated flight ID", async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const { context, stdout, getValue } = captureAskContext();

      await runAskWithOptions(
        context,
        parseAskCommandOptions(["--to", "worker", "--reply-mode", "inline", "Cross host"], "/tmp"),
        {
          brokerUrl: "http://broker.test",
          askHandler: async () => acceptedReceipt,
          waitForFlight: async (_baseUrl, _flightId, options) => {
            const handedOff = {
              id: "flight-peer-home",
              invocationId: "inv-inline",
              requesterId: "operator.main",
              targetAgentId: "worker.main",
              state: "running",
            };
            options?.onHandoff?.({
              invocationId: "inv-inline",
              fromFlightId: "flight-inline",
              toFlightId: "flight-peer-home",
              flight: handedOff,
            });
            return handedOff;
          },
          loadFlight: async () => null,
        },
      );

      expect(process.exitCode).toBe(0);
      expect(getValue()).toMatchObject({
        receipt: {
          ok: true,
          ids: {
            invocationId: "inv-inline",
            flightId: "flight-peer-home",
            messageId: "msg-inline",
          },
          wait: {
            status: "acknowledged",
            handedOffFromFlightId: "flight-inline",
          },
        },
      });
      expect(stdout.join("\n")).toContain("flight flight-peer-home");
      expect(stdout.join("\n")).toContain("handed off from flight-inline");
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("buildScoutAskReceipt emits up to 3 directly copyable selectors on ambiguity and formatScoutAskReceiptError renders them", () => {
    const receipt = buildScoutAskReceipt({
      target: { target: { kind: "agent_label", label: "reviewer" }, display: "@reviewer" },
      currentDirectory: "/tmp",
      result: {
        usedBroker: true,
        targetDiagnostic: {
          state: "ambiguous",
          candidates: [
            { agentId: "rev-a", label: "@opus" },
            { agentId: "rev-b", label: "@reviewer" },
            { agentId: "rev-c", label: "@reviewer" },
            { agentId: "rev-d", label: "@reviewer.delta" },
          ],
        },
      },
    });
    expect(receipt.ok).toBe(false);
    expect(receipt.state).toBe("ambiguous");
    // `@opus` would promote to a runtime profile, so it MUST emit exact `id:rev-a`.
    expect(receipt.candidates).toEqual([
      { selector: "id:rev-a", agentId: "rev-a", label: "@opus" },
      { selector: "id:rev-b", agentId: "rev-b", label: "@reviewer" },
      { selector: "id:rev-c", agentId: "rev-c", label: "@reviewer" },
    ]);
    const formatted = formatScoutAskReceiptError(receipt, "reviewer");
    expect(formatted).toContain("id:rev-a");
    expect(formatted).toContain("id:rev-b");
    expect(formatted).toContain("id:rev-c");
    expect(formatted).not.toContain("reviewer.delta");

    // Protocol-recognized prefixes like `@agent-id:else`, `@sid:different`, `@binding:else`
    // must also fall back to exact `id:<agentId>` so retries never change destination.
    const prefixReceipt = buildScoutAskReceipt({
      target: { target: { kind: "agent_label", label: "x" }, display: "@x" },
      currentDirectory: "/tmp",
      result: {
        usedBroker: true,
        targetDiagnostic: {
          state: "ambiguous",
          candidates: [
            { agentId: "ag-1", label: "@agent-id:else" },
            { agentId: "ag-2", label: "@sid:different" },
            { agentId: "ag-3", label: "@binding:else" },
            { agentId: "ag-4", label: "@https://example.org" },
          ],
        },
      },
    });
    expect(prefixReceipt.candidates?.map((c) => c.selector)).toEqual(["id:ag-1", "id:ag-2", "id:ag-3"]);

    const urlReceipt = buildScoutAskReceipt({
      target: { target: { kind: "agent_label", label: "remote" }, display: "@remote" },
      currentDirectory: "/tmp",
      result: {
        usedBroker: true,
        targetDiagnostic: {
          state: "ambiguous",
          candidates: [
            { agentId: "ag-url", label: "@https://example.org" },
          ],
        },
      },
    });
    expect(urlReceipt.candidates?.map((c) => c.selector)).toEqual(["id:ag-url"]);
  });

  test("parseAskCommandOptions handles --attach-diff, --attach-file, and rejects them on remote A2A URLs", () => {
    const local = parseAskCommandOptions(
      ["--to", "reviewer", "--attach-diff", "--attach-file", "README.md", "Review this"],
      "/tmp/repo",
    );
    expect(local.attachDiff).toBe(true);
    expect(local.attachFiles).toEqual(["README.md"]);
    expect(local.message).toBe("Review this");

    const ranged = parseAskCommandOptions(
      ["--to", "reviewer", "--attach-diff=main...HEAD", "Review branch"],
      "/tmp/repo",
    );
    expect(ranged.attachDiff).toBe("main...HEAD");

    expect(() =>
      parseAskCommandOptions(
        ["--to", "https://a2a.openscout.app/@alice/reviewer", "--attach-file", "README.md", "Hi"],
        "/tmp/repo",
      ),
    ).toThrow(/Remote A2A URL asks cannot be combined/u);
  });
});
