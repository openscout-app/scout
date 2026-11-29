import { describe, expect, test } from "bun:test";

import { editSettingsText, jsonEqual, parseSettingsText } from "./settings-text.js";

describe("parseSettingsText", () => {
  test("accepts comments and trailing commas", () => {
    expect(parseSettingsText('{ /* a */ "model": "opus", // b\n}')).toEqual({ model: "opus" });
  });

  test("treats empty text as an empty object", () => {
    expect(parseSettingsText("  \n")).toEqual({});
  });

  test("rejects broken text", () => {
    expect(() => parseSettingsText('{ "model": ')).toThrow(SyntaxError);
  });
});

describe("editSettingsText", () => {
  const text = '{\n    // note\n    "a":   1,\n    "list": [ 1, 2 ],\n    "keep": { "x": true }\n}\n';
  const before = parseSettingsText(text);

  test("appends, removes and replaces without touching other bytes", () => {
    const next = { a: 2, list: [1, 2, 3], keep: { x: true }, added: "y" };
    const out = editSettingsText(text, before, next);
    expect(jsonEqual(parseSettingsText(out), next)).toBe(true);
    expect(out).toContain("    // note\n");
    expect(out).toContain('"list": [ 1, 2,3 ]');
    expect(out).toContain('"keep": { "x": true },"added": "y"');
  });

  test("an append followed by its removal gives back the same text", () => {
    const grown = editSettingsText(text, before, { a: 1, list: [1, 2, { s: 1 }], keep: { x: true }, extra: [] });
    expect(editSettingsText(grown, parseSettingsText(grown), before)).toBe(text);
  });

  test("removing the only property also removes its trailing comma without disturbing comments", () => {
    const text = '{\n  // before\n  "hooks": {} /* keep, too */, // after\n}\n';
    expect(editSettingsText(text, parseSettingsText(text), {})).toBe('{\n  // before\n   /* keep, too */ // after\n}\n');
  });

  test("ignores key order when nothing else changed", () => {
    expect(editSettingsText(text, before, { keep: { x: true }, list: [1, 2], a: 1 })).toBe(text);
  });

  test("writes fresh JSON when there was no text", () => {
    expect(editSettingsText(null, {}, { a: 1 })).toBe('{\n  "a": 1\n}\n');
  });
});
