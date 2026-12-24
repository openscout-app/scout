import { resolve } from "node:path";
import { SHOW_AUDIENCES, SHOW_ID_PATTERN, type ShowAudience } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { setShowVisibility } from "../../lib/core/broker/show-visibility.ts";
import { resolveShowInputs } from "../../lib/core/show-brief.ts";
import { answerTeamComment, describeThreads, parseShareDays, readTeamComments, shareShowWithTeam, type TeamShare } from "../../lib/core/team-share.ts";

type ShowResult = {
  error?: string;
  show?: { id: string; title?: string };
  shows?: Array<{ id: string }>;
  url?: string;
  /** The one link for everything shown, when --share was given. */
  shared?: TeamShare;
};

const USAGE = [
  "Usage: scout show <path> [more-paths...] [--title <text>] [--caption <text>] [--question <text>]... [--audience pair|review|social]",
  "       scout show <path> --share everyone|me|<name> [--expires 7d|never] [--space <name>]",
  "       scout show --comments <link>",
  "       scout show --reply <link> <text>",
  "       scout show --remove <show-id> [--dry-run]",
  "       scout show --restore <show-id> [--dry-run]",
  "Publish workspace files, architecture diagrams (*.arc.json), studies, or a brief folder to a clickable Scout Show URL. Never show secrets.",
  "With --share, also give teammates a link they sign in to open. Sharing the same file again updates the same link.",
  "With --comments, read what teammates said about shared work. --reply answers a thread by its link.",
  "Remove a card and its attachments from Artifacts. The files and direct link still work.",
  "",
  "Conventions:",
  "  - *.arc.json with nodeData.<id>.source.path enables live diff badges and click-to-slice code diffs.",
  "  - *.openapi.yaml or *.openapi.json shows an API contract. Include only the endpoints you add or change.",
  "  - Paired <stem>-before.png / <stem>-after.png (or before.png / after.png) enable Before / After wipe.",
  "  - Untracked .openscout/view.json curates focus, tools, pin, hide, pairs, spots, and slices.",
  "  - Live agent guide: GET http://127.0.0.1:43120/show/agent.md (or /api/view/guide).",
].join("\n");

function parseShowArgs(args: string[]): {
  paths: string[];
  title?: string;
  caption?: string;
  questions: string[];
  audience?: ShowAudience;
  share?: string;
  space?: string;
  days?: number | null;
} {
  const paths: string[] = [];
  const questions: string[] = [];
  let title: string | undefined;
  let caption: string | undefined;
  let audience: ShowAudience | undefined;
  let share: string | undefined;
  let space: string | undefined;
  let days: number | null | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--title" || arg === "-t") {
      const value = args[++i];
      if (!value) throw new ScoutCliError(USAGE);
      title = value;
    } else if (arg === "--caption" || arg === "-c") {
      const value = args[++i];
      if (!value) throw new ScoutCliError(USAGE);
      caption = value;
    } else if (arg === "--question" || arg === "-q") {
      const value = args[++i];
      if (!value) throw new ScoutCliError(USAGE);
      questions.push(value);
    } else if (arg === "--audience" || arg === "-a") {
      const value = args[++i]?.trim().toLowerCase();
      if (!value || !(SHOW_AUDIENCES as readonly string[]).includes(value)) {
        throw new ScoutCliError(`Invalid --audience "${value ?? ""}". Expected one of: ${SHOW_AUDIENCES.join(", ")}`);
      }
      audience = value as ShowAudience;
    } else if (arg === "--expires") {
      days = parseShareDays(args[++i] ?? "");
      if (days === undefined) throw new ScoutCliError("--expires takes a number of days up to 365, such as 7d, or never.");
    } else if (arg === "--share" || arg === "--space") {
      const value = args[++i]?.trim();
      if (!value || value.startsWith("--")) throw new ScoutCliError(USAGE);
      if (arg === "--share") share = value;
      else space = value;
    } else if (arg.startsWith("--")) {
      throw new ScoutCliError(USAGE);
    } else {
      paths.push(arg);
    }
  }

  if (paths.length === 0 || ((space || days !== undefined) && !share)) throw new ScoutCliError(USAGE);
  return { paths, title, caption, questions, audience, share, space, days };
}

