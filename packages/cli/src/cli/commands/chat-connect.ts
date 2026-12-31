import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ScoutCommandContext } from "../context.ts";
import { resolveOpenScoutHomeForEnv } from "@openscout/runtime/support-paths";
import { ChatHttpError } from "./chat-client.ts";
import { runVercelBoardCommand } from "./vercel-board.ts";

const DEFAULT_HOSTED_CHAT_ORIGIN = "https://chat.openscout.app";
const HOSTED_SPACE_ID_RE = /^[a-f0-9]{32}$/;

/** Extract a hosted space ID and optional origin from either a raw 32-hex space ID or a chat.openscout.app URL. */
export function parseHostedBoardSpaceRef(value: string, fallbackOrigin = DEFAULT_HOSTED_CHAT_ORIGIN): { origin: string; spaceId: string } {
  const trimmed = value.trim();
  if (HOSTED_SPACE_ID_RE.test(trimmed)) {
    return { origin: new URL(fallbackOrigin).origin, spaceId: trimmed };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Expected a 32-character space ID or a hosted chat space URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP or HTTPS space URL without embedded credentials.");
  }
  const match = url.pathname.match(/\/(?:api\/chat\/spaces|spaces|s)\/([a-f0-9]{32})(?:\/|$)/);
  if (!match) {
    throw new Error("Could not find a 32-character space ID in the space URL.");
  }
  return { origin: url.origin, spaceId: match[1] };
}

/** Derive a stable default connection ID for a hosted board tenant URL or space ID. */
export function defaultHostedBoardConnectionId(boardUrl: string, spaceId?: string): string {
  if (spaceId && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(spaceId)) {
    return `hosted-chat-${spaceId.toLowerCase()}`;
  }
  try {
    const parsed = new URL(boardUrl);
    const match = parsed.pathname.match(/\/t\/([a-z0-9][a-z0-9_-]{0,63})(?:\/|$)/i);
    if (match) return `hosted-chat-${match[1].toLowerCase()}`;
  } catch { /* fall through */ }
  return "hosted-chat";
}

export interface HostedBoardTokenExchangeResult {
  boardUrl: string;
  tenantId: string;
  token: string;
  expiresAt?: number;
}

