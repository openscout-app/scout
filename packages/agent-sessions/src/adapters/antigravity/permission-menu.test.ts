import { afterEach, describe, expect, test } from "bun:test";

import { registerSecretValue, resetSecretRegistryForTests } from "../../secret-redaction.js";

import { readAntigravityPermissionMenu, sameAntigravityPermissionMenu } from "./permission-menu.js";

// Captured from Antigravity CLI 1.5.19 (accept-edits mode), 2026-11-28.
const CURL_MENU = [
  "> Run exactly this shell command and nothing else: curl -sI https://example.com",
  "● Ran (curl -sI https://example.com) (ctrl+o to expand)",
  "Command",
  "────────────────────────────────────────",
  "Requesting permission for:",
  "   curl -sI https://example.com",
  "Run this command?",
  "> 1. Yes, run command",
  "  2. Yes, and always allow in this conversation for commands that start with 'curl -sI https://example.com'",
  "  3. Yes, and always allow for commands that start with 'curl -sI https://example.com' (Persist to settings.json)",
  "  4. No, cancel",
  "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
  "esc to cancel                                                    accept-edits · Gemini 4 Neon · high",
  "",
].join("\n");

// Fake stand-in value only. Never register a real credential here.
const FAKE_KEY = "fake-test-credential-value-0042";

const SUBAGENT_BASH_BANNER = [
  "│ self needs approval for Bash",
  "│",
  "│ ● Bash(ssh -o BatchMode=yes -o ConnectTimeout=5 worker.example.org \"rm -rf /tmp/soak-check",
  "│   && ps aux | grep -E 'demo|bun' | grep -v grep\")",
  "│",
  "│ ctrl+k approve · alt+j manage",
  "",
  ">",
  "",
  "● Agent(self: Wave 2 cleanup...) · Gemini 4 Neon   Reading file · 2m11s",
  "● Agent(self: Linux VM memory soak...) · Gemini 4 Neon   Blocked · Bash · 23m9s",
  "? for shortcuts                                         auto · Gemini 4 Neon · high · 4 subagent(s)",
  "",
].join("\n");

afterEach(() => resetSecretRegistryForTests());

