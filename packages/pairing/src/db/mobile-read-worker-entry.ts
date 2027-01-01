/** Synchronous SQLite belongs here, never on the encrypted bridge's event loop. */
import { parentPort } from "node:worker_threads";
import { queryMobileFleet } from "./mobile/fleet.ts";
import { queryMobileAgentDetail } from "./mobile/agents.ts";
import { queryTerminalSessions } from "./terminal-sessions.ts";
import { queryHeartrate } from "./activity.ts";

import type { MobileReadRequest } from "./mobile-read.ts";

function assertNever(kind: never): never {
  throw new Error(`Unknown mobile read: ${kind}`);
}

const port = parentPort;
if (!port) throw new Error("Mobile reader requires a worker thread");
port.on("message", ({ id, kind, options }: MobileReadRequest) => {
  try {
    let value: unknown;
    switch (kind) {
      case "fleet": value = queryMobileFleet(options); break;
      case "heartrate": value = queryHeartrate(); break;
      case "agentDetail": value = queryMobileAgentDetail(options); break;
      case "terminalSessions": value = queryTerminalSessions(options); break;
      default: assertNever(kind);
    }
    port.postMessage({ id, value });
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
