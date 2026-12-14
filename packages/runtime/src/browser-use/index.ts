export { BrowserRouter, type BrowserAdapter } from "./adapter.js";
export { createScoutCompanionAdapter, type CompanionAdapterOptions } from "./scout-companion.js";
export {
  createScoutDesktopAdapter,
  defaultScoutDesktopRelayInfoPath,
  type ScoutDesktopAdapterOptions,
  type ScoutDesktopRelayInfo,
  type ScoutDesktopTarget,
} from "./scout-desktop.js";
export {
  DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY,
  classifyMacOsAppBundle,
  classifyRegularChromeProfileScope,
  createScoutNativeBrowserAdapter,
  ensureScoutChromeProfile,
  isDedicatedScoutDirectoryName,
  isForeignUserDataDir,
  isPersonalChromeDirectoryName,
  isPersonalGoogleChromeBundle,
  parseBinaryPlistBundleId,
  parseXmlPlistBundleId,
  readDevToolsActivePortInfo,
  readRegularChromeProfiles,
  resolveChromeBinary,
  resolveManagedChromeBinary,
  validateChromeProfileDirectory,
  validateManagedProfileName,
  wsUrlMatchesEndpoint,
  type EnsureScoutChromeProfileOptions,
  type EnsuredScoutChromeProfile,
  type MacOsAppBundleIdentity,
  type ManagedChromeBinaryResolution,
  type ScoutNativeBrowserOptions,
} from "./scout-native.js";
export { createScoutSafariAdapter, type ScoutSafariAdapterOptions } from "./scout-safari.js";
export { createBrowserUseAdapter, type BrowserUseAdapterOptions } from "./browser-use.js";
export {
  createComputerBrowserSupervision,
  extractAgentScreenBounds,
  formatBrowserSupervisionNote,
  resolveBrowserScreenSpace,
  type BrowserSupervisionController,
  type BrowserSupervisionPreparation,
} from "./supervision.js";

import { BrowserRouter } from "./adapter.js";
import { createBrowserUseAdapter } from "./browser-use.js";
import { createScoutCompanionAdapter } from "./scout-companion.js";
import { createScoutDesktopAdapter } from "./scout-desktop.js";
import { createScoutNativeBrowserAdapter } from "./scout-native.js";
import { createScoutSafariAdapter } from "./scout-safari.js";
import { createComputerBrowserSupervision, type BrowserSupervisionController } from "./supervision.js";

/** Default Scout browser router: Companion (Chrome/Safari) -> Scout Desktop tabs -> Scout managed Chrome (virtual agent space by default) -> Safari -> browser-use CLI. */
export function createDefaultBrowserRouter(
  options: { supervision?: BrowserSupervisionController | null } = {},
): BrowserRouter {
  const supervision = options.supervision === null
    ? undefined
    : (options.supervision ?? createComputerBrowserSupervision());
  return new BrowserRouter([
    createScoutCompanionAdapter(),
    createScoutDesktopAdapter(),
    createScoutNativeBrowserAdapter(),
    createScoutSafariAdapter(),
    createBrowserUseAdapter(),
  ], { supervision });
}
