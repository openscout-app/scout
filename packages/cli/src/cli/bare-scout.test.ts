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

  test("prints help when either end is not a terminal", () => {
    expect(bareScoutAction(terminal({ stdoutIsTty: false }))).toBe("help");
    expect(bareScoutAction(terminal({ stdinIsTty: false }))).toBe("help");
  });

  test("prints help for --json, CI, SCOUT_NO_GUIDE and a dumb terminal", () => {
    expect(bareScoutAction(terminal({ outputMode: "json" }))).toBe("help");
    expect(bareScoutAction(terminal({ env: { CI: "true" } }))).toBe("help");
    expect(bareScoutAction(terminal({ env: { SCOUT_NO_GUIDE: "1" } }))).toBe("help");
    expect(bareScoutAction(terminal({ env: { TERM: "dumb" } }))).toBe("help");
  });

  test("treats empty, 0 and false as unset", () => {
    for (const value of ["", "0", "false"]) {
      expect(bareScoutAction(terminal({ env: { CI: value, SCOUT_NO_GUIDE: value } }))).toBe("guide");
    }
  });
});
