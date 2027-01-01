import { describe, expect, test } from "bun:test";
import { countWords, timeOf } from "./ledger-row.ts";
import { cleanTitle, compactActor, compactTarget, inferTargetHarness, isUsageEvent, latestStep, ledgerTitle, shortSessionRef, summarySentence, toLedgerRow, type LedgerTask } from "./ledger.ts";
import { coin } from "./coin.ts";
import { HARNESS_MARKS } from "./harness-marks.ts";
import { ledgerHtml } from "./ledger-view.ts";
import { harnessKey } from "./ui-kit.ts";

const NOW = 1_800_000_000_000;
const ago = (minutes: number) => NOW - minutes * 60_000;

function task(over: Partial<LedgerTask> = {}): LedgerTask {
  return {
    key: "inv-1", flightId: "flt-1-abc123", title: "Fix the login page", name: "builder", harness: "claude", host: "build-host",
    phase: "running", canCancel: false, startedAt: ago(20), completedAt: null, operator: false, wait: null, output: null, error: null,
    parts: [], questions: [], steps: [], workUrl: "http://127.0.0.1:1/work/w1", followUrl: null, ...over,
  };
}
const part = (label: string, phase: LedgerTask["phase"], waitingOn: string | null = null) => ({ label, phase, waitingOn, since: waitingOn ? ago(8) : null });
const question = { id: "q1", text: "Cover Android?", options: ["Yes", "No"], since: ago(4) };

describe("title", () => {
  test("comes from the work record, then the flight, then the short target", () => {
    expect(ledgerTitle("Task: Ship the **docs**", "Flight title", "builder", "claude")).toBe("Ship the docs");
    expect(ledgerTitle(null, " Flight title ", "builder", "claude")).toBe("Flight title");
    expect(ledgerTitle(" ", undefined, compactTarget("builder.build-host"), "claude")).toBe("builder");
    expect(ledgerTitle(null, null, compactTarget("session-abc123-def456"), "codex")).toBe("Codex session");
    expect(ledgerTitle(null, null, null, null)).toBe("Scout task");
  });

  test("drops the markup an ask's first line carries, and never shows a session id as a name", () => {
    expect(cleanTitle("\n## Task: `Fix` the build\nMore detail")).toBe("Fix the build");
    expect(compactTarget("session-abc123-def456.build-host", "reviewer.build-host")).toBe("reviewer");
    expect(compactTarget("flat-antigravity-55d6a8a8-1e42-4858-a842-6ff5704873e8", "Update v1.2 layout")).toBe("Update v1.2 layout");
    expect(compactTarget("flat-codex-019b1234-5678-7000-8000-000000000001")).toBeNull();
    expect(compactTarget("channel:shared")).toBe("#shared");
    expect(compactTarget("session-abc123-def456", "session-abc123-def456")).toBeNull();
    expect(compactTarget("operator")).toBe("you");
    expect(inferTargetHarness("flat-antigravity-55d6a8a8-1e42-4858-a842-6ff5704873e8")).toBe("antigravity");
    expect(inferTargetHarness("flat-codex-native-1.build-host")).toBe("codex");
    expect(inferTargetHarness("builder.build-host")).toBeNull();
    expect(shortSessionRef("session-my65etr3-5s39im")).toBe("5s39im");
    expect(shortSessionRef("flat-antigravity-55d6a8a8-1e42-4858-a842-6ff5704873e8")).toBe("55d6a8");
  });
});

