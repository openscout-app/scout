import { RUN_CONTRACT_SCHEMA } from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { assertBrokerNodeCapability } from "./broker-capability.ts";

/** Older brokers accept unknown work fields and would dispatch uncontracted work. */
export function requireRunContracts(baseUrl: string, socketPath?: string) {
  return assertBrokerNodeCapability({
    baseUrl, capability: RUN_CONTRACT_SCHEMA, actionLabel: "starting contracted work",
    readNode: () => requestScoutBrokerJson(baseUrl, "/v1/node", { socketPath }),
  });
}
