import { callComputerAgent, type ComputerAgentCall } from "../computer-use/index.js";

// In-place delivery through the Scout Computer agent, which holds the
// Accessibility and Apple Events grants. The runtime never runs the
// ScoutComputer binary itself for this: a child process would act with the
// runtime's own permissions, not the agent's.

export const CODEX_APP_BUNDLE_ID = "com.openai.codex";
export const COMPOSER_METHODS = ["composer.focus", "composer.submit"] as const;
export const TERMINAL_METHODS = ["terminal.typeText"] as const;

/**
 * The methods the running agent says it has, from `ping` (which needs no
 * token). Null when the agent isn't reachable. An agent built before these
 * methods existed lists none, so callers fall back instead of failing.
 */
export async function computerAgentMethods(call: ComputerAgentCall = callComputerAgent): Promise<ReadonlySet<string> | null> {
  const reply = await call("ping", {}, { timeoutMs: 3_000 }).catch(() => null);
  if (!reply?.ok) return null;
  return new Set((reply.result?.methods ?? "").split(",").map((name) => name.trim()).filter(Boolean));
}

/** Whether the agent is reachable and has every one of `methods`. */
export async function computerAgentCan(methods: readonly string[], call: ComputerAgentCall = callComputerAgent): Promise<boolean> {
  const have = await computerAgentMethods(call);
  return have !== null && methods.every((method) => have.has(method));
}

/**
 * Submits a reply already sitting in the app's composer. The agent focuses
 * the one text element whose whole value is the reply (never a Send label or
 * a coordinate), `beforeSubmit` rechecks the thread, and the agent checks
 * again that the focused element still holds the reply before it presses
 * Return in that process only.
 */
export async function submitComputerAgentComposer(
  text: string,
  beforeSubmit: () => Promise<void>,
  call: ComputerAgentCall = callComputerAgent,
  bundleId: string = CODEX_APP_BUNDLE_ID,
): Promise<void> {
  // Finding the composer can mean waiting for an Electron app to publish its
  // accessibility tree.
  const focused = await call("composer.focus", { bundleId, text }, { timeoutMs: 15_000 });
  const pid = focused.ok ? focused.result?.pid : undefined;
  if (!pid) throw new Error(`Scout Computer could not focus the exact composer; nothing submitted. Use draft mode. ${focused.error ?? ""}`.trim());
  await beforeSubmit();
  const sent = await call("composer.submit", { bundleId, text, pid }, { timeoutMs: 5_000 });
  if (!sent.ok) {
    // The agent refuses before pressing anything when the composer changed.
    // A timeout leaves it unknown, so the transcript decides.
    throw new Error(sent.error?.includes("nothing was submitted")
      ? `${sent.error} Use draft mode.`
      : "Scout Computer did not confirm the Return action; check the transcript before retrying.");
  }
}

/** Types into the terminal tab that owns `tty` and presses Return. */
export async function typeIntoTtyWithComputerAgent(
  tty: string,
  body: string,
  call: ComputerAgentCall = callComputerAgent,
): Promise<void> {
  const reply = await call("terminal.typeText", { tty, text: body, enter: "true" }, { timeoutMs: 15_000 });
  if (!reply.ok) throw new Error(reply.error ?? `Scout Computer could not type into ${tty}.`);
}
