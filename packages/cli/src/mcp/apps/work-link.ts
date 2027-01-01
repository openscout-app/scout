import type { Card } from "./card.ts";
import type { App } from "./host-bridge.ts";

type LinkHost = Pick<App, "getHostCapabilities" | "getHostVersion" | "openLink" | "callServerTool">;

export function workLink(data: { workUrl?: string | null; followUrl?: string | null }): URL | null {
  for (const value of [data.workUrl, data.followUrl]) {
    if (!value) continue;
    try {
      const url = new URL(value);
      if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) return url;
    } catch {
      // A malformed Work link need not hide a usable follow link.
    }
  }
  return null;
}

export type OpenLinkResult = "opened" | "unconfirmed" | "failed";

/** A Codex host can acknowledge ui/open-link without opening a local URL. */
export async function openScoutLink(app: LinkHost, url: URL): Promise<OpenLinkResult> {
  const caps = app.getHostCapabilities();
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  const name = app.getHostVersion()?.name ?? "";
  const openAIHost = /codex|chatgpt|openai/i.test(name) || "openai" in globalThis;
  if (local && (openAIHost || !caps?.openLinks) && caps?.serverTools && !url.hash) {
    const workId = !url.search && /^\/work\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)$/.exec(url.pathname)?.[1];
    try {
      const result = await app.callServerTool({
        name: "scout_work_open",
        arguments: { origin: url.origin, ...(workId ? { workId } : { page: url.pathname + url.search }) },
      }, { timeout: 6000, resetTimeoutOnProgress: false });
      return !result.isError && result.structuredContent?.opened === true ? "opened" : "failed";
    } catch (error) {
      // An older server may lack the tool. Never repeat a denied or timed-out open.
      if ((error as { code?: number })?.code !== -32601 && !/unknown tool/i.test(String(error))) return "failed";
    }
  }
  if (!caps?.openLinks) return "failed";
  try {
    const result = await app.openLink({ url: url.href }, { timeout: 3000 });
    if (result?.isError || result?.opened === false) return "failed";
    // A bare acknowledgement from an embedding client need not mean the
    // browser accepted it. Keep the address available without opening twice.
    return result?.opened === true ? "opened" : "unconfirmed";
  } catch {
    return "failed";
  }
}

/** Only the cards with outbound links need the navigation bridge. */
export async function openCardLink(card: Card, value: string | URL): Promise<void> {
  const url = workLink({ workUrl: String(value) });
  if (!url || card.opening?.href === url.href) return;
  card.opening = url;
  if (card.linkFallback) { card.linkFallback = null; card.render(); }
  const timer = setTimeout(() => {
    if (card.opening === url) { card.linkFallback = url.href; card.render(); }
  }, 500);
  const result = await openScoutLink(card.app, url);
  clearTimeout(timer);
  if (card.opening !== url) return;
  card.opening = null;
  card.linkFallback = result === "opened" ? null : url.href;
  card.render();
}
