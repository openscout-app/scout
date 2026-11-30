import { resolve } from "node:path";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import { resolveScoutBrokerUrl, resolveScoutSenderId } from "../../lib/core/broker/service.ts";

type ShowResult = {
  error?: string;
  show?: { id: string; title?: string };
  shows?: Array<{ id: string }>;
  url?: string;
};

const USAGE = [
  "Usage: scout show <path> [more-paths...] [--title <text>] [--caption <text>] [--question <text>]...",
  "Publish one or more workspace files to a clickable Scout discussion URL. Never show secrets.",
].join("\n");

function parseShowArgs(args: string[]): {
  paths: string[];
  title?: string;
  caption?: string;
  questions: string[];
} {
  const paths: string[] = [];
  const questions: string[] = [];
  let title: string | undefined;
  let caption: string | undefined;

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
    } else if (arg.startsWith("--")) {
      throw new ScoutCliError(USAGE);
    } else {
      paths.push(arg);
    }
  }

  if (paths.length === 0) throw new ScoutCliError(USAGE);
  return { paths, title, caption, questions };
}

export async function runShowCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(USAGE);
    return;
  }
  const { paths, title, caption, questions } = parseShowArgs(args);
  const agentId = await resolveScoutSenderId(null, context.cwd, context.env);
  const sessionId =
    context.env.OPENSCOUT_SESSION_ID ||
    context.env.CODEX_THREAD_ID ||
    context.env.CLAUDE_CODE_SESSION_ID ||
    context.env.ANTIGRAVITY_CONVERSATION_ID;
  const baseUrl = resolveScoutBrokerUrl();
  const resolvedPaths = paths.map((p) => resolve(context.cwd, p));
  const body = {
    ...(resolvedPaths.length === 1 ? { path: resolvedPaths[0] } : { paths: resolvedPaths }),
    ...(title ? { title } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(questions.length > 0 ? { questions } : {}),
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
  context.output.writeValue(result, (value) => {
    const id = value.show?.id ?? "";
    const count = value.shows && value.shows.length > 1 ? ` (${value.shows.length} files)` : "";
    return value.url ? `Shown ${id}${count}\n${value.url}` : `Shown ${id}${count}`;
  });
}

function showErrorMessage(error: ScoutBrokerHttpError): string {
  try {
    const parsed = JSON.parse(error.body) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error) return parsed.error;
  } catch {}
  return `show failed (${error.status})`;
}
