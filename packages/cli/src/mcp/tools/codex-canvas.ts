import { required } from "../../lib/shared/errors.ts";
import { resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { readSafeArtifactPreview, SCOUT_SHOW_PREVIEW_TOOL_META } from "../mcp-apps.ts";

/** A one-shot Canvas review. Never publish a Show, fetch a URL or grant the iframe a file reader. */
export function registerCodexCanvas(
  server: McpServer,
  workspace: string | (() => string),
  home?: string | (() => string | undefined),
) {
  server.registerTool("show", {
    title: "Review in Scout Canvas",
    description: "Preview one artifact inline and invite feedback. Supply text, an Arc diagram as JSON text (format arc), or a user-selected image or text file under the server workspace. No broker or publishing. Never include credentials or session logs.",
    inputSchema: z.object({
      title: z.string().trim().min(1).max(150),
      content: z.string().min(1).max(24000).optional(),
      format: z.enum(["text", "arc"]).optional(),
      path: z.string().min(1).optional(),
      questions: z.array(z.string().trim().min(1).max(300)).max(4).optional(),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    _meta: SCOUT_SHOW_PREVIEW_TOOL_META,
  }, async ({ title, content, format, path, questions }) => {
    if (Boolean(path) === Boolean(content)) throw new Error("Supply exactly one of content or path.");
    const resolvedWorkspace = typeof workspace === "function" ? workspace() : workspace;
    const resolvedHome = typeof home === "function" ? home() : home;
    const root = resolve(resolvedWorkspace);
    const name = format === "arc" ? "review.arc.json" : "review.txt";
    const initialPreview = path
      ? readSafeArtifactPreview(resolve(root, path), 48000, {
        allowedRoots: root === "/" || (resolvedHome && root === resolve(resolvedHome)) ? [] : [root],
        homeDir: resolvedHome,
      })
      : { ok: true, path: "", name, ext: format === "arc" ? ".json" : ".txt", kind: "text",
          mime: "text/plain", size: Buffer.byteLength(required(content, "canvas content")), content };
    if (!initialPreview.ok || initialPreview.kind === "binary") {
      throw new Error(("error" in initialPreview && initialPreview.error) || "Choose a text file or a supported image up to 512 KiB.");
    }
    const prompts = questions?.length ? questions : ["What would you change?"];
    return {
      content: [{ type: "text", text: [title, ...prompts].join("\n") }],
      structuredContent: { title, audience: "Canvas", paths: [], initialPreview, questions: prompts },
    };
  });
}