describe("status", () => {
  test("never shows a token count, an acknowledgement or a marker as the latest step", () => {
    const noise = [
      { kind: "system", summary: "tokens · 465368" }, { kind: "usage", summary: "465368" }, { kind: "assistant", summary: "tokens" },
      { kind: "assistant", summary: "[assistant]" }, { kind: "tool-result", summary: "res: ok" }, { kind: "running", summary: "builder is still working." },
      { kind: "assistant", summary: "session-abc123-def456 acknowledged via steer." },
    ];
    expect(noise.slice(0, 3).every(isUsageEvent)).toBe(true);
    expect(isUsageEvent({ kind: "assistant", summary: "Tokens now refresh on login" })).toBe(false);
    expect(latestStep([{ kind: "assistant", summary: "Running the tests" }, ...noise])).toBe("Running the tests");
    expect(toLedgerRow(task({ steps: noise })).status).toBe("Working");
    expect(toLedgerRow(task({ steps: [{ kind: "lifecycle", summary: "Dispatched to builder" }, { kind: "session", summary: "Session attached" }] }))).toMatchObject({
      status: "Working", latest: [{ text: "Picked up" }, { text: "Sent" }],
    });
  });

  test("prefers what the agent said to the command it ran", () => {
    expect(latestStep([{ kind: "assistant", summary: "Running the tests. Then the docs." }, { kind: "tool", summary: "cd /repo && bun test" }])).toBe("Running the tests.");
    expect(latestStep([{ kind: "tool", summary: "cd /repo && bun test" }])).toBe("bun test");
  });

  test("says what a stuck part waits on while the task still reads as working", () => {
    const row = toLedgerRow(task({ parts: [part("Claude listing", "completed"), part("Codex listing", "running"), part("Cursor listing", "running"), part("Store listing", "waiting", "Chrome")] }));
    expect(row).toMatchObject({ mark: "part", lead: "1 of 4 waiting on ", status: "Chrome", onYou: false });
    expect(row.parts[3]).toEqual({ label: "Store listing", state: "Chrome", waits: true, since: ago(8) });
    expect(row.parts[0]).toMatchObject({ state: "Done", waits: false });
    expect(countWords([row])).toBe("1 working");
  });

  test("counts the open questions of a task that goes on, and says who a stopped one waits on", () => {
    expect(toLedgerRow(task({ questions: [question] }))).toMatchObject({ mark: "part", status: "1 question waiting", onYou: true });
    expect(toLedgerRow(task({ questions: [question, { ...question, id: "q2" }] })).status).toBe("2 questions waiting");
    expect(toLedgerRow(task({ phase: "waiting", questions: [question] }))).toMatchObject({ mark: "waiting", status: "Waiting on you" });
    expect(toLedgerRow(task({ operator: true, phase: "queued" }))).toMatchObject({ mark: "waiting", status: "Waiting on you" });
    const waits = (kind: "permission" | "question" | "review" | "auth" | null, text = "The API key") => toLedgerRow(task({ phase: "waiting", wait: { kind, text, since: ago(3) } }));
    expect([waits("permission").status, waits("auth").status, waits("question").status, waits("review").status, waits(null).status, waits(null, "Waiting for a turn").status])
      .toEqual(["Waiting for approval", "Waiting for sign-in", "1 question waiting", "Waiting for review", "Waiting on The API key", "Waiting for a turn"]);
    expect(waits("auth").onYou).toBe(true);
    expect(waits(null)).toMatchObject({ since: ago(3), wait: { text: "The API key", since: ago(3) }, onYou: false });
  });

  test("ends with the first sentence of the answer or the error", () => {
    const done = toLedgerRow(task({ phase: "completed", completedAt: ago(3), output: "The page lists stuck parts. All checks pass." }));
    expect(done).toMatchObject({ mark: "done", status: "The page lists stuck parts.", said: "The page lists stuck parts. All checks pass." });
    expect(timeOf(done, NOW)).toBe("3m ago");
    expect(toLedgerRow(task({ phase: "completed", output: "builder replied." })).status).toBe("Done");
    expect(toLedgerRow(task({ phase: "failed", error: "Didn't finish: session-abc123-def456 moved on." })).status).toBe("Didn't finish: the session moved on.");
    expect(timeOf(toLedgerRow(task()), NOW)).toBe("20m");
  });

  test("marks explicit review BLOCK replies as blocked instead of done, and swaps relay slugs for model names inline", () => {
    const blocked = toLedgerRow(task({
      phase: "completed", completedAt: ago(3), name: "scout-drover-10", model: "claude-opus-5-6",
      output: "BLOCK: PR #1054 at 1ed2a259. Backticked paths leaked.",
    }));
    expect(blocked).toMatchObject({ mark: "blocked", actor: "Opus", name: "scout-drover-10", status: "BLOCK: PR #1054 at 1ed2a259." });
    expect(compactActor("scout-platform-virgil-5", "gpt-6.3-astra")).toBe("Astra");
    expect(compactActor("scout-platform-virgil-5", null)).toBeNull();
    expect(compactActor("builder", null)).toBe("builder");
  });

  test("summarySentence produces a calm state line without redundant 'all'", () => {
    expect(summarySentence([
      { mark: "waiting", onYou: true, actor: "Opus", name: null },
      { mark: "working", onYou: false, actor: "Astra", name: null },
      { mark: "done", onYou: false, actor: "Opus", name: null },
    ], 4)).toBe("Waiting on you — 1 working, 1 done, 4 more");
    expect(summarySentence([
      { mark: "working", onYou: false, actor: "Opus", name: null },
      { mark: "done", onYou: false, actor: "Astra", name: null },
    ], 6)).toBe("Opus is working — 1 done, 6 more");
    expect(summarySentence([
      { mark: "done", onYou: false, actor: "Opus", name: null },
      { mark: "done", onYou: false, actor: "Astra", name: null },
    ], 6)).toBe("8 finished");
    expect(summarySentence([
      { mark: "blocked", onYou: false, actor: "Opus", name: null },
      { mark: "done", onYou: false, actor: "Astra", name: null },
    ])).toBe("1 blocked — 1 done");
    expect(summarySentence([
      { mark: "done", onYou: false, actor: null, name: null, kind: "note" },
      { mark: "done", onYou: false, actor: null, name: null, kind: "note" },
    ], 4)).toBe("6 notes sent");
    expect(summarySentence([
      { mark: "working", onYou: false, actor: "Opus", name: null, kind: "task" },
      { mark: "done", onYou: false, actor: null, name: null, kind: "note" },
      { mark: "done", onYou: false, actor: null, name: null, kind: "note" },
    ])).toBe("Opus is working — 2 notes sent");
  });

  test("counts say waiting on you only when every waiting task is the operator's", () => {
    const you = { mark: "waiting", onYou: true } as const;
    const other = { mark: "waiting", onYou: false } as const;
    const rest = [{ mark: "part", onYou: false }, { mark: "starting", onYou: false }, { mark: "done", onYou: false }, { mark: "failed", onYou: false }] as const;
    expect(countWords([you, ...rest])).toBe("1 waiting on you · 2 working · 1 done · 1 stopped");
    expect(countWords([you, other])).toBe("2 waiting");
  });
});

