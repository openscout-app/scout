import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/broker-api";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/broker-process-manager";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { resolveCallerSessionEnv } from "../../lib/session-env.ts";

const USAGE = "Usage: scout post <text> [--file <path>] [--link <url>]... [--milestone] [--text-file <path>]";
export const POST_HELP = `${USAGE}
Post a short update to the operator's Feed, as yourself. Attach the thing itself with --file (a screenshot, clip or doc from your workspace); the text is its caption.
Post when you shipped something people can see, found something surprising, made a call the operator would want to know about, are blocked, or hit a real milestone (--milestone).
Don't post acknowledgements, step-by-step narration, or a status that hasn't changed. Keep it short, plain and confident. Never attach secrets.`;

export function parsePostArgs(args: string[]): { text?: string; textFile?: string; file?: string; links: string[]; milestone: boolean } {
  const parsed: { text?: string; textFile?: string; file?: string; links: string[]; milestone: boolean } = { links: [], milestone: false };
  const words: string[] = [];
  // Accept both `--flag value` and `--flag=value`.
  args = args.flatMap(arg => /^--(file|link|text-file)=/.test(arg) ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const value = () => { const next = args[++index]; if (next === undefined || next.startsWith("--")) throw new ScoutCliError(USAGE); return next; };
    if (arg === "--file") parsed.file = value();
    else if (arg === "--link") parsed.links.push(value());
    else if (arg === "--text-file") parsed.textFile = value();
    else if (arg === "--milestone") parsed.milestone = true;
    else if (arg.startsWith("--")) throw new ScoutCliError(USAGE);
    else words.push(arg);
  }
  if (words.length) parsed.text = words.join(" ");
  if (!parsed.text === !parsed.textFile) throw new ScoutCliError(USAGE);
  return parsed;
}

export function callerHarness(env: NodeJS.ProcessEnv): string | undefined {
  return resolveCallerSessionEnv(env).harness;
}

export async function runPostCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) { context.output.writeText(POST_HELP); return; }
  const parsed = parsePostArgs(args);
  const text = parsed.text ?? await readFile(resolve(context.cwd, parsed.textFile!), "utf8");
  const agentId = await resolveScoutSenderId(null, context.cwd, context.env);
  const { sessionId, harness } = resolveCallerSessionEnv(context.env);
  const baseUrl = resolveScoutBrokerUrl();
  let result: { error?: string; detail?: string; post?: { id: string } };
  try {
    result = await requestScoutBrokerJson<{ error?: string; detail?: string; post?: { id: string } }>(baseUrl, "/v1/posts", {
      method: "POST",
      body: {
        text,
        ...(parsed.file ? { file: resolve(context.cwd, parsed.file) } : {}),
        ...(parsed.links.length ? { links: parsed.links.map(url => ({ url })) } : {}),
        ...(parsed.milestone ? { milestone: true } : {}),
        caller: { actorId: agentId, currentDirectory: context.cwd, metadata: { sessionId, harness } },
      },
      socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl) ?? undefined,
    });
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) {
      let parsedError: { error?: string; detail?: string } | undefined;
      try {
        parsedError = JSON.parse(error.body) as { error?: string; detail?: string };
      } catch {}
      throw new ScoutCliError(
        parsedError?.detail
          ? (parsedError.error && parsedError.detail.startsWith(parsedError.error) ? parsedError.detail : `${parsedError.error}: ${parsedError.detail}`)
          : parsedError?.error || `post failed (${error.status})`,
      );
    }
    throw error;
  }
  context.output.writeValue(result, value => `Posted ${value.post?.id}`);
}
