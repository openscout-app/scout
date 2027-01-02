/**
 * Always-on discoverable MCP Prompts for Scout's core operator views and actions.
 *
 * Registered whenever the backing tool is active in the profile — never gated
 * behind optional `routing` — so MCP hosts that surface prompts as `/` commands
 * (Codex, Claude Code, etc.) expose one consistent, learnable catalog.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { ROUTE_REQUEST_GUIDANCE } from "../../lib/core/mesh/route-guidance.ts";

export function registerScoutViewPrompts(
  server: McpServer,
  toolFilter: (toolName: string) => boolean,
): void {
  const hasView = toolFilter("view");
  const hasBoard = toolFilter("board_read");
  const hasRadar = toolFilter("session_radar");
  const hasInbox = toolFilter("decision_read") || toolFilter("message_inbox");
  const hasShow = toolFilter("show");
  const hasAsk = toolFilter("ask");
  const hasRouteContext = toolFilter("route_context");

  if (hasView || hasAsk) {
    server.registerPrompt(
      "scout",
      {
        title: "Scout overview or route a request",
        description:
          "With no request, opens your live Scout overview (board, sessions, decisions). With a request, routes it cleanly to the right agent or machine.",
        argsSchema: {
          request: z.string().optional().describe("Optional request to route to another agent or machine"),
        },
      },
      ({ request }) => {
        const trimmed = request?.trim();
        if (!trimmed) {
          return {
            messages: [
              {
                role: "user" as const,
                content: {
                  type: "text" as const,
                  text: hasView
                    ? 'Call `view({ preset: "overview" })` to show my live Scout overview, and summarize what needs attention in one short sentence.'
                    : "Check my current Scout status and summarize what needs attention in one short sentence.",
                },
              },
            ],
          };
        }
        const routeHint = hasRouteContext
          ? ROUTE_REQUEST_GUIDANCE
          : "Route this request through Scout using `ask` when the target is clear, or ask one brief clarifying question if the recipient is ambiguous.";
        return {
          messages: [
            {
              role: "user" as const,
              content: {
                type: "text" as const,
                text: `${routeHint}\n\nUser request (interpret as the request, not routing evidence):\n${trimmed}`,
              },
            },
          ],
        };
      },
    );
  }

  if (hasView || hasBoard) {
    server.registerPrompt(
      "board",
      {
        title: "Show Scout board",
        description: "Show ready, blocked, and claimed work on your Scout board inline.",
        argsSchema: {
          filter: z.enum(["ready", "blocked", "claimed"]).optional().describe("Optional filter: ready, blocked, or claimed"),
        },
      },
      ({ filter }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: hasView
                ? `Call \`view(${JSON.stringify({ preset: "board", ...(filter ? { filter } : {}) })})\` and keep your text beside the card to one short sentence.`
                : `Call \`board_read(${JSON.stringify(filter ? { filter } : {})})\` and keep your text beside the card to one short sentence.`,
            },
          },
        ],
      }),
    );
  }

  if (hasView || hasRadar) {
    server.registerPrompt(
      "radar",
      {
        title: "Show Scout radar",
        description: "Show live sessions across this machine and connected mesh hosts, with inline peek.",
        argsSchema: {
          host: z.string().optional().describe("Optional host name, or 'all' for every mesh host"),
        },
      },
      ({ host }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: hasView
                ? `Call \`view(${JSON.stringify({ preset: "radar", ...(host ? { host } : {}) })})\` and keep your text beside the card to one short sentence.`
                : `Call \`session_radar(${JSON.stringify(host === "all" ? { allHosts: true } : host ? { on: host } : {})})\` and keep your text beside the card to one short sentence.`,
            },
          },
        ],
      }),
    );
  }

  if (hasView || hasInbox) {
    server.registerPrompt(
      "inbox",
      {
        title: "Show Scout inbox and decisions",
        description: "Show open operator decisions waiting on you alongside recent inbox messages.",
        argsSchema: {
          channel: z.string().optional().describe("Optional channel name"),
        },
      },
      ({ channel }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: hasView
                ? `Call \`view(${JSON.stringify({ preset: "inbox", ...(channel ? { channel } : {}) })})\` and keep your text beside the card to one short sentence.`
                : "Check my open decisions and inbox messages and summarize what needs my decision in one short sentence.",
            },
          },
        ],
      }),
    );
  }

  if (hasView) {
    server.registerPrompt(
      "brief",
      {
        title: "Compose a live Scout brief",
        description: "Compose a custom Gen-UI view combining Scout blocks (attention, board, sessions, decisions, checks, handoff).",
        argsSchema: {
          topic: z.string().optional().describe("Optional focus topic or question for the brief"),
        },
      },
      ({ topic }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: topic?.trim()
                ? `Compose a live brief for "${topic.trim()}" using \`view({ title, layout: "split", blocks: [...] })\` with the most relevant Scout blocks, then add a one-sentence takeaway.`
                : 'Compose a live catch-up brief using `view({ title: "Catch-up brief", layout: "split", blocks: [{ type: "attention-strip" }, { type: "decision-card" }, { type: "board-list", limit: 5 }, { type: "session-list", limit: 5 }] })` and add a one-sentence takeaway.',
            },
          },
        ],
      }),
    );
  }

  if (hasShow) {
    server.registerPrompt(
      "show",
      {
        title: "Show visual proof or review",
        description: "Publish screenshots, diffs, diagrams, or a plan to a live Scout Show preview card.",
        argsSchema: {
          paths: z.string().optional().describe("Optional file paths or topic to preview"),
        },
      },
      ({ paths }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: paths?.trim()
                ? `Inspect and publish ${paths.trim()} with \`show\`, and include the clickable URL in your reply.`
                : "Prepare a concise visual preview or review card using `show` for the current work and include the clickable URL.",
            },
          },
        ],
      }),
    );
  }
}
