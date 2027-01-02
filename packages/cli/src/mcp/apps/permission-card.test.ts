import { describe, expect, test } from "bun:test";
import {
  decisionListSummary,
  formatDecisionWhere,
  isLoopbackWebOrigin,
  normalizeDecisionOptions,
  permissionInboxPath,
  renderStandardDecisionCard,
  type DecisionCardRecord,
} from "./permission-card.ts";

const samplePermission: DecisionCardRecord = {
  id: "permission-myelmrdc-6cyet6",
  askedBy: "native:claude:2f3377d4-5eca-4dd0-ba49-d78849c70a7e",
  createdAt: Date.now() - 120_000,
  state: "open",
  card: {
    kind: "permission",
    question: "Run a command?",
    action: {
      summary: "Run a command",
      tool: "Bash",
      command: [
        "python3 - <<'EOF'",
        "p='surface/document/page-clip.ts'",
        "print(p)",
        "EOF",
        "sed -n '1,10p' surface/document/page-clip.ts",
        "bun test test/page-clip.test.ts",
      ].join("\n"),
    },
    where: { project: "reader", session: "opus-design-1", harness: "claude" },
    scope: "This call only. The session asks again next time.",
    reason: "Fix settling and add the clip test suite",
    answers: [
      { kind: "allow_once", label: "Allow once" },
      { kind: "deny", label: "Deny" },
    ],
  },
};

describe("standard MCP App permission card", () => {
  test("formats human where instead of raw native session UUID", () => {
    expect(formatDecisionWhere(samplePermission)).toEqual({
      label: "opus-design-1 · claude",
      project: "reader",
    });
    expect(formatDecisionWhere({
      id: "p2",
      askedBy: "native:claude:2f3377d4-5eca-4dd0-ba49-d78849c70a7e",
    })).toEqual({
      label: "claude",
      project: null,
    });
  });

  test("summarizes list rows with tool and first command line instead of 'Run a command?'", () => {
    const row = decisionListSummary(samplePermission);
    expect(row.title).toBe("Bash · python3 - <<'EOF'");
    expect(row.where).toBe("opus-design-1 · claude");
    expect(row.reason).toBe("Fix settling and add the clip test suite");
    expect(row.optionCount).toBe(2);
  });

  test("renders inline choices for 2-3 short options and adapts to a numbered stack for up to 6 choices", () => {
    const inlineHtml = renderStandardDecisionCard(samplePermission, {
      canMessage: true,
      canTools: true,
      openUrl: "http://127.0.0.1:43120/inbox?request=permission%3Apermission-myelmrdc-6cyet6",
      embedOrigin: "http://127.0.0.1:43120",
    });
    expect(inlineHtml).toContain("Permission · Bash");
    expect(inlineHtml).toContain("Fix settling and add the clip test suite");
    expect(inlineHtml).toContain("opus-design-1 · claude");
    expect(inlineHtml).not.toContain("2f3377d4-5eca-4dd0-ba49-d78849c70a7e");
    expect(inlineHtml).toContain('data-shell="1"');
    expect(inlineHtml).toContain("Show all (6 lines)");
    expect(inlineHtml).toContain('data-sp-copy="permission-myelmrdc-6cyet6"');
    expect(inlineHtml).toContain('data-sp-embed-origin="http://127.0.0.1:43120"');
    expect(inlineHtml).not.toContain('data-stack="1"');
    expect(inlineHtml).toContain("<kbd class=\"sp-kbd\">Y</kbd>");
    expect(inlineHtml).toContain("<kbd class=\"sp-kbd\">N</kbd>");

    const sixChoice: DecisionCardRecord = {
      ...samplePermission,
      id: "permission-antigravity-6",
      card: {
        ...samplePermission.card!,
        answers: [
          { kind: "allow_once", label: "Allow once" },
          { kind: "allow_always", label: "Allow in reader", grants: ["Bash(python3 *)"] },
          { kind: "choice", label: "Allow tool for session" },
          { kind: "choice", label: "Allow command prefix" },
          { kind: "choice", label: "Always ask before writes" },
          { kind: "deny", label: "Deny" },
        ],
      },
    };
    const opts = normalizeDecisionOptions(sixChoice);
    expect(opts).toHaveLength(6);
    expect(opts.map((o) => o.kbd)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(opts[1]?.sub).toBe("Grants Bash(python3 *)");

    const stackHtml = renderStandardDecisionCard(sixChoice, { embedOrigin: "https://example.com" });
    expect(stackHtml).toContain('data-stack="1"');
    expect(stackHtml).not.toContain("data-sp-embed-origin");
  });

  test("only accepts loopback web origins for progressive permission embeds", () => {
    expect(isLoopbackWebOrigin("http://127.0.0.1:43120")).toBe(true);
    expect(isLoopbackWebOrigin("http://localhost:43122")).toBe(true);
    expect(isLoopbackWebOrigin("https://openscout.app")).toBe(false);
    expect(isLoopbackWebOrigin(null)).toBe(false);
    expect(permissionInboxPath(samplePermission)).toBe("/inbox?request=permission%3Apermission-myelmrdc-6cyet6");
  });
});
