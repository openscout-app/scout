import {
  focusTtyWithComputerAgent, listTerminalsWithComputerAgent,
  type HostAgentFailure, type HostAgentFocusResult, type HostAgentFocusedTerminal, type HostAgentTerminal, type HostAgentTerminalsResult,
} from "./in-place/computer-agent-composer.js";

// The runtime's side of two host-agent calls: list the terminal tabs, and
// bring one to the front by tty. The runtime holds the connection to the Scout
// Computer agent; a local client (the web server) asks the runtime instead of
// scripting the terminal itself. Nothing here types text.

export type HostAgentTerminalsDeps = {
  list?: () => Promise<HostAgentTerminalsResult>;
  focus?: (tty: string) => Promise<HostAgentFocusResult>;
};

export type HostAgentTerminalsError = { error: string; detail?: string };
export type HostAgentTerminalsListBody = { terminals: HostAgentTerminal[]; count: number; truncated: boolean };
export type HostAgentTerminalFocusBody = { focused: HostAgentFocusedTerminal };

function failure(result: HostAgentFailure): { status: number; body: HostAgentTerminalsError } {
  switch (result.kind) {
    case "unreachable":
      return { status: 503, body: { error: "host_agent_unavailable", detail: "Scout Computer is not running or not reachable on this machine." } };
    case "unsupported":
      return { status: 503, body: { error: "host_agent_unsupported", detail: `This Scout Computer predates ${result.method}; update it.` } };
    case "agent_error":
      return { status: 502, body: { error: "host_agent_error", detail: result.message } };
  }
}

export async function readHostAgentTerminals(deps: HostAgentTerminalsDeps = {}): Promise<{ status: number; body: HostAgentTerminalsListBody | HostAgentTerminalsError }> {
  const result = await (deps.list ?? listTerminalsWithComputerAgent)();
  if (result.kind !== "ok") return failure(result);
  return { status: 200, body: { terminals: result.terminals, count: result.count, truncated: result.truncated } };
}

/** `input` is the parsed request body: `{ "tty": "ttys003" }` and nothing else is read. */
export async function focusHostAgentTerminal(deps: HostAgentTerminalsDeps, input: unknown): Promise<{ status: number; body: HostAgentTerminalFocusBody | HostAgentTerminalsError }> {
  const invalid = { status: 400, body: { error: "invalid_tty", detail: "tty must be a terminal device name such as ttys003." } };
  const tty = input && typeof input === "object" && !Array.isArray(input) ? (input as { tty?: unknown }).tty : undefined;
  if (typeof tty !== "string") return invalid;
  const result = await (deps.focus ?? focusTtyWithComputerAgent)(tty);
  switch (result.kind) {
    case "ok": return { status: 200, body: { focused: result.focused } };
    case "invalid_tty": return invalid;
    case "not_found": return { status: 404, body: { error: "terminal_not_found", detail: result.message } };
    default: return failure(result);
  }
}
