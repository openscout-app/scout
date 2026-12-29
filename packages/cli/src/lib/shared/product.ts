import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import cliPackageJson from "../../../package.json";

export const SCOUT_PRODUCT_NAME = "Scout";
export const SCOUT_APP_VERSION: string = (() => {
  for (let d = dirname(fileURLToPath(import.meta.url)), i = 0; i < 6; i++, d = dirname(d)) {
    try { const p = JSON.parse(readFileSync(join(d, "package.json"), "utf8")); if (p?.version && /^(@openscout\/|openscout$)/.test(p.name)) return String(p.version).trim(); } catch {}
  }
  if (typeof cliPackageJson?.version === "string" && cliPackageJson.version.trim()) {
    return cliPackageJson.version.trim();
  }
  throw new Error("Missing Scout package.json");
})();
