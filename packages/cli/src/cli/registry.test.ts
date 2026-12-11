import { describe, expect, test } from "bun:test";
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
