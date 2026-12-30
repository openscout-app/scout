import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { readScoutNodeBuild, type ScoutNodeBuild } from "@openscout/protocol";

import { loadOpenScoutRuntimeBuildIdentity } from "./build-info.js";
import { findScoutCliPackage } from "./host-inventory/host-manifest.js";

let cached: ScoutNodeBuild | undefined;

/**
 * The build this runtime tells its peers it runs. A packaged runtime has the
 * commit in the build manifest it shipped with. A runtime run from source does
 * not: a manifest beside it describes the last build, not the running code.
 */
export function loadScoutNodeBuild(): ScoutNodeBuild {
  if (cached) return cached;
  const identity = loadOpenScoutRuntimeBuildIdentity();
  const here = dirname(fileURLToPath(import.meta.url));
  const cli = findScoutCliPackage(here);
  const bundled = Boolean(cli && (!cli.checkout || `${here}${sep}`.startsWith(join(cli.root, "dist") + sep)));
  cached = readScoutNodeBuild({
    version: identity.version ?? cli?.version,
    buildSha: identity.commit ?? (bundled ? cli?.builtCommit : null),
  });
  return cached;
}
