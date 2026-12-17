import { describe, expect, test } from "bun:test";

import { planReleaseExtensionUpdate, updateReleaseManagedExtensions, type InstalledReleaseExtension } from "./extension-release-update.ts";

const release = (version: string): InstalledReleaseExtension => ({ name: "mesh", version, build: { channel: "release" } });

describe("planReleaseExtensionUpdate", () => {
  test("moves a release build onto the core release", () => {
    expect(planReleaseExtensionUpdate(release("0.10.1"), "0.10.2", false)).toMatchObject({ install: true, status: "would-change" });
    expect(planReleaseExtensionUpdate(release("0.10.2"), "0.10.2", false)).toMatchObject({ install: false, status: "up-to-date" });
  });

  test("holds checkout and pre-tracking builds unless forced", () => {
    const checkout = { name: "mesh", version: "0.10.2", build: { channel: "checkout" as const } };
    expect(planReleaseExtensionUpdate(checkout, "0.10.3", false)).toMatchObject({ install: false, status: "held" });
    const legacy = { name: "mesh", version: "0.3.9" };
    expect(planReleaseExtensionUpdate(legacy, "0.10.3", false).message).toContain("--from-release v0.10.3");
    expect(planReleaseExtensionUpdate(legacy, "0.10.3", true)).toMatchObject({ install: true });
  });
});

describe("updateReleaseManagedExtensions", () => {
  test("installs from the release tag and leaves other extensions alone", async () => {
    const installs: string[] = [];
    const results = await updateReleaseManagedExtensions({}, { target: "0.10.2", check: false, force: false }, {
      list: () => [release("0.10.1"), { name: "dev", version: "1.0.0" }],
      install: async (name, tag) => { installs.push(`${name}@${tag}`); return "0.10.2"; },
    });
    expect(installs).toEqual(["mesh@v0.10.2"]);
    expect(results).toEqual([expect.objectContaining({ name: "mesh", status: "updated", before: "0.10.1", after: "0.10.2" })]);
  });

  test("check mode never installs", async () => {
    const results = await updateReleaseManagedExtensions({}, { target: "0.10.2", check: true, force: false }, {
      list: () => [release("0.10.1")], install: async () => { throw new Error("must not install"); },
    });
    expect(results[0]!.status).toBe("would-change");
  });

  test("a release without the extension archive is skipped, not failed", async () => {
    const results = await updateReleaseManagedExtensions({}, { target: "0.10.2", check: false, force: false }, {
      list: () => [release("0.10.1")],
      install: async () => { throw new Error("extension mesh was not listed in scout-ext-sha256sums.txt for release v0.10.2"); },
    });
    expect(results[0]).toMatchObject({ status: "skipped", message: "release v0.10.2 has no mesh build" });
  });

  test("nothing installed means nothing to do", async () => {
    expect(await updateReleaseManagedExtensions({}, { target: "0.10.2", check: false, force: false }, { list: () => [] })).toEqual([]);
  });
});
