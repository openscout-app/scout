import { required } from "./errors.ts";
import { expect, test } from "bun:test";
import { parseAskCommandOptions } from "./options.ts";
import { parseReplyCommandOptions } from "./commands/reply.ts";
import { removedScoutVerbError, REMOVED_SCOUT_VERBS } from "./removed-verbs.ts";
import { findScoutCommandRegistration } from "./registry.ts";
import { loadScoutCommandHandler } from "./commands/index.ts";

test.each([...REMOVED_SCOUT_VERBS])("removed %s is reserved and never reaches implicit ask", async verb => {
  expect(findScoutCommandRegistration(verb)).toBeDefined();
  const args = ["--to", "worker", "body with 'quotes' and $HOME; echo bad"];
  const error = required(removedScoutVerbError(verb, args), "removedScoutVerbError");
  expect(error.message).toContain("Nothing was sent");
  expect(error.message).toMatch(/scout (ask|notify)/);
  expect(error.message).toContain("$HOME; echo bad");
  const handler = await loadScoutCommandHandler(verb);
  await expect(handler({} as Parameters<typeof handler>[0], args)).rejects.toThrow("was removed");
});

test("tell ref prints every interpretation without guessing or changing the payload", () => {
  const error = required(removedScoutVerbError("tell", ["--ref=inv-1", "result and spaces"]), "removedScoutVerbError");
  expect(error.message).toContain("scout reply --ref=inv-1 'result and spaces'");
  expect(error.message).toContain("scout reply --progress --ref=inv-1 'result and spaces'");
  expect(error.message).toContain("scout ask --ref=inv-1 'result and spaces'");
});
test("removed commands rewrite flags and preserve image/options", () => {
  expect(removedScoutVerbError("notify", ["--message", "down"])).toBeNull();
  expect(required(removedScoutVerbError("speak", ["--message", "down", "--speak"]), "removedScoutVerbError").message)
    .toContain("scout notify down");
  expect(required(removedScoutVerbError("operator", ["--question", "Deploy?", "--option", "yes"]), "removedScoutVerbError").message)
    .toContain("scout ask --operator 'Deploy?' --option yes");
  expect(required(removedScoutVerbError("send", ["--tracked", "--to", "worker", "review"]), "removedScoutVerbError").message)
    .toContain("scout ask --to worker review");
});
test("strict parsing rejects unknown flags and accepts a literal flag after --", () => {
  expect(() => parseAskCommandOptions(["--to", "worker", "--message-file", "brief.md"], "/repo")).toThrow("unknown flag");
  expect(parseAskCommandOptions(["--to", "worker", "--", "--message-file"], "/repo").message).toBe("--message-file");
  expect(() => parseReplyCommandOptions(["--ref", "inv-1", "--typo", "done"])).toThrow("unknown flag");
});
test("a mistyped flag names the flag that was meant", () => {
  expect(() => parseAskCommandOptions(["--too", "worker", "review"], "/repo")).toThrow("unknown flag --too; did you mean --to? Run scout ask --help");
  expect(() => parseReplyCommandOptions(["--reff", "inv-1", "done"])).toThrow("unknown flag --reff; did you mean --ref? Run scout reply --help");
  expect(() => parseAskCommandOptions(["--to", "worker", "--message-file", "brief.md"], "/repo")).toThrow("unknown flag --message-file; run scout ask --help");
});
test("repeated recipients are independent routes, not last-value-wins", () => {
  expect(parseAskCommandOptions(["--to", "a", "--to=b", "review"], "/repo").targets).toEqual(["a", "b"]);
  expect(() => parseAskCommandOptions(["--to", "a", "--ref", "inv-1", "review"], "/repo")).toThrow("exactly one");
});
test.each([
  ["--to", "a", "--permission", "--because", "deploy blocked", "review"],
  ["--operator", "--fyi", "--option", "yes", "review"],
  ["--channel", "shared", "review"],
  ["--ref", "inv-1", "--harness", "codex", "review"],
  ["--continue", "inv-1", "--continue-for", "parent", "review"],
  ["--fyi", "--project", "/repo", "review"],
  ["--operator", "--permission", "--default-action", "yes", "review"],
].map(args => [args]))("invalid ask flags %#", (args) => {
  expect(() => parseAskCommandOptions(args, "/repo")).toThrow();
});
test("reply is final by default; progress and failure stay typed and out of body", () => {
  expect(parseReplyCommandOptions(["--ref", "inv-1", "done"])).toMatchObject({ ref: "inv-1", body: "done" });
  expect(parseReplyCommandOptions(["--ref", "inv-1", "--progress", "testing"])).toMatchObject({ progress: true, body: "testing" });
  expect(parseReplyCommandOptions(["--ref", "inv-1", "--failed", "broken"])).toMatchObject({ failed: true, body: "broken" });
  expect(() => parseReplyCommandOptions(["--ref", "inv-1", "--progress", "--failed", "broken"])).toThrow();
  expect(() => parseReplyCommandOptions(["done"])).toThrow();
});
test("--waiting-on records a typed blocker from the reply's first line", () => {
  expect(parseReplyCommandOptions(["--ref", "inv-1", "--waiting-on", "permission", "--waiting-ref=permission-1", "Waiting on operator\nto approve rm"]))
    .toMatchObject({ waitingOn: { kind: "permission", summary: "Waiting on operator", requestRef: "permission-1" } });
  expect(() => parseReplyCommandOptions(["--ref", "inv-1", "--waiting-on", "deploy", "blocked"])).toThrow("--waiting-on");
  expect(() => parseReplyCommandOptions(["--ref", "inv-1", "--waiting-on", "review", "--progress", "blocked"])).toThrow("cannot be combined");
  expect(() => parseReplyCommandOptions(["--ref", "inv-1", "--waiting-ref", "x", "blocked"])).toThrow("requires --waiting-on");
  expect(() => parseReplyCommandOptions(["--to", "msg-1", "--waiting-on", "review", "blocked"])).toThrow("require --ref");
});