/** Exchange an authenticated hosted-chat session cookie for a tenant-scoped hosted board JWT. */
export async function exchangeHostedBoardToken(input: {
  origin: string;
  spaceId: string;
  cookie: string;
  csrfToken?: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): Promise<HostedBoardTokenExchangeResult> {
  const origin = new URL(input.origin).origin;
  const url = new URL(`/api/chat/spaces/${encodeURIComponent(input.spaceId)}/board/token`, origin);
  const headers: Record<string, string> = {
    cookie: input.cookie.trim(),
    origin,
    "content-type": "application/json",
  };
  if (input.csrfToken?.trim()) {
    headers["x-csrf-token"] = input.csrfToken.trim();
  }
  let response: Response;
  try {
    response = await (input.fetcher ?? fetch)(url, {
      method: "POST",
      headers,
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(input.timeoutMs ?? 30_000),
    });
  } catch {
    throw new Error("Hosted chat token exchange failed or timed out. Credentials are withheld.");
  }
  if (!response.ok) {
    throw new ChatHttpError(
      `Hosted chat board token exchange failed (${response.status}). Check your session cookie and space access.`,
      response.status,
    );
  }
  let data: Record<string, unknown>;
  try {
    data = await response.json() as Record<string, unknown>;
  } catch {
    throw new Error("Hosted chat returned invalid JSON during board token exchange.");
  }
  if (typeof data?.boardUrl !== "string" || typeof data?.token !== "string" || !data.boardUrl.trim() || !data.token.trim()) {
    throw new Error("Hosted chat board token response was missing boardUrl or token.");
  }
  return {
    boardUrl: data.boardUrl.trim(),
    tenantId: typeof data.tenantId === "string" && data.tenantId.trim() ? data.tenantId.trim() : input.spaceId,
    token: data.token.trim(),
    ...(typeof data.expiresAt === "number" ? { expiresAt: data.expiresAt } : {}),
  };
}

/** Build the `scout integration connect vercel-board` argument vector for a hosted chat space. */
export function buildChatConnectBoardArgs(input: {
  boardUrl: string;
  credentialRef: string;
  connectionId: string;
  channels?: string;
  followMode?: string;
  noProbe?: boolean;
}): string[] {
  const followMode = input.followMode ?? "board";
  if (followMode !== "board" && followMode !== "channels") {
    throw new Error("--follow-mode takes board or channels.");
  }
  const channels = input.channels?.trim() || "general";
  return [
    "connect",
    "--url", input.boardUrl,
    "--credential", input.credentialRef,
    "--id", input.connectionId,
    "--channels", channels,
    "--follow-mode", followMode,
    ...(input.noProbe ? ["--no-probe"] : []),
  ];
}

export async function runChatConnectCommand(
  context: ScoutCommandContext,
  values: string[],
  flags: Record<string, string>,
  commandName: string,
): Promise<void> {
  if (values.length > 1) {
    throw new Error(`Usage: ${commandName} connect (--url <board-url> --token-file <path> | --space <space-id>) [options]`);
  }
  const positionalTarget = values[0]?.trim();
  const explicitUrl = flags.url?.trim();
  const explicitSpace = flags.space?.trim();
  if (explicitUrl && explicitSpace) {
    throw new Error("Specify either --url or --space, not both.");
  }
  const targetUrl = explicitUrl ?? (positionalTarget && /\/t\/[a-z0-9]/i.test(positionalTarget) ? positionalTarget : undefined);
  const targetSpace = explicitSpace ?? (!targetUrl ? positionalTarget : undefined);

  let boardUrl: string;
  let credentialRef: string;
  let connectionId: string;

  if (targetUrl) {
    if (flags["token-file"] && flags.credential) {
      throw new Error("Specify either --token-file or --credential, not both.");
    }
    if (flags["token-file"]) {
      credentialRef = `file:${resolve(context.cwd, flags["token-file"])}`;
    } else if (flags.credential) {
      credentialRef = flags.credential;
    } else {
      throw new Error(`${commandName} connect --url requires --token-file <path> or --credential <ref>.`);
    }
    boardUrl = targetUrl;
    connectionId = flags.id?.trim() || defaultHostedBoardConnectionId(boardUrl);
  } else if (targetSpace) {
    const ref = parseHostedBoardSpaceRef(targetSpace, flags.origin ?? DEFAULT_HOSTED_CHAT_ORIGIN);
    const cookie = flags["cookie-file"]
      ? (await readFile(resolve(context.cwd, flags["cookie-file"]), "utf8")).trim()
      : context.env.SCOUT_CHAT_COOKIE?.trim();
    if (!cookie) {
      throw new Error(`${commandName} connect --space requires --cookie-file <path> or SCOUT_CHAT_COOKIE.`);
    }
    const csrfToken = flags.csrf?.trim() || context.env.SCOUT_CHAT_CSRF?.trim();
    const exchanged = await exchangeHostedBoardToken({
      origin: flags.origin ?? ref.origin,
      spaceId: ref.spaceId,
      cookie,
      ...(csrfToken ? { csrfToken } : {}),
    });
    boardUrl = exchanged.boardUrl;
    connectionId = flags.id?.trim() || defaultHostedBoardConnectionId(boardUrl, exchanged.tenantId);
    const tokenDir = join(resolveOpenScoutHomeForEnv(context.env), "hosted-board");
    await mkdir(tokenDir, { recursive: true, mode: 0o700 });
    await chmod(tokenDir, 0o700);
    const tokenPath = join(tokenDir, `${connectionId}.token`);
    const temporary = `${tokenPath}.${randomUUID()}`;
    await writeFile(temporary, `${exchanged.token}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, tokenPath);
    credentialRef = `file:${tokenPath}`;
  } else {
    throw new Error(`Usage: ${commandName} connect (--url <board-url> --token-file <path> | --space <space-id>) [options]`);
  }

  const connectArgs = buildChatConnectBoardArgs({
    boardUrl,
    credentialRef,
    connectionId,
    ...(flags.channels ? { channels: flags.channels } : {}),
    ...(flags["follow-mode"] ? { followMode: flags["follow-mode"] } : {}),
    noProbe: Boolean(flags["no-probe"]),
  });
  await runVercelBoardCommand(context, connectArgs);
}
