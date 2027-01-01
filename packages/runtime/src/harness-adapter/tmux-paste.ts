import type { AgentHarness } from "@openscout/protocol";
import { tmuxPaneTailComposerState } from "../local-agents/tmux-composer.js";

export function tmuxPasteMatcher(harness?: AgentHarness) {
  return harness === "claude" ? claudePasteVisible : undefined;
}

// Only the active input counts. Transcript echoes and dim suggestions can
// both contain the prompt before the PTY has processed our bracketed paste.
function claudePasteVisible(frame: string, prompt: string): string | null {
  const input = tmuxPaneTailComposerState(frame);
  if (!input) return null;
  if (/^\[Pasted text #\d+(?: \+\d+ lines?)?\]$/.test(input)) return input;
  const compact = (value: string) => value.replace(/\s+/g, "");
  return compact(input) === compact(prompt) ? input : null;
}
