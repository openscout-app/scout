import { SCOUT_LAUNCHABLE_HARNESSES, type AgentHarness } from "@openscout/protocol";

import { SUPPORTED_LOCAL_AGENT_HARNESS_IDS } from "./harness-adapter/catalog-descriptors.js";

/** Routing metadata is safe for CLI clients to import without loading adapters. */
export const SUPPORTED_LOCAL_AGENT_HARNESSES: AgentHarness[] = [...SUPPORTED_LOCAL_AGENT_HARNESS_IDS];
export const SUPPORTED_SCOUT_HARNESSES: AgentHarness[] = [...SCOUT_LAUNCHABLE_HARNESSES];
