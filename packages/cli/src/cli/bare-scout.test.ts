import { describe, expect, test } from "bun:test";
import { bareScoutAction, type BareScoutInput } from "./bare-scout.ts";

const terminal = (over: Partial<BareScoutInput> = {}): BareScoutInput => ({
  stdinIsTty: true,
  stdoutIsTty: true,
  outputMode: "plain",
  env: { TERM: "xterm-256color" },
  tuiAvailable: () => true,
  ...over,
});

describe("bare scout", () => {
  test("opens the TUI in an interactive terminal when it is ready", () => {
    expect(bareScoutAction(terminal())).toBe("tui");
  });

  test("prints help with the install hint when the TUI is not ready", () => {
    expect(bareScoutAction(terminal({ tuiAvailable: () => false }))).toBe("help-with-tui-hint");
  });

  test("prints help when either end is not a terminal", () => {
    expect(bareScoutAction(terminal({ stdoutIsTty: false }))).toBe("help");
    expect(bareScoutAction(terminal({ stdinIsTty: false }))).toBe("help");
  });

  test("prints help for --json, CI, SCOUT_NO_TUI and a dumb terminal", () => {
    expect(bareScoutAction(terminal({ outputMode: "json" }))).toBe("help");
    expect(bareScoutAction(terminal({ env: { CI: "true" } }))).toBe("help");
    expect(bareScoutAction(terminal({ env: { SCOUT_NO_TUI: "1" } }))).toBe("help");
    expect(bareScoutAction(terminal({ env: { TERM: "dumb" } }))).toBe("help");
  });

  test("treats empty, 0 and false as unset", () => {
    for (const value of ["", "0", "false"]) {
      expect(bareScoutAction(terminal({ env: { CI: value, SCOUT_NO_TUI: value } }))).toBe("tui");
    }
  });

  test("never asks whether the TUI is ready when help is certain", () => {
    let asked = false;
    bareScoutAction(terminal({ stdoutIsTty: false, tuiAvailable: () => ((asked = true), true) }));
    expect(asked).toBe(false);
  });
});
