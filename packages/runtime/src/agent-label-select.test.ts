import { describe, expect, test } from "bun:test";
import {
  deriveAgentLabelAliases,
  deriveAgentLabels,
  formatAgentLabels,
  LabelSelectorError,
  matchesSelector,
  parseLabelSelector,
} from "./agent-label-select.js";

const reviewer = deriveAgentLabels({
  host: "Mini",
  hostId: "node-1",
  harness: "claude",
  projectRoot: "/repos/scout-platform/",
  branch: "feat/agents-call",
  state: "idle",
  labels: ["team:studio", "managed", "Role:Reviewer"],
});

describe("parseLabelSelector", () => {
  test("parses AND, OR, NOT, presence and wildcard terms", () => {
    expect(parseLabelSelector("  host:mini,studio   !state:offline team *").terms).toEqual([
      { kind: "values", key: "host", values: ["mini", "studio"], negate: false },
      { kind: "values", key: "state", values: ["offline"], negate: true },
      { kind: "present", key: "team", negate: false },
      { kind: "all", negate: false },
    ]);
  });

  test("keeps colons inside values and lowercases keys", () => {
    expect(parseLabelSelector("Branch:feat/x:y").terms[0]).toEqual({ kind: "values", key: "branch", values: ["feat/x:y"], negate: false });
  });

  test("rejects empty selectors and malformed terms", () => {
    expect(() => parseLabelSelector("   ")).toThrow(LabelSelectorError);
    expect(() => parseLabelSelector("!*")).toThrow(LabelSelectorError);
    expect(() => parseLabelSelector("host:")).toThrow(/no value/);
    expect(() => parseLabelSelector("!")).toThrow(LabelSelectorError);
    expect(() => parseLabelSelector(":x")).toThrow(/empty key/);
    expect(() => parseLabelSelector("ho$t:x")).toThrow(/invalid key/);
  });
});

describe("deriveAgentLabels", () => {
  test("derives built-ins and splits stored labels", () => {
    expect(formatAgentLabels(reviewer)).toEqual([
      "branch:feat/agents-call",
      "harness:claude",
      "host:mini",
      "managed",
      "project:scout-platform",
      "role:reviewer",
      "state:idle",
      "team:studio",
    ]);
  });

  test("host falls back to the node id when the node has no name", () => {
    expect(formatAgentLabels(deriveAgentLabels({ hostId: "node-9" }))).toEqual(["host:node-9"]);
  });

  test("omits unknown facts", () => {
    expect(formatAgentLabels(deriveAgentLabels({ harness: "codex" }))).toEqual(["harness:codex"]);
  });
});

describe("matchesSelector", () => {
  const match = (selector: string) => matchesSelector(parseLabelSelector(selector), reviewer);

  test("AND across terms, OR within a key", () => {
    expect(match("host:mini harness:claude")).toBe(true);
    expect(match("host:studio,mini")).toBe(true);
    expect(match("host:mini harness:codex")).toBe(false);
  });

  test("NOT, presence, wildcard and case-insensitivity", () => {
    expect(match("!state:offline,stopped")).toBe(true);
    expect(match("!harness:claude")).toBe(false);
    expect(match("managed team")).toBe(true);
    expect(match("!managed")).toBe(false);
    expect(match("branch")).toBe(true);
    expect(match("missing")).toBe(false);
    expect(match("*")).toBe(true);
    expect(match("HOST:MINI role:REVIEWER")).toBe(true);
    expect(match("project:scout-platform branch:feat/agents-call")).toBe(true);
  });

  test("host terms also match the node id through aliases", () => {
    const aliases = deriveAgentLabelAliases({ hostId: "node-1" });
    const selectWith = (selector: string) => matchesSelector(parseLabelSelector(selector), reviewer, aliases);
    expect(match("host:node-1")).toBe(false);
    expect(selectWith("host:node-1")).toBe(true);
    expect(selectWith("host:NODE-1 harness:claude")).toBe(true);
    expect(selectWith("!host:node-1")).toBe(false);
    expect(selectWith("host:node-2")).toBe(false);
  });

  test("a bare tag does not satisfy a value term", () => {
    expect(match("managed:yes")).toBe(false);
  });
});
