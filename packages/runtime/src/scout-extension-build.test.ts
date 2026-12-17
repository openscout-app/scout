import { expect, test } from "bun:test";

import { parseScoutExtensionBuild } from "./scout-extensions.js";

test("extension build provenance is read strictly", () => {
  expect(parseScoutExtensionBuild({ commit: "e8cd50c69623", builtAt: "2026-12-16T21:36:47.000Z", channel: "release" }))
    .toEqual({ commit: "e8cd50c69623", builtAt: "2026-12-16T21:36:47.000Z", channel: "release" });
  expect(parseScoutExtensionBuild({ commit: "$(rm -rf)", builtAt: "soon", channel: "nightly" }))
    .toEqual({ commit: null, builtAt: null, channel: "unknown" });
  expect(parseScoutExtensionBuild(undefined)).toBeUndefined();
  expect(parseScoutExtensionBuild(["release"])).toBeUndefined();
});
