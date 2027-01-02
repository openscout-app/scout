import { describe, expect, test } from "bun:test";
import { SCOUT_RUNTIME_CATALOG, type FlightRecord, type WorkPlanResolvedWorker } from "@openscout/protocol";

import { readHarnessAccounts } from "./harness-accounts.js";
import { describeWorkerRoute, resolveWorkModelName, unconfirmedRouteWarnings, workerAnswer, type WorkRouteFacts } from "./work-worker-routes.js";

const HOME = "/home/fixture";
const FILES: Record<string, string> = {
  [`${HOME}/.codex/models_cache.json`]: JSON.stringify({
    fetched_at: "2026-12-30T12:00:00.000Z",
    models: [
      { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list" },
      { slug: "gpt-review", display_name: "Review", visibility: "hide" },
    ],
  }),
  [`${HOME}/.kimi-code/config.toml`]: [
    'default_model = "kimi-code/k3.1-pro"',
    '[models."kimi-code/k3"]', 'provider = "managed:kimi-code"', 'model = "k3"', 'display_name = "K3"',
    '[models."kimi-code/k3.1-pro"]', 'provider = "managed:kimi-code"', 'model = "k3.1-pro"',
    '[models."mine/k9"]', 'provider = "my-key"', 'model = "k9"',
  ].join("\n"),
  [`${HOME}/.claude.json`]: JSON.stringify({
    oauthAccount: { emailAddress: "person@example.com", organizationName: "Person", organizationType: "claude_max" },
  }),
};
const accountsWith = (files: Record<string, string>, env: Record<string, string> = {}) =>
  readHarnessAccounts({ env, homeDir: HOME, readFile: async (path) => files[path] ?? null });
const facts = async (files = FILES): Promise<WorkRouteFacts> => ({ catalog: SCOUT_RUNTIME_CATALOG, accounts: await accountsWith(files) });
const worker = (over: Partial<WorkPlanResolvedWorker>): WorkPlanResolvedWorker => ({
  index: 0, label: over.profile ?? over.harness ?? "worker", raw: "worker", stageRole: "worker", stageIndex: 0,
  resolutionSource: "runtime", projectPath: "/tmp/project", state: "planned", ...over,
});

describe("harness accounts", () => {
  test("reads plans and model lists, and leaves out the person and hand-added providers", async () => {
    const accounts = await accountsWith(FILES);
    expect(accounts.claude).toEqual({ label: "Claude Max plan", models: null });
    expect(accounts.kimi).toEqual({
      label: "kimi-code subscription", models: [{ id: "kimi-code/k3", label: "K3" }, { id: "kimi-code/k3.1-pro" }],
    });
    expect(accounts.codex).toMatchObject({ listedAt: Date.parse("2026-12-30T12:00:00.000Z"), models: [{ id: "gpt-6.3-astra" }, { id: "gpt-review", hidden: true }] });
    expect(JSON.stringify(accounts)).not.toMatch(/person/i);
  });

  test("names the environment setting that chooses the Claude account, never its value", async () => {
    const { claude } = await accountsWith(FILES, { ANTHROPIC_API_KEY: "sk-fixture" });
    expect(claude!.label).toBe("ANTHROPIC_API_KEY in the runtime's environment");
  });

  test("a missing or broken file is an absent fact", async () => {
    const none = { label: null, models: null };
    expect(await accountsWith({})).toEqual({ claude: none, codex: none, kimi: none });
    expect(await accountsWith(Object.fromEntries(Object.keys(FILES).map((path) => [path, "{ not [ valid"]))))
      .toEqual({ claude: none, codex: none, kimi: none });
  });
});

describe("worker routes", () => {
  test("a pinned model on the account's list is verified", async () => {
    expect(describeWorkerRoute(worker({ harness: "codex", model: "gpt-6.3-astra" }), await facts())).toEqual({
      harness: "codex", harnessLabel: "Codex", model: "gpt-6.3-astra", pinned: true, account: null, availability: "verified",
      detail: "Codex's model list for this account includes it.", listedAt: Date.parse("2026-12-30T12:00:00.000Z"),
    });
  });

  test("an account-default model is not pinned, and the configured default is not offered as an answer", async () => {
    const route = describeWorkerRoute(worker({ profile: "kimi", harness: "kimi" }), await facts());
    expect(route).toMatchObject({ model: null, pinned: false, account: "kimi-code subscription", availability: "not_verified" });
    expect(JSON.stringify(route)).not.toContain("k3.1-pro");
  });

  test("a model the account does not list is not verified, even when Scout's catalog offers it", async () => {
    expect(describeWorkerRoute(worker({ harness: "codex", model: "gpt-6.2-sol" }), await facts()))
      .toMatchObject({ pinned: true, availability: "not_listed" });
    const kimi = describeWorkerRoute(worker({ harness: "kimi", model: "kimi-k3" }), await facts());
    expect(kimi).toMatchObject({ availability: "not_listed", refusal: 'model selection is not supported by harness "kimi"' });
    expect(kimi.detail).toContain("It lists kimi-code/k3.");
  });

  test("a harness with no account list, another host and a named agent stay unverified", async () => {
    const known = await facts();
    expect(describeWorkerRoute(worker({ profile: "opus", harness: "claude" }), known))
      .toMatchObject({ model: "claude-opus-5-6", pinned: true, account: "Claude Max plan", availability: "not_verified" });
    expect(describeWorkerRoute(worker({ harness: "opencode", model: "opencode-go/kimi-k3" }), known))
      .toMatchObject({ account: "opencode-go (OpenCode provider)", availability: "not_verified" });
    // This host's list says nothing about an account on another one.
    expect(describeWorkerRoute(worker({ harness: "codex", model: "gpt-6.3-astra", host: "build-host" }), known))
      .toMatchObject({ account: null, availability: "not_verified" });
    expect(describeWorkerRoute(worker({ agentTarget: "reviewer" }), known))
      .toMatchObject({ harness: null, model: null, pinned: false, availability: "not_verified" });
  });

  test("warnings name each worker once and say what is open", async () => {
    const known = await facts();
    const planned = [
      worker({ label: "codex/gpt-6.3-astra", harness: "codex", model: "gpt-6.3-astra" }),
      ...["a", "b"].map((item) => worker({ label: `kimi: ${item}`, raw: "kimi", item, harness: "kimi" })),
      worker({ label: "kimi/kimi-k3", harness: "kimi", model: "kimi-k3" }),
    ].map((entry) => ({ ...entry, route: describeWorkerRoute(entry, known) }));
    expect(unconfirmedRouteWarnings(planned)).toEqual([
      'The runtime will refuse kimi/kimi-k3: model selection is not supported by harness "kimi".',
      "Not confirmed before launch: kimi (model not pinned).",
    ]);
    expect(unconfirmedRouteWarnings(planned.slice(0, 1))).toEqual([]);
  });
});

describe("bare model names", () => {
  test("one match resolves, by id, by the end of a qualified id, by label or by Claude family", async () => {
    const known = await facts();
    const match = (name: string) => {
      const found = resolveWorkModelName(name, known);
      return found.kind === "match" ? `${found.candidate.harness}/${found.candidate.model}` : found.kind;
    };
    expect(match("gpt-6.3-astra")).toBe("codex/gpt-6.3-astra");
    expect(match("deepseek-v4.1-flash")).toBe("opencode/opencode-go/deepseek-v4.1-flash");
    expect(match("GLM-5.3")).toBe("opencode/opencode-go/glm-5.3");
    expect(match("sonnet")).toBe("claude/claude-sonnet-5-5");
  });

  test("k3 is one model without a Kimi account, and a choice of two with one", async () => {
    expect(resolveWorkModelName("k3", await facts({}))).toMatchObject({ kind: "match", candidate: { harness: "opencode", model: "opencode-go/kimi-k3" } });
    expect(resolveWorkModelName("k3", await facts())).toMatchObject({
      kind: "ambiguous", candidates: [{ harness: "kimi", model: "kimi-code/k3" }, { harness: "opencode", model: "opencode-go/kimi-k3" }],
    });
  });

  test("an unknown name lists similar models, and a bare number matches nothing", async () => {
    const known = await facts();
    expect(resolveWorkModelName("minimax", known)).toMatchObject({ kind: "unknown", candidates: [{ model: "opencode-go/minimax-m3.1-flash" }, { model: "opencode-go/minimax-m3" }] });
    expect(resolveWorkModelName("reviewr", known)).toEqual({ kind: "unknown", candidates: [] });
    expect(resolveWorkModelName("5.6", known).kind).toBe("unknown");
  });
});

describe("worker answers", () => {
  const flight = (harness: object, model: object, state = "completed") => ({
    id: "flt-1", invocationId: "inv-1", state, metadata: { dispatchAck: { executionResolution: { harness, model } } },
  }) as unknown as FlightRecord;
  const claude = { resolved: "claude", observed: "claude" };

  test("a different harness or model is a substitution; a decorated id is not", () => {
    expect(workerAnswer(flight(claude, { resolved: "claude-opus-5-6", observed: "claude-sonnet-5-5" })))
      .toEqual({ harness: "claude", model: "claude-sonnet-5-5", sent: { harness: "claude", model: "claude-opus-5-6" }, substituted: true });
    expect(workerAnswer(flight({ resolved: "kimi", observed: "opencode" }, {}))!.substituted).toBe(true);
    for (const observed of ["claude-opus-5-6[1m]", "claude-opus-5-6-20261101", "anthropic/claude-opus-5-6"]) {
      expect(workerAnswer(flight(claude, { resolved: "claude-opus-5-6", observed }))!.substituted).toBe(false);
    }
  });

  test("an unpinned launch reports what answered, and an unreported model stays null", () => {
    expect(workerAnswer(flight({ resolved: "codex", observed: "codex" }, { observed: "gpt-6.3-astra" })))
      .toMatchObject({ model: "gpt-6.3-astra", sent: { model: null }, substituted: false });
    expect(workerAnswer(flight({ resolved: "opencode" }, { resolved: "opencode-go/glm-5.3" })))
      .toMatchObject({ harness: null, model: null, sent: { harness: "opencode", model: "opencode-go/glm-5.3" }, substituted: false });
  });

  test("nothing is claimed before completion or without a record", () => {
    expect(workerAnswer(flight(claude, { observed: "claude-opus-5-6" }, "running"))).toBeNull();
    expect(workerAnswer({ id: "flt-2", state: "completed" } as FlightRecord)).toBeNull();
    expect(workerAnswer(undefined)).toBeNull();
  });
});
