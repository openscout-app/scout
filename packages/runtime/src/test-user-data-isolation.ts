import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Point every OpenScout user-data path at a throwaway directory for the
 * lifetime of the test file. Call once at the top of any test file whose
 * code paths persist user state — writeOpenScoutSettings and writeLocalConfig
 * refuse to run under NODE_ENV=test without these env overrides (see
 * assertTestIsolatedUserData in support-paths.ts).
 *
 * Tests that need per-test isolation (a fresh fake home per test) should keep
 * managing the env themselves, like prepareHome in onboarding.test.ts.
 */
export function isolateOpenScoutUserDataForTests(): string {
  const home = mkdtempSync(join(tmpdir(), "openscout-test-userdata-"));
  const paths = {
    OPENSCOUT_HOME: join(home, ".openscout"),
    OPENSCOUT_SUPPORT_DIRECTORY: join(home, "Library", "Application Support", "OpenScout"),
    OPENSCOUT_CONTROL_HOME: join(home, ".openscout", "control-plane"),
    OPENSCOUT_RELAY_HUB: join(home, ".openscout", "relay"),
  };
  const previous = Object.keys(paths).map(key => [key, process.env[key]] as const);
  afterAll(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, paths);
  return home;
}
