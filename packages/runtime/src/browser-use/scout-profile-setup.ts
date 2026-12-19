/**
 * Setup for driving the Scout profile in normal Google Chrome. Agent-runnable:
 * a dry run changes nothing, a real run is idempotent, and every step that is
 * not ready says what to do next. The operator does the two steps only a
 * person can do (loading the extension and choosing its profile); setup checks
 * them and opens a Scout profile window to do them in.
 */
import { COMPANION_NOT_SET_UP_MESSAGE, type ScoutCompanionAdapter } from "./scout-companion.js";
import type { ScoutNativeBrowserAdapter, ScoutProfileSetupStep } from "./scout-native.js";

export type ScoutProfileSetupReport = {
  /** True when an agent can drive the profile now. */
  ok: boolean;
  dryRun: boolean;
  profileDirectory: string;
  steps: ScoutProfileSetupStep[];
  /** The first thing to do, when not ok. */
  next?: string;
  /** True when this run opened a Scout profile window for the operator. */
  openedWindow?: boolean;
};

export function scoutCompanionInstallSteps(extensionDir?: string): string {
  const folder = extensionDir?.trim()
    ? `the folder ${extensionDir.trim()}`
    : "the Scout Browser Companion folder (its built dist/ folder)";
  return (
    "In a window of the Scout profile: open chrome://extensions, turn on Developer mode, click Load unpacked and choose "
    + `${folder}. On the setup page that opens, choose "This is Scout's profile". Then run \`scout browser setup\` again.`
  );
}

export async function setupScoutChromeProfile(args: {
  native: ScoutNativeBrowserAdapter;
  companion: ScoutCompanionAdapter;
  dryRun?: boolean;
  profile?: string;
  /** Where the built extension lives, to name it in the instructions (SCOUT_BROWSER_COMPANION_DIR). */
  extensionDir?: string;
}): Promise<ScoutProfileSetupReport> {
  const dryRun = args.dryRun === true;
  const prepared = await args.native.prepareScoutProfile({ dryRun, profile: args.profile });
  const steps = [...prepared.steps];
  const finish = (openedWindow?: boolean): ScoutProfileSetupReport => {
    const blocking = steps.find((step) => !["ok", "created", "would_create"].includes(step.status));
    return {
      ok: !blocking,
      dryRun,
      profileDirectory: prepared.profileDirectory,
      steps,
      ...(blocking?.next ? { next: blocking.next } : {}),
      ...(openedWindow ? { openedWindow } : {}),
    };
  };
  if (steps.some((step) => step.status === "failed" || step.status === "missing")) return finish();

  const bridge = await args.companion.bridgeState();
  if (!bridge.running) {
    steps.push({
      id: "bridge",
      status: "missing",
      detail: "The Scout Browser Companion bridge is not answering on 127.0.0.1:4321.",
      next: "Start Scout (Scout Computer serves the bridge), then run `scout browser setup` again.",
    });
    return finish();
  }
  steps.push({ id: "bridge", status: "ok", detail: "Bridge answering on 127.0.0.1:4321." });

  if (bridge.connections.includes("chrome-scout") && prepared.profileDirectory.toLowerCase() !== "scout") {
    steps.push({
      id: "extension", status: "failed",
      detail: "The paired Scout role cannot verify a different Chrome profile folder.",
      next: "Run `scout browser setup --dry-run` for the dedicated Scout profile.",
    });
    return finish();
  }
  if (bridge.connections.includes("chrome-scout")) {
    steps.push({ id: "extension", status: "ok", detail: "Scout Browser Companion is connected in the Scout profile." });
    return finish();
  }
  const unassigned = bridge.unassigned.length > 0;
  steps.push(unassigned
    ? { id: "extension", status: "not_set_up", detail: "The extension is connected but not set up for a profile.", next: COMPANION_NOT_SET_UP_MESSAGE }
    : {
        id: "extension",
        status: "missing",
        detail: "The Scout Browser Companion extension is not connected in the Scout profile.",
        next: scoutCompanionInstallSteps(args.extensionDir),
      });
  if (dryRun) return finish();
  try {
    await args.native.openScoutProfileWindow(prepared.profileDirectory);
    return finish(true);
  } catch {
    return finish();
  }
}
