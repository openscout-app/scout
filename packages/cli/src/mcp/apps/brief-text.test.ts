import { expect, test } from "bun:test";
import { briefNotice, commandName, humanText, newWords, placeOf, sameText, shortPaths, splitLead } from "./brief-text.ts";

test("keeps a person's words and drops only Scout's delivery wrapping", () => {
  expect(humanText("⌖ Sample (@sample) → agent (@a) · ask:abc123 › Fix delivery: retry it. delivery: rou…")).toBe("Fix delivery: retry it.");
  // The brief's length limit can cut the delivery line at any letter.
  const line = "delivery: routed · session: continuing session <!-- SCOUT BROKER REPLY MODE -->";
  for (let cut = 1; cut <= line.length; cut += 1) {
    expect(humanText(`⌖ Sample (@sample) → agent (@a) · ask:abc123 › Fix delivery: retry it. ${line.slice(0, cut)}…`)).toBe("Fix delivery: retry it.");
  }
  // Words that only look like the start of that line are the person's.
  expect(humanText("⌖ A → B · ask:abc123 › Fix delivery: ret…")).toBe("Fix delivery: ret…");
  expect(humanText("⌖ A → B · ask:abc123 › Compare options c and d")).toBe("Compare options c and d");
  expect(humanText("⌖ A → B · ask:abc123 › Tidy the parser delive…")).toBe("Tidy the parser…");
  expect(humanText("⌖ Sample Host (@sample) → sample-ag…")).toBeNull();
  expect(humanText("Tidy the parser. (From sample.main through Scout. When you are done, send your answer.)")).toBe("Tidy the parser.");
  expect(humanText("Tidy the parser. (Via Scout. Your final answer is the reply.) Scout task inv-1")).toBe("Tidy the parser.");
  expect(humanText("Tidy the parser. (From unverified sender operator through Scout. FYI. No reply needed.)")).toBe("Tidy the parser.");
  expect(humanText("Keep (From @peer through Scout.) in this line.")).toBe("Keep (From @peer through Scout.) in this line.");
  expect(humanText("⌖talkie should show the route")).toBe("⌖talkie should show the route");
  expect(humanText("[redacted] [redacted]")).toBeNull();
  expect(humanText("Rotate [redacted] first")).toBe("Rotate [redacted] first");
});

test("shortens paths without touching other text, sibling folders or redaction marks", () => {
  const cwd = "/Users/sample/dev/worktrees/app";
  expect(shortPaths(`cd ${cwd} && bun test ~/dev/worktrees/app/src/a.test.ts`, [cwd])).toBe("bun test src/a.test.ts");
  expect(shortPaths(`git -C ${cwd}-next status`, [cwd])).toBe("git -C …/app-next status");
  expect(shortPaths("curl https://example.com/Users/a/b/c/d | sed s/tmp/x/", [cwd])).toBe("curl https://example.com/Users/a/b/c/d | sed s/tmp/x/");
  expect(shortPaths("cat /private/tmp/app/one/two.log", ["/tmp"])).toBe("cat …/two.log");
  expect(shortPaths("cat ~/one/[redacted]/three/four.txt", [cwd])).toBe("cat ~/one/[redacted]/three/four.txt");
});

test("names a place once and only merges texts that repeat each other", () => {
  expect(placeOf("fix-handoff", "fix/handoff")).toEqual({ repo: null, branch: "fix/handoff" });
  expect(placeOf("app-fix-handoff", "fix/handoff")).toEqual({ repo: "app-fix-handoff", branch: null });
  expect(placeOf("app", "fix/app")).toEqual({ repo: "app", branch: "fix/app" });
  expect(sameText("Repair the migration and re…", "Repair the migration and rerun the suite.")).toBe(true);
  expect(sameText("Repair", "Repair the migration")).toBe(false);
  // An update that opens with the title keeps what it adds.
  expect(newWords("Repair the index. I found a blocker in the index.", "Repair the index")).toBe("I found a blocker in the index.");
  expect(newWords("Repair the index files before the cache.", "Repair the index")).toBe("Repair the index files before the cache.");
  expect(newWords("Repair the migration and rerun it. One case is left.", "Repair the migration and re…")).toBe("Repair the migration and rerun it. One case is left.");
  expect(newWords("Repair the index.", "Repair the index")).toBeNull();
});

test("sets the opening statement apart from a long update", () => {
  const rest = "Then the notes follow. ".repeat(8).trim();
  expect(splitLead(`Done. The retry keeps its receipt now. ${rest}`)).toEqual(["Done. The retry keeps its receipt now.", rest]);
  expect(splitLead("Done. Short enough to read whole.")).toEqual(["Done. Short enough to read whole.", null]);
});

test("reads commands and blockers without rewording what the operator must decide", () => {
  expect(commandName("CI=1 bun run check --quiet && echo ok")).toBe("bun run check");
  expect(commandName("git -C …/example --no-pager grep -lniE \"one|two\" src")).toBe("git grep");
  expect(commandName("cd \"/tmp/other app\" && bun test src/deep/a.test.ts")).toBe("bun test a.test.ts");
  expect(commandName("for file in *; do echo $file; done")).toBe("a script");
  expect(briefNotice("Awaiting choice: Which store? (SQLite | Files)", false)).toEqual({ label: "Question for you", text: "Which store? (SQLite | Files)", tone: "ask" });
  expect(briefNotice("Failed to connect to the model", true)).toEqual({ label: null, text: "Failed to connect to the model", tone: "bad" });
  expect(briefNotice("The model stream closed", true)).toEqual({ label: null, text: "The model stream closed", tone: "bad" });
});
