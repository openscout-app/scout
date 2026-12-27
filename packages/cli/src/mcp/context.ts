import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { BrokerJsonRequest } from "../lib/core/broker/request.ts";
import type { LedgerCards } from "./apps/ledger-cards.ts";
import type { BoardToolDeps } from "./tools/board-tools.ts";
import type { ScoutQueryGrant } from "./local-tool-profile.ts";
import type { ScoutMcpDependencies, ScoutMcpSessionScope } from "./schemas.ts";

/**
 * Execution-time call scope for an MCP tool invocation or app callback.
 *
 * In shared-HTTP mode (`shared-tools.ts`), `env`, `defaultCurrentDirectory`,
 * and `scope` resolve through AsyncLocalStorage for the active connection and
 * request. Registrars must only read this inside execution callbacks—never at
 * tool registration time—so shared tool definitions never capture a single
 * session's environment.
 */
export interface McpCallScope {
  readonly env: NodeJS.ProcessEnv;
  readonly defaultCurrentDirectory: string;
  currentDirectory: (explicit?: string) => string;
  readonly scope: ScoutMcpSessionScope | undefined;
}

export interface McpAliasCaller {
  actorId: string;
  currentDirectory: string;
  metadata: {
    sessionId?: string;
  };
}

/**
 * Shared registration context passed to modular MCP tool and app registrars.
 *
 * Intentionally omits top-level `env`, `defaultCurrentDirectory`, and `scope`
 * properties so registrars cannot read per-session state during server build.
 */
export interface McpServerContext {
  readonly server: McpServer;
  readonly deps: ScoutMcpDependencies;
  readonly toolFilter: (toolName: string) => boolean;
  readonly queryGrantFilter: (grant: ScoutQueryGrant) => boolean;
  readonly codex: boolean;
  readonly remotePrincipal: boolean;
  readonly exposeDeprecatedInvocationsAsk: boolean;
  readonly hasCustomBrokerSectionDeps: boolean;
  readonly configuredWebPort: string;
  readonly registerTool: McpServer["registerTool"];
  readonly call: () => McpCallScope;
  readonly brokerRequest: BrokerJsonRequest;
  readonly aliasToolCaller: (
    senderId: string | undefined,
    currentDirectory: string,
  ) => Promise<McpAliasCaller>;
  readonly boardReadDeps: Pick<BoardToolDeps, "readBoard" | "resolveWorkUrl">;
  readonly ledgerCards?: LedgerCards;
}
