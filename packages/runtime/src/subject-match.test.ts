import { expect, test } from "bun:test";
import { subjectMatches, validSubject } from "./subject-match.js";

test("subjects match entire case-sensitive token paths", () => {
  for (const pattern of ["flight.a-1.completed", "flight.*.completed", "*.a-1.*", "flight.>", ">"])
    expect(subjectMatches(pattern, "flight.a-1.completed")).toBe(true);
  for (const pattern of ["Flight.>", "flight.*", "flight.a-1.completed.>", "*.completed", "flight.*.failed"])
    expect(subjectMatches(pattern, "flight.a-1.completed")).toBe(false);
  expect(subjectMatches("session.*.*.*.waiting_for_approval", "session.n.codex.s.waiting_for_approval")).toBe(true);
});

test("reject malformed, excessive and non-concrete subjects", () => {
  for (const value of ["", ".", ".a", "a.", "a..b", "a.>.b", "a.b*", "a.**", "a /", "a\n", "é", "x".repeat(129),
    "a.".repeat(16) + "b", Array(5).fill("b".repeat(110)).join(".")])
    expect(validSubject(value, true)).toBe(false);
  expect(validSubject("a".repeat(128))).toBe(true);
  expect(subjectMatches(">", "a.*")).toBe(false);
  expect(subjectMatches(">", "a.>")).toBe(false);
});
