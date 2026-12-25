// The runtime functions tool handlers load on demand. A named list, because a
// dynamic import of the runtime's own entry points would keep all of them.
export { execSystemFile, findNearestProjectRoot, reporterHarness, submitDiagnosticReport } from "@openscout/runtime/setup";
export { detectCurrentLiveTerminalSession, detectRexBlockHarness, readNativeAppThreads } from "@openscout/runtime/harnesses";
