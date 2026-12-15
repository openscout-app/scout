import { describe, expect, test } from "bun:test";
import { detectEndOfTurnAsk, formatEndOfTurnAsk } from "./session-turn-ask.js";

describe("detectEndOfTurnAsk", () => {
  test("reads a direct question that ends the reply", () => {
    const ask = detectEndOfTurnAsk("The migration is written and tests pass.\n\nWant me to open the pull request now?");
    expect(ask).toEqual({ kind: "question", text: "Want me to open the pull request now?" });
    expect(formatEndOfTurnAsk(ask!)).toEqual(["Awaiting answer: Want me to open the pull request now?"]);
  });

  test("takes the last question in the final paragraph", () => {
    const ask = detectEndOfTurnAsk("Done with the parser. Should I also port the Codex reader? Otherwise I will stop here.");
    expect(ask).toEqual({ kind: "question", text: "Should I also port the Codex reader?" });
  });

  test("an answer after a question resolves it, but a new final question still counts", () => {
    expect(detectEndOfTurnAsk("Is it fixed? Yes, all tests pass.")).toBeNull();
    expect(detectEndOfTurnAsk("Why did it fail? The cache was stale.")).toBeNull();
    expect(detectEndOfTurnAsk("Is it fixed? Yes. Should I merge?")).toEqual({
      kind: "question", text: "Should I merge?",
    });
  });

  test("reads numbered options after a question as a choice", () => {
    const ask = detectEndOfTurnAsk([
      "Two ways to store the cursor.",
      "",
      "Which do you prefer?",
      "1. Keep it in SQLite next to the projection",
      "2. **Write it to a sidecar file**",
    ].join("\n"));
    expect(ask).toEqual({
      kind: "choice",
      text: "Which do you prefer?",
      options: ["Keep it in SQLite next to the projection", "Write it to a sidecar file"],
    });
    expect(formatEndOfTurnAsk(ask!)).toEqual([
      "Awaiting choice: Which do you prefer? (Keep it in SQLite next to the projection | Write it to a sidecar file)",
    ]);
  });

  test("reads lettered options before a closing question as a choice", () => {
    const ask = detectEndOfTurnAsk("A) ship behind a flag\nB) ship to everyone\n\nWhich one should I do?");
    expect(ask?.kind).toBe("choice");
    expect(ask && ask.kind === "choice" ? ask.options : []).toEqual(["ship behind a flag", "ship to everyone"]);
  });

  test("an explicit Blocker line wins over a trailing question", () => {
    const ask = detectEndOfTurnAsk("Build is red.\n\n**Blocker:** the signing key is missing from the keychain.\n\nCan you add it?");
    expect(ask).toEqual({
      kind: "stated_blocker",
      text: "the signing key is missing from the keychain.",
      blockers: ["the signing key is missing from the keychain."],
    });
    expect(formatEndOfTurnAsk(ask!)).toEqual(["Blocker: the signing key is missing from the keychain."]);
  });

  test("No access is a blocker, not a report of no blockers", () => {
    expect(detectEndOfTurnAsk("Blocker: No access to the repo.")).toEqual({
      kind: "stated_blocker",
      text: "No access to the repo.",
      blockers: ["No access to the repo."],
    });
  });

  test("ignores empty blocker lines", () => {
    expect(detectEndOfTurnAsk("Blocker: No.")).toBeNull();
    expect(detectEndOfTurnAsk("Blockers: No blockers remaining.")).toBeNull();
    expect(detectEndOfTurnAsk("Shipped.\n\nBlockers: none")).toBeNull();
    expect(detectEndOfTurnAsk("- Blocked on: n/a\nAll green.")).toBeNull();
  });

  test("ignores questions inside code and earlier paragraphs", () => {
    expect(detectEndOfTurnAsk("Fixed it.\n\n```ts\nconst ok = ready ? 1 : 2; // why?\n```")).toBeNull();
    expect(detectEndOfTurnAsk("Why did it fail? The cache was stale.\n\nCleared the cache and reran; all tests pass.")).toBeNull();
    expect(detectEndOfTurnAsk("Renamed `isReady?` to `ready`.")).toBeNull();
  });

  test("a plain summary or bullet list is not an ask", () => {
    expect(detectEndOfTurnAsk("- Added the schema\n- Wired the route\n- Tests pass")).toBeNull();
    expect(detectEndOfTurnAsk("")).toBeNull();
    expect(detectEndOfTurnAsk(null)).toBeNull();
  });
});
