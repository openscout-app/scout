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
});

describe("sameAntigravityPermissionMenu", () => {
  test("a key chosen on one read goes only to the same menu", () => {
    const a = readAntigravityPermissionMenu(CURL_MENU, 45)!;
    const moved = readAntigravityPermissionMenu(CURL_MENU.replace("> 1. Yes", "  1. Yes").replace("  4. No", "> 4. No"), 45)!;
    expect(sameAntigravityPermissionMenu(a, moved)).toBe(true);
    const other = readAntigravityPermissionMenu(CURL_MENU.replaceAll("example.com", "example.org"), 45)!;
    expect(sameAntigravityPermissionMenu(a, other)).toBe(false);
  });
});