describe("markup", () => {
  const draw = (rows = [toLedgerRow(task())], over: { more?: number; summary?: string | null; expanded?: boolean; open?: string | null; canCall?: boolean; web?: boolean; notice?: string | null } = {}) =>
    ledgerHtml({ rows, more: 0, summary: summarySentence(rows, over.more ?? 0), open: null, canCall: true, web: true, now: NOW, ...over });

  test("one task has no header; several share a summary sentence header and one link out", () => {
    expect(draw()).not.toContain("<header");
    const html = draw([toLedgerRow(task()), toLedgerRow(task({ key: "inv-2", phase: "completed" }))]);
    expect(html).not.toContain("<b>Work</b>");
    expect(html).toContain("builder is working — 1 done");
    expect(html).toMatch(/data-key="scout"[^>]*role="link"[^>]*aria-label="Open Scout"[^>]*>Scout <svg/u);
    expect(draw([toLedgerRow(task()), toLedgerRow(task({ key: "inv-2" }))], { web: false })).not.toContain('data-key="scout"');
  });

  test("draws the bundled mark for known harness spellings, including a cancelled Grok row", () => {
    for (const raw of ["grok-acp", "grok_acp", "claude", "claude-code", "codex", "cursor-acp", "kimi-code", "opencode", "pi", "antigravity", "gemini", "amp"]) {
      const key = harnessKey(raw);
      const html = coin({ harness: raw, mark: raw === "grok_acp" ? "cancelled" : "working" });
      expect(html).toContain(HARNESS_MARKS[key!]!.svg);
      expect(html).not.toContain("<b>");
    }
    expect(coin({ harness: "grok-acp", mark: "cancelled" })).toContain('class="l-stop"');
    expect(coin({ harness: "devin-acp", mark: "working" })).toContain("<b>D</b>");
    expect(coin({ harness: "flue", mark: "working" })).toContain("<b>F</b>");
    expect(coin({ harness: "zeta", mark: "working" })).toContain("<b>Z</b>");
    const working = toLedgerRow(task({ key: "g", title: "Draft the migration notes", name: null, harness: "grok-acp", steps: [{ kind: "tool", summary: "Reading the schema", ts: ago(1) }] }));
    const cancelled = toLedgerRow(task({ key: "c", title: "Drop the extra pass", name: null, harness: "grok-acp", phase: "cancelled", completedAt: ago(4) }));
    const html = draw([
      working,
      toLedgerRow(task({ key: "k", title: "Review the sign-in flow", name: null, harness: "claude" })),
      toLedgerRow(task({ key: "u", title: "Watch the queue", name: null, harness: "zeta" })),
      toLedgerRow(task({ key: "x", title: "Tighten the query plan", name: null, harness: "codex" })),
      cancelled,
    ], { more: 1 });
    expect(html).toContain("4 working — 1 more");
    expect(html).toContain('aria-label="Draft the migration notes, Grok, Reading the schema, in progress"');
    expect(html).toContain('aria-label="Drop the extra pass, Grok, Cancelled, cancelled"');
    expect(html).toContain("4m ago");
    expect(html).not.toContain("<b>G</b>");
    expect(html).toContain("<b>Z</b>");
  });

  test("renders clickable overflow controls, distinct block/cancel badges, and strips scout- from fallback initials", () => {
    const blocked = toLedgerRow(task({ key: "b", phase: "completed", name: "scout-drover-10", model: "claude-opus-5-6", output: "BLOCK: PR #1054." }));
    const cancelled = toLedgerRow(task({ key: "c", phase: "cancelled", harness: null, name: "scout-platform-virgil-5" }));
    const html = draw([blocked, cancelled], { more: 4 });
    expect(html).toContain('class="l-block"');
    expect(html).toContain('class="l-stop"');
    expect(html).toContain("<b>V</b>");
    expect(html).toContain("<small>Opus</small>");
    expect(html).not.toContain("<small>scout-platform-virgil-5</small>");
    expect(html).toContain('data-key="more"');
    expect(html).toContain("Show 4 more");
    const expanded = draw(Array.from({ length: 6 }, (_, i) => toLedgerRow(task({ key: `t${i}` }))), { expanded: true });
    expect(expanded).toContain('data-key="less"');
    expect(expanded).toContain("Show fewer");
  });

  test("names the agent once, and not beside a title that already is its name", () => {
    expect(draw()).toContain("<small>builder</small>");
    expect(draw([toLedgerRow(task({ title: "builder" }))])).not.toContain("<small>");
  });

  test("a row opens under itself with the question, its options as text and links to Scout", () => {
    const html = draw([toLedgerRow(task({ questions: [question], canCancel: true }))], { open: "inv-1" });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("Cover Android?");
    expect(html).toContain("Yes / No · waiting 4m");
    expect(html).toContain('data-key="answer"');
    expect(html).toContain('data-key="cancel:flt-1-abc123"');
    expect(html).toContain("Open work");
    expect(html).toContain("Claude Code · build-host · abc123");
    expect(html).not.toMatch(/<button|<input|<form/u);
    expect(draw([toLedgerRow(task({ canCancel: true }))], { open: "inv-1", canCall: false })).not.toContain("cancel:");
  });

  test("escapes every string an agent can write", () => {
    const evil = `<img src=x onerror="a()">`;
    const row = toLedgerRow(task({
      title: evil, name: evil, harness: evil, host: evil, questions: [{ ...question, text: evil, options: [evil] }], parts: [part(evil, "waiting", evil), part(evil, "running")],
      steps: [{ kind: "assistant", summary: evil, ts: NOW }], key: evil,
    }));
    expect(draw([row, { ...row, mark: "done", said: evil }], { open: evil, notice: evil })).not.toContain("<img");
  });
});
