import type { CallToolResult } from "./host-bridge.ts";

/** The operator Inbox is for decisions. Direct messages live under the sender. */
export function messagesPath(senderId: unknown): string {
  const id = typeof senderId === "string" ? senderId.trim() : "";
  return id && id !== "." && id !== ".." ? `/messages/agent/${encodeURIComponent(id)}` : "/messages";
}

export type ChannelQuery = { view: "channel"; channel: string; limit: number; since?: number };

/** Read identity is diagnostic. Refresh with the original name, never the display label. */
export function channelRead(result: CallToolResult, previous?: ChannelQuery) {
  const sc = result.structuredContent;
  const channel = previous?.channel ?? sc?.channel;
  if (typeof channel !== "string" || !channel) return null;
  const query: ChannelQuery = previous ?? {
    view: "channel", channel,
    limit: typeof sc?.limit === "number" ? sc.limit : 20,
    ...(typeof sc?.since === "number" ? { since: sc.since } : {}),
  };
  const identity = [
    typeof sc?.readAs === "string" && (sc.nameRewritten || sc.readAs !== channel) ? `Read as ${sc.readAs}` : "",
    typeof sc?.conversationId === "string" ? sc.conversationId : "",
  ].filter(Boolean).join(" · ");
  const failed = result.isError || sc?.ok === false || !Array.isArray(sc?.messages);
  return { query, identity, error: failed ? "Channel history is unavailable. Try again." : null };
}
