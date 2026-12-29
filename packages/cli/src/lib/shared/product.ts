import { version } from "../../../package.json";

export const SCOUT_PRODUCT_NAME = "Scout";
// Capture this build's version even if its bundle moves or an update replaces the package on disk.
export const SCOUT_APP_VERSION: string = version;
