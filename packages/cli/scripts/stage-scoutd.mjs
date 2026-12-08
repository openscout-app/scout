import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** True when the signature names a team, so macOS privacy grants survive a rebuild. */
function hasTeamSignature(binary) {
  const result = spawnSync("codesign", ["-dv", binary], { encoding: "utf8" });
  return /^TeamIdentifier=(?!not set)/m.test(result.stderr ?? "");
}

/** Keep the prior executable until signing the replacement has succeeded. */
export function stageScoutd({
  sourceBinary, packagedBinary, sign, requireSignature, allowDowngrade = false, isTeamSigned = hasTeamSignature,
}) {
  mkdirSync(dirname(packagedBinary), { recursive: true });
  const stagingDirectory = resolve(dirname(packagedBinary), `.scoutd-staging-${process.pid}`);
  const stagedBinary = resolve(stagingDirectory, "scoutd");
  rmSync(stagingDirectory, { recursive: true, force: true });
  mkdirSync(stagingDirectory, { recursive: true });
  try {
    copyFileSync(sourceBinary, stagedBinary);
    chmodSync(stagedBinary, 0o755);
    const signed = sign(stagedBinary);
    if (!signed && requireSignature) return false;
    if (!allowDowngrade && existsSync(packagedBinary) && isTeamSigned(packagedBinary) && !isTeamSigned(stagedBinary)) {
      console.error("  ERROR: refusing to replace a team-signed scoutd with an ad-hoc or unsigned build.");
      console.error("  macOS would forget its privacy grants. Make the signing identity visible to this shell,");
      console.error('  or set OPENSCOUT_SCOUTD_SIGN_IDENTITY="-" to accept an ad-hoc build.');
      return false;
    }
    renameSync(stagedBinary, packagedBinary);
    return true;
  } finally {
    rmSync(stagingDirectory, { recursive: true, force: true });
  }
}
