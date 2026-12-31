import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import {
  CLUE_LIMITS,
  CLUE_SCHEMA,
  clueChangedPaths,
  clueVerdict,
  defaultClueExpiryMs,
  formatClueScope,
  normalizeCluePath,
  parseClue,
  parseClueScope,
  serializeClue,
  validateClue,
  type ScoutClue,
} from "./clue.js";

const REVISION = "802a47a6c1b2c3d4e5f60718293a4b5c6d7e8f90";
const OTHER_REVISION = "111122223333444455556666777788889999aaaa";
const SHA256_REVISION = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const WRITTEN = Date.parse("2026-12-23T21:10:00-05:00");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const EXAMPLE = `---
schema: scout.clue/v1
scope: project                  # project | task:<id> | role:<slug>
project: github.com/example/widgets
branch: fix-session-route
revision: ${REVISION}           # full object id the clue was true at
paths: [packages/runtime/src/ask-context.ts]
author: { harness: claude, agent: lead, session: "relay:lead#1" }
trust: agent                    # operator | receipt | agent
source: [task:inv-4821, commit:802a47a6]
written: 2026-12-23T21:10:00-05:00
expires: 2026-12-30T21:10:00-05:00
---
**Cut:** resolving the origin from the return transport. Do not retry it.
**Next:** add the failing test first.
`;

function fields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: CLUE_SCHEMA,
    scope: "project",
    project: "github.com/example/widgets",
    branch: "fix-session-route",
    revision: REVISION,
    paths: ["packages/runtime/src/ask-context.ts"],
    author: { harness: "claude", agent: "lead" },
    trust: "agent",
    source: ["task:inv-4821"],
    written: "2026-12-23T21:10:00-05:00",
    expires: "2026-12-30T21:10:00-05:00",
    body: "**Cut:** the return transport.",
    ...overrides,
  };
}

function clue(overrides: Record<string, unknown> = {}): ScoutClue {
  const result = validateClue(fields(overrides));
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.clue;
}

function errorsOf(overrides: Record<string, unknown>): string[] {
  const result = validateClue(fields(overrides));
  return result.ok ? [] : result.errors;
}

