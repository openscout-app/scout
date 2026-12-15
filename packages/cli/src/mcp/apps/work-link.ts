import type { App } from "@modelcontextprotocol/ext-apps/app-with-deps";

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

export type OpenWorkResult = "opened" | "unconfirmed" | "failed";

/** Codex can acknowledge ui/open-link for loopback without opening a page. */
export async function openWorkLink(app: LinkHost, url: URL): Promise<OpenWorkResult> {
  const caps = app.getHostCapabilities();
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  const workId = /^\/work\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*)$/.exec(url.pathname)?.[1];
  const openAIHost = /codex|chatgpt|openai/i.test(app.getHostVersion()?.name ?? "") || "openai" in globalThis;
  const preferLocal = local && (openAIHost || !caps?.openLinks);
  if (preferLocal && workId && !url.search && !url.hash && caps?.serverTools) {
    try {
      const result = await app.callServerTool({
        name: "scout_work_open",
        arguments: { workId, origin: url.origin },
      });
      const receipt = result.structuredContent as { opened?: boolean } | undefined;
      if (!result.isError && receipt?.opened === true) return "opened";
    } catch {
      // An older or restricted server may only support the host link bridge.
    }
  }
  if (!caps?.openLinks) return "failed";
  try {
    const result = await app.openLink({ url: url.href });
    if (result.isError) return "failed";
    return preferLocal ? "unconfirmed" : "opened";
  } catch {
    return "failed";
  }
}
