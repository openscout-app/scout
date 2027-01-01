import { projectCodexAssistantStreamText, projectCodexAssistantText, type CodexHostMetadata } from "./codex/host-metadata.js";
import { projectOpenCodeGreeting, type OpenCodeGreeting } from "./opencode/host-metadata.js";

/** Project an accumulated assistant message before clipping it for any display.
 * The caller owns role checks. A harness without a reader keeps the exact text. */
export function projectHarnessAssistantText(
  harness: string | null | undefined,
  text: string,
  { streaming = false }: { streaming?: boolean } = {},
): { text: string; hostMetadata: (CodexHostMetadata | OpenCodeGreeting)[] } {
  switch (harness) {
    case "codex":
    case "codex-cloud":
    case "codex_app_server":
    case "codex-app-server":
      return streaming ? projectCodexAssistantStreamText(text) : projectCodexAssistantText(text);
    case "opencode":
    case "opencode-v2":
    case "opencode-acp":
      return projectOpenCodeGreeting(text, streaming);
    default:
      return { text, hostMetadata: [] };
  }
}
