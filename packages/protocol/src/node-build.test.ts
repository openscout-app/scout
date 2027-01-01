import { describe, expect, test } from "bun:test";

import { compareScoutBuilds, formatScoutNodeBuild, isScoutBuildMismatch, readScoutNodeBuild } from "./node-build.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const build = (version: string | null, buildSha: string | null = null) => ({ version, buildSha });

describe("readScoutNodeBuild", () => {
  test("reads the node's own fields, and the card of a node older than them", () => {
    expect(readScoutNodeBuild({ version: "v0.11.2", buildSha: SHA_A.toUpperCase() })).toEqual(build("0.11.2", SHA_A));
    expect(readScoutNodeBuild({ card: { version: "0.10.0" } })).toEqual(build("0.10.0"));
    expect(readScoutNodeBuild({ version: "0.11.2", card: { version: "0.10.0" } }).version).toBe("0.11.2");
  });

  test("a placeholder or a value without the shape of a build is unknown", () => {
    for (const value of [null, "0.11.2", [], {}, { version: "dev", buildSha: "main" }, { version: "<b>1</b>", buildSha: 7 }, { version: `1.${"0".repeat(80)}` }]) {
      expect(readScoutNodeBuild(value)).toEqual(build(null));
    }
  });
});

describe("compareScoutBuilds", () => {
  test.each([
    ["0.11.2", "0.11.1", "behind"],
    ["0.9.0", "0.10.0", "ahead"],
    ["0.11.2", "0.11.2", "match"],
    ["0.11.2", "0.11.2-rc.1", "behind"],
    ["0.11.2-rc.2", "0.11.2-rc.10", "ahead"],
    ["0.11.2", "2026.12", "different"],
  ] as const)("local %s, peer %s: %s", (local, peer, drift) => {
    expect(compareScoutBuilds(build(local), build(peer))).toBe(drift);
  });

  test("commits decide only when versions do not", () => {
    expect(compareScoutBuilds(build("0.11.2", SHA_A), build("0.11.2", SHA_B))).toBe("different");
    expect(compareScoutBuilds(build("0.11.2", SHA_A), build("0.11.2", SHA_A.slice(0, 7)))).toBe("match");
    expect(compareScoutBuilds(build("0.11.2", SHA_A), build("0.11.1", SHA_A))).toBe("behind");
    expect(compareScoutBuilds(build(null, SHA_A), build("0.11.2", SHA_B))).toBe("different");
  });

  test("a build that is not reported is unknown, never a match or a mismatch", () => {
    const drift = compareScoutBuilds(build("0.11.2", SHA_A), build(null));
    expect(drift).toBe("unknown");
    expect(isScoutBuildMismatch(drift)).toBe(false);
  });
});

test("formatScoutNodeBuild shows the commit only when asked or when it is all there is", () => {
  expect(formatScoutNodeBuild(build("0.11.2", SHA_A))).toBe("0.11.2");
  expect(formatScoutNodeBuild(build("0.11.2", SHA_A), { commit: true })).toBe("0.11.2 (aaaaaaa)");
  expect(formatScoutNodeBuild(build(null, SHA_A))).toBe("build aaaaaaa");
  expect(formatScoutNodeBuild(build(null))).toBe("unknown");
});
