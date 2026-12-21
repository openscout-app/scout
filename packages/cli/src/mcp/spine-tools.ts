import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** A legacy tool handler captured at registration, for the spine to dispatch to. */
export type CapturedScoutTool = {
  config: unknown;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult> | CallToolResult;
};

export type CapturedScoutTools = ReadonlyMap<string, CapturedScoutTool>;

type RawRegister = (...args: unknown[]) => unknown;

/**
 * Register ask/work/find. Each op validates its own fields, then calls the
 * captured handler that already serves it under the default profile.
 */
export function registerSpineTools(register: RawRegister, captured: CapturedScoutTools): void {
  void register;
  void captured;
}
