import type { Card } from "./card.ts";

// The card can ask for a prompt. It never sees or submits the operator's choice.
export async function reviewPermission(
  card: Card,
  target: { sessionId: string } | { flightId: string } | { requestId: string },
): Promise<string> {
  try {
    const result = await card.call({ name: "scout_permission_review", arguments: target });
    if (!result.isError && result.structuredContent?.opened === true) return "Confirmation requested. Check the action in the system prompt.";
  } catch { /* A lost response does not mean the prompt failed to open. */ }
  return "Couldn’t confirm a single local request. Refresh or open Scout to check.";
}
