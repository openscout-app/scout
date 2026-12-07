import { describe, expect, test } from "bun:test";
import { bareScoutAction, type BareScoutInput } from "./bare-scout.ts";

const terminal = (over: Partial<BareScoutInput> = {}): BareScoutInput => ({
  stdinIsTty: true,
  stdoutIsTty: true,
  outputMode: "plain",
  env: { TERM: "xterm-256color" },
  ...over,
});

describe("bare scout", () => {
  test("opens the guide in an interactive terminal", () => {
    expect(bareScoutAction(terminal())).toBe("guide");
  });

  test("opens the guide off a terminal too, where it reads line by line", () => {
    expect(bareScoutAction(terminal({ stdoutIsTty: false }))).toBe("guide");
    expect(bareScoutAction(terminal({ stdinIsTty: false }))).toBe("guide");
    expect(bareScoutAction(terminal({ env: { CI: "true", TERM: "dumb" } }))).toBe("guide");
  });

  test("prints help only when asked: --json or SCOUT_NO_GUIDE", () => {
    expect(bareScoutAction(terminal({ outputMode: "json" }))).toBe("help");
    expect(bareScoutAction(terminal({ env: { SCOUT_NO_GUIDE: "1" } }))).toBe("help");
  });

  test("treats empty, 0 and false as unset", () => {
    for (const value of ["", "0", "false"]) {
      expect(bareScoutAction(terminal({ env: { SCOUT_NO_GUIDE: value } }))).toBe("guide");
    }
  });
});
