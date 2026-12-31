import { version } from "../../../package.json";

// Capture this build's version even if its bundle moves or an update replaces the package on disk.
export const SCOUT_APP_VERSION: string = version;
