import { required } from "../shared/errors.ts";
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findScoutExtension, scoutExtensionDigest } from "@openscout/runtime/extensions";

import { mutateScoutExtension, readScoutExtensionInstallReceipt } from "../../cli/extensions/extension-install.ts";
import { bundledExtensionDigest, reconcileBundledExtensions } from "./reconcile.ts";

function makeExtensionArtifact(dir: string, version: string, body: string): string {
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(
    join(dir, "extension.json"),
    `${JSON.stringify({ api: 1, name: "mesh", version, summary: "Mesh fixture", command: "bin/scout-mesh" }, null, 2)}\n`,
  );
  const binPath = join(dir, "bin", "scout-mesh");
  writeFileSync(binPath, `#!/usr/bin/env bun\nconsole.log(${JSON.stringify(body)});\n`);
  chmodSync(binPath, 0o755);
  return dir;
}

describe("reconcileBundledExtensions", () => {
  test("converges an older generation, records bundled operationId, and is a no-op on second run", () => {
    const root = mkdtempSync(join(tmpdir(), "scout-reconcile-"));
    try {
      const home = join(root, "home");
      const scoutHome = join(home, ".openscout");
      mkdirSync(scoutHome, { recursive: true, mode: 0o700 });
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OPENSCOUT_HOME: scoutHome, OPENSCOUT_MESH_BRIDGE_BIN: "" };

      const oldSrc = makeExtensionArtifact(join(root, "old-mesh"), "0.3.9", "old");
      const newSrc = makeExtensionArtifact(join(root, "new-mesh"), "0.10.2", "new");
      mutateScoutExtension("install", "mesh", oldSrc, env);

      // Dry-run plans without mutating.
      const dry = reconcileBundledExtensions({ env, dryRun: true, cliVersion: "0.10.2", bundledDirs: { mesh: newSrc } });
      expect(dry).toHaveLength(1);
      expect(dry[0].status).toBe("planned");
      expect(findScoutExtension("mesh", env)?.version).toBe("0.3.9");

      // Real run updates to bundled artifact with operationId `bundled:0.10.2`.
      const first = reconcileBundledExtensions({ env, cliVersion: "0.10.2", bundledDirs: { mesh: newSrc } });
      expect(first[0].status).toBe("updated");
      expect(first[0].receipt?.operationId).toBe("bundled:0.10.2");
      const installed = required(findScoutExtension("mesh", env), "findScoutExtension");
      expect(installed.version).toBe("0.10.2");
      expect(scoutExtensionDigest(installed)).toBe(required(bundledExtensionDigest(newSrc), "bundledExtensionDigest"));
      expect(readScoutExtensionInstallReceipt("mesh", env).operationId).toBe("bundled:0.10.2");

      const generationsDir = join(scoutHome, "extensions", ".installed", "mesh");
      const generationsBefore = readdirSync(generationsDir).length;

      // Second run is a pure no-op and adds zero generations.
      const second = reconcileBundledExtensions({ env, cliVersion: "0.10.2", bundledDirs: { mesh: newSrc } });
      expect(second[0].status).toBe("current");
      expect(readdirSync(generationsDir).length).toBe(generationsBefore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("preserves removed tombstones and explicit OPENSCOUT_MESH_BRIDGE_BIN overrides", () => {
    const root = mkdtempSync(join(tmpdir(), "scout-reconcile-guard-"));
    try {
      const home = join(root, "home");
      const scoutHome = join(home, ".openscout");
      mkdirSync(scoutHome, { recursive: true, mode: 0o700 });
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OPENSCOUT_HOME: scoutHome, OPENSCOUT_MESH_BRIDGE_BIN: "" };

      const src = makeExtensionArtifact(join(root, "mesh"), "0.10.2", "new");
      mutateScoutExtension("install", "mesh", src, env);
      mutateScoutExtension("remove", "mesh", undefined, env);

      const tombstoneResult = reconcileBundledExtensions({ env, cliVersion: "0.10.2", bundledDirs: { mesh: src } });
      expect(tombstoneResult[0].status).toBe("skipped-tombstone");
      expect(findScoutExtension("mesh", env)?.removed).toBe(true);

      const overrideEnv = { ...env, OPENSCOUT_MESH_BRIDGE_BIN: "/custom/scout-cli" };
      const overrideResult = reconcileBundledExtensions({ env: overrideEnv, cliVersion: "0.10.2", bundledDirs: { mesh: src } });
      expect(overrideResult[0].status).toBe("skipped-override");
      expect(existsSync(join(scoutHome, "extensions", ".installed", "mesh"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
