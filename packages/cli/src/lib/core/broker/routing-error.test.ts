import { describe, expect, test } from "bun:test";

import { formatScoutRoutingError } from "./routing-error.ts";

describe("formatScoutRoutingError", () => {
  test("says plainly when there is no such target", () => {
    expect(formatScoutRoutingError({
      unresolvedTargets: ["@mars"],
      targetDiagnostic: {
        agentId: "@mars",
        state: "unknown",
        registrationKind: null,
        projectRoot: null,
      },
    })).toBe("there is no @mars; nothing was sent.");
  });

  test("does not decorate unresolved refs as agent handles", () => {
    expect(formatScoutRoutingError({
      unresolvedTargets: ["ref:msg-missing"],
      targetDiagnostic: {
        agentId: "ref:msg-missing",
        state: "unknown",
        registrationKind: null,
        projectRoot: null,
      },
    })).toBe("there is no ref:msg-missing; nothing was sent.");
  });

  test("lists candidates and suggests scout ask when a short handle is ambiguous", () => {
    const message = formatScoutRoutingError({
      unresolvedTargets: ["@vox"],
      targetDiagnostic: {
        state: "ambiguous",
        candidates: [
          { agentId: "vox.mini.codex", label: "@vox.harness:codex" },
          { agentId: "vox.mini.claude", label: "@vox.harness:claude" },
        ],
      },
    });

    expect(message).toContain("target @vox matches multiple agents");
    expect(message).toContain("@vox.harness:codex");
    expect(message).toContain("@vox.harness:claude");
    expect(message).toContain("scout ask --to");
    expect(message).not.toContain("scout send");
  });

  test("preserves harness-qualified recovery for a native session collision", () => {
    expect(formatScoutRoutingError({
      unresolvedTargets: ["session:native-shared"],
      targetDiagnostic: {
        state: "ambiguous",
        candidates: [],
        detail: "session:native-shared exists in multiple harnesses (claude, codex); use session:<harness>:native-shared",
      },
    })).toBe(
      "session:native-shared exists in multiple harnesses (claude, codex); use session:<harness>:native-shared Nothing was sent.",
    );
  });
});
