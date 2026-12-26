/**
 * Host inventory for the CLI. The runtime owns the model and the probes, and
 * the broker serves the same payload at `GET /v1/host/inventory`. Only what the
 * running CLI knows about itself is added here.
 */
import { realpathSync } from "node:fs";

import {
  createHostInventoryDeps as createRuntimeHostInventoryDeps,
  inspectHostInventory,
  type HostInventory,
  type HostInventoryDeps,
  type HostInventoryInput,
} from "@openscout/runtime/host-inventory";

import { resolveCliVersionInfo } from "../shared/version.ts";
import { loadHostManifest } from "./host-manifest.ts";

export * from "@openscout/runtime/host-inventory";

/** The real probes, with the running CLI's own version and manifest. */
export function createHostInventoryDeps(input: HostInventoryInput = {}): HostInventoryDeps {
  return {
    ...createRuntimeHostInventoryDeps(input),
    cli: () => {
      const info = resolveCliVersionInfo();
      let realPath: string | null = null;
      try { realPath = realpathSync(info.executable); } catch { realPath = null; }
      return { executable: info.executable, realPath, version: info.version, commit: info.commit, checkout: info.source === "checkout" };
    },
    hostManifest: () => loadHostManifest(),
  };
}

/** Inspect this host with the real probes. Read-only; never throws. */
export async function loadHostInventory(input: HostInventoryInput = {}): Promise<HostInventory> {
  return inspectHostInventory(createHostInventoryDeps(input));
}