describe("readAntigravityPermissionMenu", () => {
  test("reads Antigravity's own question, subject and options, in its words", () => {
    expect(readAntigravityPermissionMenu(CURL_MENU, 45)).toEqual({
      question: "Run this command?",
      subject: "curl -sI https://example.com",
      options: [
        { key: "1", label: "Yes, run command" },
        { key: "2", label: "Yes, and always allow in this conversation for commands that start with 'curl -sI https://example.com'" },
        { key: "3", label: "Yes, and always allow for commands that start with 'curl -sI https://example.com' (Persist to settings.json)" },
        { key: "4", label: "No, cancel" },
      ],
      selected: "1",
    });
  });

  test("joins an option that wrapped onto the next line", () => {
    const wrapped = CURL_MENU.replace(
      "  2. Yes, and always allow in this conversation for commands that start with 'curl -sI https://example.com'",
      "  2. Yes, and always allow in this conversation for commands\n     that start with 'curl -sI https://example.com'",
    );
    expect(readAntigravityPermissionMenu(wrapped, 45)?.options[1]?.label)
      .toBe("Yes, and always allow in this conversation for commands that start with 'curl -sI https://example.com'");
  });

  test("a menu that is no longer the end of the screen is not waiting", () => {
    const answered = `${CURL_MENU}● Ran (curl -sI https://example.com)\n>\n? for shortcuts      accept-edits · Gemini 4 Neon · high\n`;
    expect(readAntigravityPermissionMenu(answered, 45)).toBeNull();
  });

  test("only the visible rows count", () => {
    expect(readAntigravityPermissionMenu(CURL_MENU, 4)).toBeNull();
  });

  test("reads menus of other kinds the same way, without knowing their options", () => {
    const access = [
      "Requesting permission for:",
      "   /Users/art/notes/plan.md",
      "Allow access to this file?",
      "  1. Yes, allow access",
      "> 2. Yes, and always allow access to '/Users/art/notes' in this conversation",
      "  3. No, deny access",
      "  ↑/↓ Navigate",
      "esc to cancel",
    ].join("\n");
    expect(readAntigravityPermissionMenu(access, 20)).toEqual({
      question: "Allow access to this file?",
      subject: "/Users/art/notes/plan.md",
      options: [
        { key: "1", label: "Yes, allow access" },
        { key: "2", label: "Yes, and always allow access to '/Users/art/notes' in this conversation" },
        { key: "3", label: "No, deny access" },
      ],
      selected: "2",
    });
  });

  test("redacts secrets in the subject and the labels", () => {
    registerSecretValue(FAKE_KEY, "test");
    const secret = CURL_MENU.replaceAll("curl -sI https://example.com", `curl -H 'Authorization: Bearer ${FAKE_KEY}' https://example.com`);
    const menu = readAntigravityPermissionMenu(secret, 45)!;
    expect(menu.subject).not.toContain(FAKE_KEY);
    expect(menu.options[1]!.label).not.toContain(FAKE_KEY);
  });

  test("no numbered options, no question, or no footer: nothing is waiting", () => {
    expect(readAntigravityPermissionMenu("Run this command?\n  ↑/↓ Navigate\nesc to cancel", 10)).toBeNull();
    expect(readAntigravityPermissionMenu(CURL_MENU.replace("Run this command?", "Command line"), 45)).toBeNull();
    expect(readAntigravityPermissionMenu(CURL_MENU.replace(/esc to cancel.*\n/u, ""), 45)).toBeNull();
  });

  test("reads a live subagent approval banner with wrapped body, border, status rows, and shortcuts footer", () => {
    expect(readAntigravityPermissionMenu(SUBAGENT_BASH_BANNER, 45)).toEqual({
      question: "self needs approval for Bash",
      subject: "Bash(ssh -o BatchMode=yes -o ConnectTimeout=5 worker.example.org \"rm -rf /tmp/soak-check && ps aux | grep -E 'demo|bun' | grep -v grep\")",
      options: [
        { key: "ctrl+k", label: "Approve" },
        { key: "alt+j", label: "Manage" },
      ],
      selected: "ctrl+k",
    });
  });

  test("reads subagent banners with ASCII or omitted borders, bullet variants, and approve-only hints", () => {
    const asciiBorder = [
      "| research needs approval for Write",
      "| • Write(/tmp/example-notes.md)",
      "| ctrl+k approve",
      "────────",
      ">",
      "? for shortcuts                                         auto · Gemini 4 Neon · high",
    ].join("\n");
    expect(readAntigravityPermissionMenu(asciiBorder, 20)).toEqual({
      question: "research needs approval for Write",
      subject: "Write(/tmp/example-notes.md)",
      options: [{ key: "ctrl+k", label: "Approve" }],
      selected: "ctrl+k",
    });

    const borderless = [
      "research needs approval for WebFetch",
      "",
      "● WebFetch(https://example.com/status",
      "| jq .ok)",
      "",
      "ctrl+k approve • alt+j manage",
      ">",
    ].join("\n");
    expect(readAntigravityPermissionMenu(borderless, 20)).toEqual({
      question: "research needs approval for WebFetch",
      subject: "WebFetch(https://example.com/status | jq .ok)",
      options: [
        { key: "ctrl+k", label: "Approve" },
        { key: "alt+j", label: "Manage" },
      ],
      selected: "ctrl+k",
    });
  });

  test("redacts secrets in the subagent approval banner subject", () => {
    registerSecretValue(FAKE_KEY, "test");
    const secretBanner = SUBAGENT_BASH_BANNER.replace(
      "/tmp/soak-check",
      `/tmp/soak-check --token ${FAKE_KEY}`,
    );
    const menu = readAntigravityPermissionMenu(secretBanner, 45)!;
    expect(menu).not.toBeNull();
    expect(menu.subject).not.toContain(FAKE_KEY);
    expect(menu.question).toBe("self needs approval for Bash");
  });

  test("returns null when a subagent banner is dismissed or scrolled above normal output", () => {
    const dismissed = [
      ">",
      "",
      "● Agent(self: Wave 2 cleanup...) · Gemini 4 Neon   Reading file · 2m11s",
      "? for shortcuts                                         auto · Gemini 4 Neon · high · 1 subagent(s)",
    ].join("\n");
    expect(readAntigravityPermissionMenu(dismissed, 45)).toBeNull();

    const scrolledAboveProse = [
      "│ self needs approval for Bash",
      "│",
      "│ ● Bash(git status)",
      "│",
      "│ ctrl+k approve · alt+j manage",
      "",
      "● Ran (git status)",
      "Working tree is clean.",
      ">",
      "? for shortcuts                                         auto · Gemini 4 Neon · high",
    ].join("\n");
    expect(readAntigravityPermissionMenu(scrolledAboveProse, 45)).toBeNull();

    const scrolledAboveUserTurn = [
      "│ self needs approval for Bash",
      "│ ● Bash(git status)",
      "│ ctrl+k approve · alt+j manage",
      "> run the test suite next",
      "? for shortcuts                                         auto · Gemini 4 Neon · high",
    ].join("\n");
    expect(readAntigravityPermissionMenu(scrolledAboveUserTurn, 45)).toBeNull();

    // Header scrolled out of the visible viewport rows.
    expect(readAntigravityPermissionMenu(SUBAGENT_BASH_BANNER, 8)).toBeNull();
  });

  test("prefers a live numbered menu over an older subagent banner higher up", () => {
    const combined = `${SUBAGENT_BASH_BANNER}\n${CURL_MENU}`;
    const menu = readAntigravityPermissionMenu(combined, 60);
    expect(menu?.question).toBe("Run this command?");
    expect(menu?.options[0]).toEqual({ key: "1", label: "Yes, run command" });
  });
});

