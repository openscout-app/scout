import { describe, expect, test } from "bun:test";
import { parseAskCommandOptions } from "./options.ts";
import { parseReplyCommandOptions } from "./commands/reply.ts";
import { SCOUT_COMMAND_GRAMMAR } from "./registry-grammar.ts";
import { suggestScoutCommand, suggestScoutFlag, unknownScoutCommandMessage, unknownScoutFlagMessage } from "./registry.ts";

describe("unknown command teaching", () => {
  test("suggests a near miss", () => {
    expect(suggestScoutCommand("hsots")).toBe("hosts");
    expect(suggestScoutCommand("aks")).toBe("ask");
    expect(unknownScoutCommandMessage("chekc", "0.2.70")).toContain("Did you mean `scout check`?");
  });

  test("points far misses at the version and scout update", () => {
    expect(suggestScoutCommand("teleport")).toBeUndefined();
    const message = unknownScoutCommandMessage("teleport", "0.2.70");
    expect(message).toContain("This scout is 0.2.70");
    expect(message).toContain("scout update");
    expect(message.startsWith("unknown command: teleport")).toBe(true);
  });
});

describe("unknown flag teaching", () => {
  test("names the declared flag a near miss meant, with or without a value", () => {
    expect(suggestScoutFlag("ask", "--too")).toBe("--to");
    expect(suggestScoutFlag("ask", "--harnes=codex")).toBe("--harness");
    expect(suggestScoutFlag("ask", "--projct")).toBe("--project");
    expect(suggestScoutFlag("reply", "--reff")).toBe("--ref");
    expect(unknownScoutFlagMessage("ask", "--too")).toBe("unknown flag --too; did you mean --to? Run scout ask --help");
  });

  test("guesses nothing for a far miss, a tie, a declared flag or an unknown command", () => {
    expect(suggestScoutFlag("ask", "--message-file")).toBeUndefined();
    // --label and --labels are equally near.
    expect(suggestScoutFlag("ask", "--labelz")).toBeUndefined();
    expect(suggestScoutFlag("ask", "--to")).toBeUndefined();
    expect(suggestScoutFlag("no-such-command", "--to")).toBeUndefined();
    expect(unknownScoutFlagMessage("ask", "--message-file")).toBe("unknown flag --message-file; run scout ask --help");
  });
});

describe("flag table matches the parsers", () => {
  const tableFlags = (command: string) =>
    SCOUT_COMMAND_GRAMMAR[command]!.flags.split(/\s+/).filter(Boolean).map((flag) => ({ flag: flag.replace(/=$/, ""), takesValue: flag.endsWith("=") }));
  // Every `"--flag"` literal in a parser's own source. A flag the parser accepts but the table lacks shows up here.
  // `--context-root` is stripped by a shared prefix helper, outside parseAskCommandOptions' own source.
  const sourceFlags = (parser: Function, extra: string[] = []) =>
    [...new Set([...parser.toString().matchAll(/"(--[a-z][a-z0-9-]*)"/g)].map((match) => match[1]!).concat(extra))];
  const isUnknownFlag = (parse: () => unknown) => {
    try { parse(); return false; } catch (error) { return /^unknown flag /.test((error as Error).message); }
  };
  const parsers: Record<string, { parse: (args: string[]) => unknown; source: string[] }> = {
    ask: { parse: (args) => parseAskCommandOptions(args, "/tmp"), source: sourceFlags(parseAskCommandOptions, ["--context-root"]) },
    reply: { parse: (args) => parseReplyCommandOptions(args), source: sourceFlags(parseReplyCommandOptions) },
  };

  for (const [command, { parse, source }] of Object.entries(parsers)) {
    test(`${command}: every flag in the table is accepted by the parser`, () => {
      for (const { flag, takesValue } of tableFlags(command)) {
        expect([flag, isUnknownFlag(() => parse(takesValue ? [flag, "x", "body"] : [flag, "body"]))]).toEqual([flag, false]);
      }
    });
    test(`${command}: every flag the parser accepts is in the table`, () => {
      const declared = new Set(tableFlags(command).map(({ flag }) => flag));
      expect(source.filter((flag) => !declared.has(flag))).toEqual([]);
    });
  }
});
