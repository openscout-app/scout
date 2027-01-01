import { required } from "../lib/shared/errors.ts";
import { describe, expect, test } from "bun:test";
import type { ObservedSessionRadar, ObservedSessionRadarRow } from "@openscout/protocol";
import { renderSessionRadarText } from "./radar-text.ts";
import { sessionRadarRef } from "./target-text.ts";

function row(
  id: string,
  state: ObservedSessionRadarRow["activity"]["state"],
  headline: string,
  extra: Partial<ObservedSessionRadarRow> = {},
): ObservedSessionRadarRow {
  return {
    identity: { nodeId: "node-a", harness: "claude", nativeSessionId: id },
    links: [],
    title: null,
    cwd: "/work/payments",
    repoName: "payments",
    branch: "fix/retry",
    activity: { state, lastActivityAt: null, ageSeconds: 240, activeTool: null },
    headline,
    changedFileCount: 2,
    hasBlocker: state === "waiting_for_approval",
    ...extra,
  };
}

function radar(sessions: ObservedSessionRadarRow[], extra: Partial<ObservedSessionRadar> = {}): ObservedSessionRadar {
  return {
    schema: "scout.session-radar/v1",
    nodeId: "node-a",
    scannedAt: 1,
    availability: "available",
    totalMatched: sessions.length,
    truncated: false,
    sessions,
    ...extra,
  };
}

describe("renderSessionRadarText", () => {
  test("groups sessions by what they need and gives each its exact peek ref", () => {
    const text = renderSessionRadarText(radar([
      row("idle-1", "idle", "Review flaky test"),
      row("work-1", "working", "Port radar card"),
      row("wait-1", "waiting_for_approval", "Fix retry backoff", { blockers: ["Bash: rm -rf build/"] }),
    ]));
    expect(text).toBe([
      "Scout Radar · node-a",
      "",
      "Needs you (1)",
      "  Fix retry backoff — claude · payments@fix/retry · 4m",
      "    waiting for: Bash: rm -rf build/",
      "    ref: node-a/claude/wait-1",
      "",
      "Working (1)",
      "  Port radar card — claude · payments@fix/retry · 4m · 2 changed files",
      "    ref: node-a/claude/work-1",
      "",
      "Idle (1)",
      "  Review flaky test — claude · payments@fix/retry · 4m · ref node-a/claude/idle-1",
      "",
      "Pass a ref to session_peek for a read-only brief.",
    ].join("\n"));
  });

  test("says when nothing needs the operator and names partial sources and truncation", () => {
    const text = renderSessionRadarText(radar([row("work-1", "working", "Port radar card")], {
      availability: "partial",
      truncated: true,
      totalMatched: 9,
      sources: [
        { harness: "claude", availability: "available", processes: "available" },
        { harness: "grok", availability: "not_scanned", processes: "not_scanned" },
      ],
    }));
    expect(text).toContain("Nothing needs you.");
    expect(text).toContain("Showing 1 of 9 sessions.");
    expect(text).toContain("Not read: grok (not_scanned).");
  });

  test("explains an empty radar without promising sessions exist", () => {
    expect(renderSessionRadarText(radar([], { availability: "not_scanned" }))).toContain("Scout has not scanned");
    expect(renderSessionRadarText(radar([]))).toContain("No sessions in this window. Nothing needs you.");
    expect(renderSessionRadarText(radar([]))).not.toContain("session_peek");
  });

  test("keeps hostile text on one bounded line", () => {
    const text = renderSessionRadarText(radar([row("w", "working", `line one\nline two ${"x".repeat(300)}`)]));
    const line = required(text.split("\n").find((l) => l.includes("line one")), "text");
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThan(220);
    expect(sessionRadarRef(row("abc", "idle", "t"))).toBe("node-a/claude/abc");
  });
  test("names a session by its agent handle when no other session shares it", () => {
    const text = renderSessionRadarText(radar([
      row("a1", "working", "Check branches", { links: [{ kind: "agent", id: "tlm" }] as ObservedSessionRadarRow["links"] }),
      row("b1", "working", "Twin one", { links: [{ kind: "agent", id: "twin" }] as ObservedSessionRadarRow["links"] }),
      row("b2", "working", "Twin two", { links: [{ kind: "agent", id: "twin" }] as ObservedSessionRadarRow["links"] }),
    ]));
    expect(text).toContain("Check branches — tlm (claude)");
    expect(text).toContain("Twin one — claude");
    expect(text).not.toContain("twin (claude)");
  });
});