describe("sameAntigravityPermissionMenu", () => {
  test("a key chosen on one read goes only to the same menu", () => {
    const a = readAntigravityPermissionMenu(CURL_MENU, 45)!;
    const moved = readAntigravityPermissionMenu(CURL_MENU.replace("> 1. Yes", "  1. Yes").replace("  4. No", "> 4. No"), 45)!;
    expect(sameAntigravityPermissionMenu(a, moved)).toBe(true);
    const other = readAntigravityPermissionMenu(CURL_MENU.replaceAll("example.com", "example.org"), 45)!;
    expect(sameAntigravityPermissionMenu(a, other)).toBe(false);
  });

  test("treats identical subagent banners as the same menu even as status timers tick", () => {
    const a = readAntigravityPermissionMenu(SUBAGENT_BASH_BANNER, 45)!;
    const ticked = readAntigravityPermissionMenu(
      SUBAGENT_BASH_BANNER.replace("2m11s", "2m18s").replace("23m9s", "23m16s"),
      45,
    )!;
    expect(sameAntigravityPermissionMenu(a, ticked)).toBe(true);

    const otherCmd = readAntigravityPermissionMenu(
      SUBAGENT_BASH_BANNER.replace("/tmp/soak-check", "/tmp/other-check"),
      45,
    )!;
    expect(sameAntigravityPermissionMenu(a, otherCmd)).toBe(false);

    const otherTool = readAntigravityPermissionMenu(
      SUBAGENT_BASH_BANNER.replace("self needs approval for Bash", "research needs approval for Write"),
      45,
    )!;
    expect(sameAntigravityPermissionMenu(a, otherTool)).toBe(false);

    const approveOnly = readAntigravityPermissionMenu(
      SUBAGENT_BASH_BANNER.replace("ctrl+k approve · alt+j manage", "ctrl+k approve"),
      45,
    )!;
    expect(sameAntigravityPermissionMenu(a, approveOnly)).toBe(false);
  });
});
