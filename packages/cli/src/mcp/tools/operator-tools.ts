import { required } from "../../lib/shared/errors.ts";
import { resolve } from "node:path";
import { createTextContent } from "../helpers.ts";
import type { McpServerContext } from "../context.ts";
import { resolveShowInputs } from "../../lib/core/show-brief.ts";
import { resolveCallerSessionEnv } from "../../lib/session-env.ts";
import { setShowVisibility, showVisibilityId } from "../../lib/core/broker/show-visibility.ts";
import { detectBeforeAfterPairs, readSafeArtifactPreview, SCOUT_SHOW_PREVIEW_TOOL_META } from "../mcp-apps.ts";
import { announcementInput, announcementResult } from "@openscout/runtime/client";
import { sendAnnouncement } from "../../lib/announce.ts";
import { sendOperatorNotification } from "../../lib/notify.ts";
import { shareShowWithTeam } from "../../lib/core/team-share.ts";
import { lazyCall } from "../lazy.ts";
import * as z from "zod/v4";

const reporterHarness = lazyCall(() => import("../runtime-tools.ts"), "reporterHarness");

export function registerOperatorTools(ctx: McpServerContext): void {
  // The runtime publishes only files inside this directory's worktree, so a
  // remote principal must not choose it.
  const callerDirectoryField = ctx.remotePrincipal ? {} : {
    currentDirectory: z.string().max(4096).optional().describe("Your project or worktree path (absolute). Pass it when the MCP server may have started in another folder."),
  };
  const callerDirectory = (input: object): string => {
    const explicit = ctx.remotePrincipal ? undefined : (input as { currentDirectory?: string }).currentDirectory;
    const fallback = ctx.call().defaultCurrentDirectory;
    // The runtime has its own working directory, so never send it a relative one.
    return explicit?.trim() ? resolve(fallback, explicit.trim()) : fallback;
  };

  ctx.registerTool("announce", {
    title: "Voice Announcement",
    description: "Speak a short milestone to the local operator. Use sparingly when they are away from the keyboard: a release shipped, a long build finished, or approval is needed. Never speak secrets.",
    inputSchema: announcementInput,
    outputSchema: announcementResult,
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    const result = await sendAnnouncement(ctx.deps.resolveBrokerUrl(), input);
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  });

  ctx.registerTool("notify", {
    title: "Notify Operator",
    description: "Send a durable notification directly to the operator (including iPhone push via openscout.app) without creating a chat room. Can point to any destination in Scout (inbox, swarm, session, chat, work, show, agent, project, terminal, ops, settings, or explicit in-app route) and carries a dedicated durable JSON payload. Returns the saved notification record and honest push delivery receipt.",
    inputSchema: z.strictObject({
      title: z.string().min(1).max(180).describe("Short lock-screen and inbox headline."),
      body: z.string().max(4000).optional().describe("Detail text shown in the notification and inbox."),
      subtitle: z.string().max(160).optional().describe("Optional compact subtitle."),
      urgency: z.enum(["interrupt", "badge", "silent"]).optional().describe("Push delivery urgency. Defaults to interrupt (sound + lock screen)."),
      level: z.enum(["time-sensitive", "active", "passive"]).optional().describe("iOS interruption level. Defaults to active for interrupt pushes."),
      collapseId: z.string().max(64).optional().describe("Optional dedupe/collapse key to replace an earlier notification."),
      project: z.string().max(120).optional().describe("Project name context."),
      senderName: z.string().max(80).optional().describe("Display name for the sending agent."),
      target: z.strictObject({
        destination: z.enum(["inbox", "home", "chat", "session", "swarm", "work", "show", "agent", "project", "terminal", "ops", "settings", "route"]).optional().describe("Where tapping the notification lands in Scout. Defaults to inbox."),
        path: z.string().max(240).optional().describe("Explicit in-app path starting with '/', e.g. '/swarms/foo?view=mission&take=burst'."),
        conversationId: z.string().max(200).optional(),
        messageId: z.string().max(200).optional(),
        sessionId: z.string().max(200).optional(),
        turnId: z.string().max(200).optional(),
        blockId: z.string().max(200).optional(),
        swarmId: z.string().max(200).optional(),
        workId: z.string().max(200).optional(),
        showId: z.string().max(200).optional(),
        flightId: z.string().max(200).optional(),
        requestId: z.string().max(200).optional(),
        agentId: z.string().max(200).optional(),
        project: z.string().max(120).optional(),
        host: z.string().max(120).optional(),
        params: z.record(z.string(), z.string()).optional(),
      }).optional().describe("Where in Scout tapping this notification opens (defaults to inbox)."),
      payload: z.record(z.string(), z.unknown()).optional().describe("Dedicated durable JSON payload stored with the notification for any client to inspect later."),
      actions: z.array(z.union([
        z.string().min(1).max(60),
        z.strictObject({
          id: z.string().min(1).max(60),
          label: z.string().min(1).max(60),
          style: z.enum(["default", "primary", "destructive"]).optional(),
        }),
      ])).max(6).optional().describe("Optional action choices attached to the notification."),
      ...callerDirectoryField,
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    const currentDirectory = callerDirectory(input);
    const caller = await ctx.aliasToolCaller(undefined, currentDirectory).catch(() => null);
    const result = await sendOperatorNotification(ctx.deps.resolveBrokerUrl(), {
      title: input.title,
      ...(input.body ? { body: input.body } : {}),
      ...(input.subtitle ? { subtitle: input.subtitle } : {}),
      ...(input.urgency ? { urgency: input.urgency } : {}),
      ...(input.level ? { level: input.level } : {}),
      ...(input.collapseId ? { collapseId: input.collapseId } : {}),
      ...(input.project ? { project: input.project } : {}),
      sender: {
        name: input.senderName?.trim() || caller?.actorId || ctx.call().env.OPENSCOUT_AGENT?.trim() || "Scout",
        ...((caller?.actorId || ctx.call().env.OPENSCOUT_AGENT?.trim()) ? { agentId: (caller?.actorId || ctx.call().env.OPENSCOUT_AGENT?.trim()) } : {}),
      },
      ...(input.target ? { target: input.target } : {}),
      ...(input.payload ? { payload: input.payload } : {}),
      ...(input.actions ? { actions: input.actions } : {}),
    });
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: { ...result },
    };
  });

  if (!ctx.codex) ctx.registerTool("show", {
    title: "Show Your Work",
    description: "Publish a local screenshot, document, `*.arc.json`, `*.openapi.yaml` contract, paired `*-before.png`/`*-after.png`, HTML, or brief directory to a clickable Scout discussion URL. Re-showing creates a new version. Never show secrets or transcripts."
      + (ctx.remotePrincipal ? "" : " Use remove or restore with the returned id to change a card's visibility. Files and direct links stay intact. Use share only when the person asked to share with their team."),
    inputSchema: z.strictObject({
      ...(ctx.remotePrincipal ? {} : {
        remove: showVisibilityId.optional().describe("Show ID to remove from the gallery, including its attachments."),
        restore: showVisibilityId.optional().describe("Show ID to return to the gallery."),
        dryRun: z.boolean().optional().describe("Preview a removal or restoration."),
        share: z.string().min(1).max(200).optional().describe("Also give teammates a sign-in link: `everyone`, or one person's name. Several files share one link."),
        shareDays: z.number().int().min(1).max(365).nullable().optional().describe("Days until the link stops working for them. Null never expires. Omit to keep what it has."),
        shareSpace: z.string().min(1).max(200).optional().describe("Team space, when the person is in more than one."),
      }),
      path: z.string().min(1).optional().describe("Single workspace file or brief directory path."),
      paths: z.array(z.string().min(1)).max(12).optional().describe("Multiple file paths bundled into one packet."),
      title: z.string().max(200).optional().describe("Headline for the discussion page."),
      caption: z.string().max(4000).optional().describe("Summary note shown with the material."),
      questions: z.array(z.string().min(1).max(400)).max(8).optional().describe("Questions or decisions for the operator."),
      audience: z.enum(["pair", "review", "social"]).optional().describe("Framing: pair (default), review, or social (strips internal metadata)."),
      ...callerDirectoryField,
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    _meta: SCOUT_SHOW_PREVIEW_TOOL_META,
  }, async input => {
    // The directory says who is calling, not what to publish, so visibility changes ignore it.
    const { remove, restore, dryRun = false, currentDirectory: _directory, ...publication } = input as typeof input & { currentDirectory?: string };
    const id = remove ?? restore;
    if (id !== undefined) {
      if (ctx.remotePrincipal || typeof id !== "string" || typeof dryRun !== "boolean"
        || (remove && restore) || Object.keys(publication).length) {
        throw new Error("Use one of remove or restore with a show ID and optional dryRun.");
      }
      const result = await setShowVisibility(ctx.deps.resolveBrokerUrl(), id, remove !== undefined, dryRun);
      return { content: createTextContent(result), structuredContent: { ...result } };
    }
    if (input.dryRun !== undefined) throw new Error("dryRun requires remove or restore.");
    const { share, shareDays, shareSpace } = input as { share?: string; shareDays?: number | null; shareSpace?: string };
    if (!share && (shareDays !== undefined || shareSpace)) throw new Error("shareDays and shareSpace require share.");
    if (!input.path && (!input.paths || input.paths.length === 0)) {
      throw new Error("show requires either `path` or `paths`");
    }
    const currentDirectory = callerDirectory(input);
    const rawPaths = input.paths && input.paths.length > 0 ? input.paths : [required(input.path, "path")];
    const resolved = await resolveShowInputs({
      paths: rawPaths,
      cwd: currentDirectory,
      title: input.title,
      caption: input.caption,
      questions: input.questions,
      audience: input.audience,
    });
    const caller = await ctx.aliasToolCaller(undefined, currentDirectory);
    const { harness } = resolveCallerSessionEnv(ctx.call().env);
    const payload = {
      ...(resolved.paths.length === 1 ? { path: resolved.paths[0] } : { paths: resolved.paths }),
      ...(resolved.title ? { title: resolved.title } : {}),
      ...(resolved.caption !== undefined ? { caption: resolved.caption } : {}),
      ...(resolved.questions.length > 0 ? { questions: resolved.questions } : {}),
      ...(resolved.audience ? { audience: resolved.audience } : {}),
      caller: {
        ...caller,
        metadata: {
          ...caller.metadata,
          harness,
        },
      },
    };
    const result = await ctx.brokerRequest<Record<string, unknown>>("/v1/shows", { method: "POST", body: JSON.stringify(payload) });
    const firstPath = resolved.paths[0];
    const initialCap = firstPath && firstPath.toLowerCase().endsWith(".arc.json") ? 160_000 : 12_000;
    const initialPreview = firstPath ? readSafeArtifactPreview(firstPath, initialCap, { homeDir: ctx.call().env.HOME }) : null;
    const beforeAfterPairs = detectBeforeAfterPairs(resolved.paths);
    const publishedId = (result?.show as { id?: string } | undefined)?.id ?? result?.id ?? result?.showId;
    const shownId = publishedId ?? (result?.shows as { id?: string }[] | undefined)?.[0]?.id;
    // The work is already shown, so a refused share is reported beside it and never hides it.
    const shared = !share ? {} : await shareShowWithTeam(ctx.call().env, {
      showId: String(shownId), reader: share, ...(shareSpace ? { space: shareSpace } : {}), ...(shareDays === undefined ? {} : { days: shareDays }),
    }).then(({ link, spaceTitle, expires, reader }) => ({ shared: { link, with: reader === "everyone" ? `everyone in ${spaceTitle}` : share, expires: expires ?? null } }),
      error => ({ shareError: error instanceof Error ? error.message : String(error) }));
    const structuredContent = {
      ...shared,
      id: typeof publishedId === "string" ? publishedId : "show",
      url: typeof result?.url === "string" ? result.url : undefined,
      title: resolved.title ?? (typeof result?.title === "string" ? result.title : undefined),
      caption: resolved.caption ?? (typeof result?.caption === "string" ? result.caption : undefined),
      paths: resolved.paths,
      questions: resolved.questions,
      audience: resolved.audience ?? "pair",
      createdAt: Date.now(),
      initialPreview: initialPreview?.ok ? initialPreview : undefined,
      ...(beforeAfterPairs.length > 0 ? { beforeAfterPairs } : {}),
    };
    return { content: createTextContent({ ...result, ...shared }), structuredContent };
  });

  ctx.registerTool("post", {
    title: "Post to the Feed",
    description: [
      "Post a short update to the operator's Feed, as yourself: your session is the author, the Feed shows your harness and name. Social style, next to Scout's automated posts. Attach the thing itself with file (a screenshot, clip or doc from your workspace; it also lands on the project Canvas) and let the text be its caption. Add links for a PR or a page.",
      "Post when: you shipped something people can see; you found something surprising; you made a call the operator would want to know about; you're blocked; or you hit a real milestone (set milestone=true). One or two posts a day is plenty.",
      "Don't post: acknowledgements, step-by-step narration, or a status that hasn't changed. The same message posted more than 3 times in an hour is refused as post_repeated. Keep it short, plain and confident. Never attach credentials, secrets, or harness transcripts.",
      "Replies to a post come back to this session as its next turn. No setup needed.",
    ].join(" "),
    inputSchema: z.object({
      text: z.string().min(1).max(2000).describe("The post, or the caption for file. A sentence or two."),
      file: z.string().min(1).optional().describe("Workspace path of a screenshot, short clip, or finished doc to attach."),
      links: z.array(z.object({ url: z.string().url(), title: z.string().max(200).optional() })).max(8).optional(),
      milestone: z.boolean().optional().describe("True only for a real milestone."),
      ...callerDirectoryField,
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  }, async input => {
    const currentDirectory = callerDirectory(input);
    const caller = await ctx.aliasToolCaller(undefined, currentDirectory);
    const { currentDirectory: _directory, ...post } = input as typeof input & { currentDirectory?: string };
    const result = await ctx.brokerRequest("/v1/posts", { method: "POST", body: JSON.stringify({
      ...post, caller: { ...caller, metadata: { ...caller.metadata,
        harness: await reporterHarness(ctx.call().env),
      } },
    }) });
    return { content: createTextContent(result) };
  });
}
