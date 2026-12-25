import { describe, expect, test } from "bun:test";

import { buildLocalCodexLaunchArgs, codexAdapterOptions } from "./codex-launch-args.js";

describe("buildLocalCodexLaunchArgs", () => {
  test("normalizes GPT-6 and Astra aliases", () => {
    for (const alias of ["astra", "6.3", "gpt-6.3"]) {
      expect(buildLocalCodexLaunchArgs({ model: alias })).toEqual([
        "-c",
        'model="gpt-6.3-astra"',
      ]);
    }
    for (const alias of ["6", "gpt-6"]) {
      expect(buildLocalCodexLaunchArgs({ model: alias })).toEqual([
        "-c",
        'model="gpt-6-astra"',
      ]);
    }
  });

  test("normalizes the model and reasoning effort for Codex app-server", () => {
    expect(buildLocalCodexLaunchArgs({
      model: "5.6",
      reasoningEffort: " xhigh ",
    })).toEqual([
      "-c",
      'model="gpt-5.6-sol"',
      "-c",
      'model_reasoning_effort="xhigh"',
    ]);
  });

  test("omits empty launch overrides", () => {
    expect(buildLocalCodexLaunchArgs({
      model: "   ",
      reasoningEffort: "\t",
    })).toEqual([]);
  });
});

describe("codexAdapterOptions", () => {
  test("passes a known sandbox, approval policy and extra launch args", () => {
    expect(codexAdapterOptions({ sandbox: "read-only", approvalPolicy: "never", noMcp: true, launchArgs: ["-c", "features.browser_use=false"] }))
      .toEqual({ sandbox: "read-only", approvalPolicy: "never", noMcp: true, launchArgs: ["-c", "features.browser_use=false"] });
  });

  test("drops unknown values and keeps the app-server defaults when unset", () => {
    expect(codexAdapterOptions({ sandbox: "everything", approvalPolicy: "sometimes", launchArgs: ["", 3, "-c"] }))
      .toEqual({ launchArgs: ["-c"] });
    expect(codexAdapterOptions(undefined)).toEqual({});
  });

  test("passes ephemeral only when it is exactly true", () => {
    expect(codexAdapterOptions({ ephemeral: true })).toEqual({ ephemeral: true });
    expect(codexAdapterOptions({ ephemeral: "yes" })).toEqual({});
  });
});