test("--point is repeatable and typed; a bad point fails before sending", () => {
  expect(parseReplyCommandOptions(["--ref", "inv-1", "--point", "claim: A queue first", "--point=dispute[re=msg-1#2,about=sequence]: One is enough", "rebuttal"]))
    .toMatchObject({ body: "rebuttal", points: [{ stance: "claim", text: "A queue first" },
      { stance: "dispute", text: "One is enough", re: "msg-1#2", about: "sequence" }] });
  expect(() => parseReplyCommandOptions(["--ref", "inv-1", "--point", "ponder: x", "body"])).toThrow("stance must be one of");
  expect(() => parseReplyCommandOptions(["--ref", "inv-1", "--point"])).toThrow("--point needs a value");
});

test("missing values do not consume another flag and implicit asks are strict too", async () => {
  for (const flag of ["--ref", "--harness", "--project", "--request-id"]) {
    expect(() => parseAskCommandOptions([flag, "--fyi", "news"], "/repo")).toThrow("value");
  }
  const { parseImplicitAskCommandOptions } = await import("./options.ts");
  expect(() => parseImplicitAskCommandOptions(["@worker", "--message-file", "brief.md"], "/repo")).toThrow("unknown flag");
  expect(() => parseImplicitAskCommandOptions(["--to", "worker", "--permission", "review"], "/repo")).toThrow("--permission requires --operator");
});

test("--subject names a shown render on an operator ask, and only there", () => {
  const item = "e".repeat(64), show = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
  expect(parseAskCommandOptions(["--operator", "--subject", `show:${item}:${show}`, "Ship this, or cut section 4?"], "/repo").task)
    .toMatchObject({ operator: true, subject: { kind: "show", itemId: item, showId: show } });
  expect(() => parseAskCommandOptions(["--to", "worker", "--subject", `show:${item}:${show}`, "review"], "/repo")).toThrow("--subject requires --operator");
  expect(() => parseAskCommandOptions(["--operator", "--subject", "show:abc", "review"], "/repo")).toThrow("--subject takes show:<itemId>:<showId>");
  expect(() => parseAskCommandOptions(["--operator", "--subject", `show:${item}:${show}`, "--subject", `show:${item}:${show}`, "review"], "/repo")).toThrow("only once");
});
test("an agent ask accepts a reason and --notify without --operator", () => {
  expect(parseAskCommandOptions(["--to", "worker", "--because", "the build is red", "rerun checks"], "/repo").task)
    .toMatchObject({ because: "the build is red" });
  expect(parseAskCommandOptions(["--to", "worker", "--notify", "review"], "/repo").task).toMatchObject({ notify: true });
});


test("successors on another host require an explicit project on that host", () => {
  expect(() => parseAskCommandOptions(["--continue", "inv-1", "--on", "peer", "review"], "/repo")).toThrow("needs --project");
  expect(parseAskCommandOptions(["--continue", "inv-1", "--on", "peer", "--project", "~/repo", "review"], "/repo").projectPath).toBe("~/repo");
});


test("speak tombstone explains that speech is controlled by the recipient device", () => {
  expect(required(removedScoutVerbError("speak", ["hello"]), "removedScoutVerbError").message).toContain("Sender-controlled speech was removed");
});