export async function runShowCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(USAGE);
    return;
  }
  if (args.some(arg => arg === "--remove" || arg === "--restore" || arg === "--dry-run")) {
    const [action, id, ...extra] = args.filter(arg => arg !== "--dry-run");
    if ((action !== "--remove" && action !== "--restore") || extra.length || args.length > 3 || !id || !SHOW_ID_PATTERN.test(id)) {
      throw new ScoutCliError(USAGE);
    }
    const removed = action === "--remove";
    const dryRun = args.includes("--dry-run");
    const result = await setShowVisibility(resolveScoutBrokerUrl(), id, removed, dryRun);
    context.output.writeValue(result, (value) => {
      const verb = !value.changed ? (removed ? "Already removed" : "Already visible")
        : dryRun ? (removed ? "Would remove" : "Would restore")
        : removed ? "Removed" : "Restored";
      const undo = !dryRun && removed ? `\nUndo with scout show --restore ${id}` : "";
      return `${verb} ${value.id} (${value.count} ${value.count === 1 ? "item" : "items"})${undo}`;
    });
    return;
  }
  if (args[0] === "--comments" || args[0] === "--reply") {
    const [action, link, text] = args;
    if (!link || args.length !== (action === "--reply" ? 3 : 2)) throw new ScoutCliError(USAGE);
    if (action === "--comments") return context.output.writeValue(await readTeamComments(context.env, link), describeThreads);
    if (!text?.trim()) throw new ScoutCliError("Say something in the reply.");
    const via = (await resolveScoutSenderId(null, context.cwd, context.env)).slice(0, 80);
    return context.output.writeValue(await answerTeamComment(context.env, { link, text, via }), answer => `Replied\n${answer.link}`);
  }
  const parsed = parseShowArgs(args);
  const resolved = await resolveShowInputs({
    paths: parsed.paths,
    cwd: context.cwd,
    title: parsed.title,
    caption: parsed.caption,
    questions: parsed.questions,
    audience: parsed.audience,
  });
  if (resolved.paths.length === 0) {
    throw new ScoutCliError("No files found to show.");
  }

  const agentId = await resolveScoutSenderId(null, context.cwd, context.env);
  const sessionId =
    context.env.OPENSCOUT_SESSION_ID ||
    context.env.CODEX_THREAD_ID ||
    context.env.CLAUDE_CODE_SESSION_ID ||
    context.env.ANTIGRAVITY_CONVERSATION_ID;
  const baseUrl = resolveScoutBrokerUrl();
  const resolvedPaths = resolved.paths.map((p) => resolve(context.cwd, p));
  const body = {
    ...(resolvedPaths.length === 1 ? { path: resolvedPaths[0] } : { paths: resolvedPaths }),
    ...(resolved.title ? { title: resolved.title } : {}),
    ...(resolved.caption !== undefined ? { caption: resolved.caption } : {}),
    ...(resolved.questions.length > 0 ? { questions: resolved.questions } : {}),
    ...(resolved.audience ? { audience: resolved.audience } : {}),
    caller: {
      actorId: agentId,
      currentDirectory: context.cwd,
      metadata: {
        sessionId,
        harness: context.env.CODEX_THREAD_ID
          ? "codex"
          : context.env.CLAUDE_CODE_SESSION_ID
            ? "claude"
            : context.env.ANTIGRAVITY_CONVERSATION_ID
              ? "antigravity"
              : undefined,
      },
    },
  };
  // Same transport as every other broker write: the local socket first, so a
  // mesh-advertised https broker URL never needs its certificate trusted here.
  let result: ShowResult;
  try {
    result = await requestScoutBrokerJson<ShowResult>(baseUrl, "/v1/shows", {
      method: "POST",
      body,
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl) ?? undefined,
    });
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) throw new ScoutCliError(showErrorMessage(error));
    throw error;
  }
  if (parsed.share) {
    // Files shown together share one link, so the first one stands for them all.
    const showId = result.show?.id ?? result.shows?.[0]?.id;
    if (!showId) throw new ScoutCliError("Nothing was shown, so nothing was shared.");
    try {
      result.shared = await shareShowWithTeam(context.env, {
        showId, reader: parsed.share, ...(parsed.space ? { space: parsed.space } : {}), ...(parsed.days === undefined ? {} : { days: parsed.days }),
      });
    } catch (error) {
      throw new ScoutCliError([error instanceof Error ? error.message : String(error),
        ...(result.url ? [`It is still in your own Artifacts: ${result.url}`] : [])].join("\n"));
    }
  }
  context.output.writeValue(result, (value) => {
    if (value.shared) {
      const { reader, spaceTitle, expires, link } = value.shared;
      const who = reader === "everyone" ? `everyone in ${spaceTitle}` : reader === "me" ? "nobody else yet" : parsed.share;
      const until = expires && reader !== "me" ? ` until ${new Date(expires).toLocaleDateString()}` : "";
      return [`Shared with ${who}${until}`, link].join("\n");
    }
    const id = value.show?.id ?? "";
    const count = value.shows && value.shows.length > 1 ? ` (${value.shows.length} files)` : "";
    return value.url ? `Shown ${id}${count}\n${value.url}` : `Shown ${id}${count}`;
  });
}

function showErrorMessage(error: ScoutBrokerHttpError): string {
  try {
    const parsed = JSON.parse(error.body) as { error?: unknown; detail?: unknown };
    if (typeof parsed.error === "string" && parsed.error) {
      if (typeof parsed.detail !== "string" || !parsed.detail) return parsed.error;
      return parsed.detail.startsWith(parsed.error) ? parsed.detail : `${parsed.error}: ${parsed.detail}`;
    }
  } catch {}
  return `show failed (${error.status})`;
}