describe("parseClue", () => {
  test("reads the documented file", () => {
    const result = parseClue(EXAMPLE);
    expect(result).toEqual({
      ok: true,
      clue: {
        schema: CLUE_SCHEMA,
        scope: { kind: "project" },
        project: "github.com/example/widgets",
        branch: "fix-session-route",
        objectFormat: "sha1",
        revision: REVISION,
        paths: ["packages/runtime/src/ask-context.ts"],
        author: { harness: "claude", agent: "lead", session: "relay:lead#1" },
        trust: "agent",
        source: ["task:inv-4821", "commit:802a47a6"],
        writtenAt: WRITTEN,
        expiresAt: WRITTEN + 7 * DAY,
        body: "**Cut:** resolving the origin from the return transport. Do not retry it.\n**Next:** add the failing test first.",
      },
    });
  });

  test("reads block lists, quoted values, CRLF and a byte order mark", () => {
    const text = [
      "\uFEFF---",
      "schema: scout.clue/v1",
      "scope: task:inv-4821",
      "project: 'github.com/example/widgets'",
      `revision: ${SHA256_REVISION}`,
      "paths:",
      "  - src/a.ts",
      '  - "src/with, comma.ts"',
      "  - ./src/dir/",
      "author: { harness: codex }",
      "written: 2026-12-23T21:10:00Z",
      "---",
      "Body # not a comment",
    ].join("\r\n");
    const result = parseClue(text);
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(result.clue.scope).toEqual({ kind: "task", id: "inv-4821" });
    expect(result.clue.objectFormat).toBe("sha256");
    expect(result.clue.paths).toEqual(["src/a.ts", "src/with, comma.ts", "src/dir"]);
    expect(result.clue.author).toEqual({ harness: "codex", agent: null, session: null });
    expect(result.clue.trust).toBe("agent");
    expect(result.clue.branch).toBeNull();
    expect(result.clue.source).toEqual([]);
    expect(result.clue.body).toBe("Body # not a comment");
  });

  test("defaults expiry to 72 hours for a task clue and 7 days otherwise", () => {
    expect(clue({ scope: "task:t-1", expires: undefined }).expiresAt).toBe(WRITTEN + 72 * HOUR);
    expect(clue({ scope: "project", expires: undefined }).expiresAt).toBe(WRITTEN + 7 * DAY);
    expect(clue({ scope: "role:eng-overview", expires: undefined }).expiresAt).toBe(WRITTEN + 7 * DAY);
    expect(defaultClueExpiryMs({ kind: "task", id: "t" })).toBe(CLUE_LIMITS.taskExpiryMs);
  });

  test.each([
    ["no front matter", "just a note", "clue must start with a --- front matter block"],
    ["unclosed front matter", "---\nschema: scout.clue/v1\nbody", "front matter block is not closed with ---"],
    ["a line that is not key: value", EXAMPLE.replace("trust: agent", "trust agent"), "expected key: value"],
    ["a duplicate key", EXAMPLE.replace("trust: agent", "scope: project"), "duplicate key scope"],
    ["an unclosed list", EXAMPLE.replace("ask-context.ts]", "ask-context.ts"), "list is missing its closing bracket"],
    ["an unclosed mapping", EXAMPLE.replace('"relay:lead#1" }', '"relay:lead#1"'), "mapping is missing its closing brace"],
    ["a list item without a key", EXAMPLE.replace("schema: scout.clue/v1", "- stray"), "list item without a key"],
    ["a body key in the front matter", EXAMPLE.replace("trust: agent", "body: hidden"), "body belongs below the front matter"],
  ])("rejects %s", (_name, text, message) => {
    const result = parseClue(text);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain(message);
  });

  test("rejects a file over the size limit before parsing it", () => {
    const result = parseClue(`${EXAMPLE}${"x".repeat(CLUE_LIMITS.fileBytes)}`);
    expect(result).toEqual({ ok: false, errors: [`clue file exceeds ${CLUE_LIMITS.fileBytes} bytes`] });
  });

  test("a key named like an Object prototype member is an unexpected field, not a crash", () => {
    const result = parseClue(EXAMPLE.replace("trust: agent", "constructor: x"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toContain("unexpected field: constructor");
  });
});

describe("validateClue", () => {
  test("rejects a non-object", () => {
    expect(validateClue(null)).toEqual({ ok: false, errors: ["clue must be an object"] });
    expect(validateClue([])).toEqual({ ok: false, errors: ["clue must be an object"] });
  });

  test.each([
    [{ schema: "scout.clue/v2" }, "schema must be scout.clue/v1"],
    [{ scope: "team" }, "scope must be project, task:<id> or role:<slug>"],
    [{ scope: "task:" }, "scope must be project, task:<id> or role:<slug>"],
    [{ scope: "role:Not A Slug" }, "scope must be project, task:<id> or role:<slug>"],
    [{ project: "/home/someone/widgets" }, "project must be a sanitized Git remote"],
    [{ project: "https://github.com/example/widgets" }, "project must be a sanitized Git remote"],
    [{ project: "git@github.com:example/widgets" }, "project must be a sanitized Git remote"],
    [{ project: "github.com/../widgets" }, "project must be a sanitized Git remote"],
    [{ project: "widgets" }, "project must be a sanitized Git remote"],
    [{ branch: "two words" }, "branch must be a branch name"],
    [{ revision: "802a47a6" }, "revision must be a full Git object id"],
    [{ revision: REVISION.toUpperCase() }, "revision must be a full Git object id"],
    [{ paths: "src/a.ts" }, "paths must be a list"],
    [{ paths: ["/etc/passwd"] }, "paths[0] must be a repository-relative POSIX path"],
    [{ paths: ["src/../../outside"] }, "paths[0] must be a repository-relative POSIX path"],
    [{ paths: ["~/notes"] }, "paths[0] must be a repository-relative POSIX path"],
    [{ paths: ["C:\\src\\a.ts"] }, "paths[0] must be a repository-relative POSIX path"],
    [{ paths: Array.from({ length: CLUE_LIMITS.maxPaths + 1 }, (_, i) => `src/${i}.ts`) }, "paths exceeds max"],
    [{ author: "claude" }, "author must be a mapping with a harness"],
    [{ author: { agent: "lead" } }, "author.harness must be a non-empty string"],
    [{ author: { harness: "claude", model: "x" } }, "unexpected author field: model"],
    [{ author: { harness: "claude", agent: "" } }, "author.agent must be a non-empty string when present"],
    [{ trust: "root" }, "trust must be one of operator, receipt, agent"],
    [{ source: "task:1" }, "source must be a list"],
    [{ source: [""] }, "source[0] must be a non-empty reference"],
    [{ written: "yesterday" }, "written must be an ISO 8601 timestamp with a time zone"],
    [{ written: "2026-12-23T21:10:00" }, "written must be an ISO 8601 timestamp with a time zone"],
    [{ written: undefined }, "written must be an ISO 8601 timestamp with a time zone"],
    [{ expires: "2026-12-23" }, "expires must be an ISO 8601 timestamp with a time zone"],
    [{ expires: "2026-12-23T21:10:00-05:00" }, "expires must be after written"],
    [{ expires: "2027-01-23T21:10:01-05:00" }, "expires must be at most 30 days after written"],
    [{ body: "   " }, "body must not be empty"],
    [{ body: "x".repeat(CLUE_LIMITS.bodyBytes + 1) }, "body exceeds 2048 bytes"],
    [{ body: "é".repeat(CLUE_LIMITS.bodyBytes / 2 + 1) }, "body exceeds 2048 bytes"],
    [{ note: "extra" }, "unexpected field: note"],
  ] as Array<[Record<string, unknown>, string]>)("rejects %j", (overrides, message) => {
    expect(errorsOf(overrides).join("\n")).toContain(message);
  });

  test("accepts the longest allowed expiry and a body at the limit", () => {
    expect(clue({ expires: "2027-01-22T21:10:00-05:00" }).expiresAt).toBe(WRITTEN + 30 * DAY);
    expect(clue({ body: "x".repeat(CLUE_LIMITS.bodyBytes) }).body.length).toBe(CLUE_LIMITS.bodyBytes);
  });

  test("reports every problem at once", () => {
    expect(errorsOf({ schema: "x", trust: "root", revision: "abc" }).length).toBe(3);
  });

  test("normalizes and de-duplicates paths", () => {
    expect(clue({ paths: ["./src/a.ts", "src/a.ts", "src/dir///"] }).paths).toEqual(["src/a.ts", "src/dir"]);
  });
});

describe("scope and path helpers", () => {
  test("scope round-trips", () => {
    for (const raw of ["project", "task:inv-4821", "role:eng-overview"]) {
      expect(formatClueScope(required(parseClueScope(raw)))).toBe(raw);
    }
    expect(parseClueScope("task:has space")).toBeNull();
  });

  test("normalizeCluePath", () => {
    expect(normalizeCluePath("./a/b/")).toBe("a/b");
    expect(normalizeCluePath(".")).toBeNull();
    expect(normalizeCluePath("a//b")).toBeNull();
    expect(normalizeCluePath("a\\b")).toBeNull();
    expect(normalizeCluePath("a\nb")).toBeNull();
  });

  test("clueChangedPaths matches files and whole directories, not name prefixes", () => {
    const subject = { paths: ["src/route.ts", "docs"] };
    expect(clueChangedPaths(subject, ["src/route.ts", "src/route.ts.bak", "docs/a/b.md", "docs2/x.md", "./docs/c.md", "/abs"]))
      .toEqual(["docs/a/b.md", "docs/c.md", "src/route.ts"]);
  });
});

describe("serializeClue", () => {
  test("round-trips through parseClue", () => {
    const original = clue({
      scope: "task:inv-4821",
      author: { harness: "claude", agent: "lead, the first", session: "relay:lead#1" },
      paths: ["src/with, comma.ts", "src/a.ts"],
      source: ["task:inv-4821", "note: see #12"],
      body: "Line one\n\n---\nLine after a rule",
    });
    expect(parseClue(serializeClue(original))).toEqual({ ok: true, clue: original });
  });

  test("round-trips a clue with no branch, paths or source", () => {
    const original = clue({ branch: undefined, paths: undefined, source: undefined, trust: "operator" });
    expect(parseClue(serializeClue(original))).toEqual({ ok: true, clue: original });
  });
});

describe("clueVerdict", () => {
  const subject = clue();
  const now = WRITTEN + DAY;

  test("fresh at the clue's own revision", () => {
    expect(clueVerdict(subject, { now, currentRev: REVISION })).toMatchObject({
      verdict: "fresh", reason: "current", offered: true, stale: false, changedPaths: [],
    });
  });

  test("fresh when the head moved on but the named paths did not", () => {
    expect(clueVerdict(subject, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true, changedFiles: ["README.md"], branch: "present" }))
      .toMatchObject({ verdict: "fresh", offered: true });
  });

  test("moved when a named path changed, with the paths listed", () => {
    expect(clueVerdict(subject, {
      now, currentRev: OTHER_REVISION, revisionIsAncestor: true,
      changedFiles: ["README.md", "packages/runtime/src/ask-context.ts"],
    })).toMatchObject({
      verdict: "moved", reason: "paths_changed", offered: false, stale: true,
      changedPaths: ["packages/runtime/src/ask-context.ts"],
    });
  });

  test("moved when a file under a named directory changed", () => {
    const directory = clue({ paths: ["packages/runtime"] });
    expect(clueVerdict(directory, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true, changedFiles: ["packages/runtime/src/x.ts"] }).verdict)
      .toBe("moved");
  });

  test("detects drift for newline-bearing and overlong observed Git paths, and marks uncheckable paths unverifiable", () => {
    const directory = clue({ paths: ["src"] });
    const deep = `src/${"a/".repeat(260)}file.ts`;
    expect(deep.length).toBeGreaterThan(500);
    expect(clueVerdict(directory, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true, changedFiles: ["src/a\nb"] }).verdict)
      .toBe("moved");
    expect(clueVerdict(directory, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true, changedFiles: [deep] }).verdict)
      .toBe("moved");
    expect(clueVerdict(directory, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true, changedFiles: ["../outside"] }))
      .toMatchObject({ verdict: "unverifiable", reason: "drift_not_checked", offered: false });
  });

  test("expired at and after the expiry instant, whatever the repository says", () => {
    expect(clueVerdict(subject, { now: subject.expiresAt - 1, currentRev: REVISION }).verdict).toBe("fresh");
    for (const at of [subject.expiresAt, subject.expiresAt + DAY]) {
      expect(clueVerdict(subject, { now: at, currentRev: REVISION })).toMatchObject({
        verdict: "expired", reason: "past_expiry", offered: false, stale: true,
      });
    }
    expect(clueVerdict(subject, { now: subject.expiresAt }).verdict).toBe("expired");
  });

  test("a clue dated in the future is unverifiable, whatever the repository says", () => {
    const skew = CLUE_LIMITS.clockSkewMs;
    expect(clueVerdict(subject, { now: WRITTEN - skew, currentRev: REVISION }).verdict).toBe("fresh");
    expect(clueVerdict(subject, { now: WRITTEN - skew - 1, currentRev: REVISION })).toMatchObject({
      verdict: "unverifiable", reason: "written_in_future", offered: false, stale: false,
    });
    // Without the check this clue would stay fresh for 50 days from now.
    expect(clueVerdict(subject, { now: WRITTEN - 20 * DAY, currentRev: REVISION }).verdict).toBe("unverifiable");
  });

  test("unverifiable when the repository is not on this host", () => {
    for (const currentRev of [undefined, null, ""]) {
      expect(clueVerdict(subject, { now, currentRev })).toMatchObject({
        verdict: "unverifiable", reason: "repository_unavailable", offered: false, stale: false,
      });
    }
  });

  test("orphaned when the branch is gone or merged", () => {
    expect(clueVerdict(subject, { now, currentRev: REVISION, branch: "gone" })).toMatchObject({
      verdict: "orphaned", reason: "branch_gone", offered: false, stale: true,
    });
    expect(clueVerdict(subject, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true, changedFiles: [], branch: "merged" }))
      .toMatchObject({ verdict: "orphaned", reason: "branch_merged" });
  });

  test("a clue with no branch is never orphaned", () => {
    expect(clueVerdict(clue({ branch: undefined }), { now, currentRev: REVISION, branch: "gone" }).verdict).toBe("fresh");
  });

  test("unverifiable when the revision is not in the current history", () => {
    expect(clueVerdict(subject, { now, currentRev: OTHER_REVISION, revisionIsAncestor: false, changedFiles: [] }))
      .toMatchObject({ verdict: "unverifiable", reason: "revision_not_in_history", offered: false });
  });

  test("moved wins over a revision outside the history when the paths are known to differ", () => {
    expect(clueVerdict(subject, {
      now, currentRev: OTHER_REVISION, revisionIsAncestor: false, changedFiles: ["packages/runtime/src/ask-context.ts"],
    }).verdict).toBe("moved");
  });

  test("unverifiable, not fresh, when drift was not checked", () => {
    expect(clueVerdict(subject, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true }))
      .toMatchObject({ verdict: "unverifiable", reason: "drift_not_checked" });
    expect(clueVerdict(subject, { now, currentRev: OTHER_REVISION, changedFiles: [] }))
      .toMatchObject({ verdict: "unverifiable", reason: "drift_not_checked" });
  });

  test("a clue that names no paths cannot drift", () => {
    const pathless = clue({ paths: [] });
    expect(clueVerdict(pathless, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true, changedFiles: ["anything.ts"] }).verdict)
      .toBe("fresh");
    expect(clueVerdict(pathless, { now, currentRev: OTHER_REVISION, revisionIsAncestor: true }).verdict).toBe("fresh");
  });

  test("is deterministic and does not change its input", () => {
    const input = { now, currentRev: OTHER_REVISION, revisionIsAncestor: true, changedFiles: ["packages/runtime/src/ask-context.ts"] };
    const before = JSON.stringify([subject, input]);
    expect(clueVerdict(subject, input)).toEqual(clueVerdict(subject, input));
    expect(JSON.stringify([subject, input])).toBe(before);
  });
});
