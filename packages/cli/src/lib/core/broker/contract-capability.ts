import { RUN_CONTRACT_SCHEMA, WATCH_SETUPS_CAPABILITY, WORK_COVERAGE_CAPABILITY } from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { assertBrokerNodeCapability } from "./broker-capability.ts";

/** Older brokers accept unknown work fields and would dispatch uncontracted work. */
export function requireRunContracts(baseUrl: string, socketPath?: string) {
  return assertBrokerNodeCapability({
    baseUrl, capability: RUN_CONTRACT_SCHEMA, actionLabel: "starting contracted work",
    readNode: () => requestScoutBrokerJson(baseUrl, "/v1/node", { socketPath }),
  });
}

export function requireWorkCoverage(baseUrl: string, socketPath?: string) {
  return assertBrokerNodeCapability({
    baseUrl, capability: WORK_COVERAGE_CAPABILITY, actionLabel: "setting work coverage",
    readNode: () => requestScoutBrokerJson(baseUrl, "/v1/node", { socketPath }),
  });
}

/** Older runtimes would start the work and drop the watcher without a word. */
export function requireWatchSetups(baseUrl: string, socketPath?: string) {
  return assertBrokerNodeCapability({
    baseUrl, capability: WATCH_SETUPS_CAPABILITY, actionLabel: "attaching a watcher",
    readNode: () => requestScoutBrokerJson(baseUrl, "/v1/node", { socketPath }),
  });
}
