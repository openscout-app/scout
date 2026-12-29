import { describe, expect, test } from "bun:test";
import {
  FILE_TIME_SETTLED_MS,
  detectChangedArtifactFiles,
  keptHashHolds,
  verifyIfMatchSha256,
} from "./file-hashes.js";

describe("file-hashes", () => {
  test("keptHashHolds requires hashing at least FILE_TIME_SETTLED_MS after mtimeMs", () => {
    const entry = {
      sha256: "abc123",
      size: 512,
      mtimeMs: 1_000_000,
      hashedAtMs: 1_000_000 + FILE_TIME_SETTLED_MS - 1,
    };
    expect(keptHashHolds(entry, 512, 1_000_000)).toBe(false);

    const settled = { ...entry, hashedAtMs: 1_000_000 + FILE_TIME_SETTLED_MS };
    expect(keptHashHolds(settled, 512, 1_000_000)).toBe(true);
    expect(keptHashHolds(settled, 513, 1_000_000)).toBe(false);
    expect(keptHashHolds(settled, 512, 1_000_001)).toBe(false);
  });

  test("verifyIfMatchSha256 catches concurrent co-edits with conflict + not_executed", () => {
    expect(verifyIfMatchSha256({ expectedSha256: null, currentSha256: "aaaa" })).toEqual({ ok: true });
    expect(verifyIfMatchSha256({ expectedSha256: "AAAA", currentSha256: "aaaa" })).toEqual({ ok: true });

    const conflict = verifyIfMatchSha256({
      expectedSha256: "1111111111111111",
      currentSha256: "2222222222222222",
      path: "slides/01.html",
    });
    expect(conflict).toMatchObject({
      ok: false,
      code: "conflict",
      executionStatus: "not_executed",
      path: "slides/01.html",
    });
  });

  test("detectChangedArtifactFiles lists modified, added, and deleted files in sorted order", () => {
    expect(
      detectChangedArtifactFiles(
        { "b.html": "h1", "removed.css": "h2", "same.js": "h3" },
        { "b.html": "h1_edited", "a.png": "h4", "same.js": "h3" },
      ),
    ).toEqual(["a.png", "b.html", "removed.css"]);
  });
});
