import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import type { ScoutCommandContext } from "../context.ts";
import { required, ScoutCliError } from "../errors.ts";
import { openInBrowser } from "./auth.ts";

export function parseLogin([harness, ...args]: string[]) {
  if (harness !== "claude" && harness !== "codex") throw new ScoutCliError("Expected claude or codex");
  let host: string | undefined;
  let email: string | undefined;
  let mode: string | undefined;
  let force = false;
  let noOpen = false;
  while (args.length) {
    const flag = required(args.shift(), "args.shift()");
    if (flag === "--no-open") noOpen = true;
    else if (flag === "--force") force = true;
    else if (flag === "--json") continue;
    else if (flag === "--on" || (flag === "--email" && harness === "claude")) {
      const value = args.shift()?.trim();
      if (!value || value.startsWith("-")) throw new ScoutCliError("Missing value for " + flag);
      if (flag === "--on") host = value;
      else email = value;
    } else if (harness === "claude" && !mode && ["--console", "--claudeai", "--sso"].includes(flag)) {
      mode = flag.slice(2);
    } else throw new ScoutCliError("Invalid or conflicting provider login options");
  }
  return { command: "login" as const, harness, host, email, mode, noOpen, force };
}

type Login = { id: string; status: string; verificationUrl?: string; userCode?: string };
export type RequestLogin = (path: string, body?: object) => Promise<Login>;

export function parseCallback(raw: string, redirect: string, state: string) {
  const url = URL.parse(raw);
  if (!url || !state || url.origin + url.pathname !== redirect || url.username || url.password || url.hash
    || url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state
    || url.searchParams.getAll("code").length !== 1) return null;
  const code = url.searchParams.get("code");
  return code ? { code, state } : null;
}

export async function relay(context: ScoutCommandContext, authorize: URL, bind: boolean, send: (body: object) => Promise<Login>) {
  const redirect = authorize.searchParams.get("redirect_uri") ?? "";
  const state = authorize.searchParams.get("state") ?? "";
  if (!state || !/^http:\/\/(localhost|127\.0\.0\.1):\d{4,5}\/callback$/.test(redirect)) {
    throw new ScoutCliError("Invalid login redirect");
  }
  const target = new URL(redirect);
  if (+target.port < 1024) throw new ScoutCliError("Invalid login port");
  let busy = false;
  async function deliver(raw: string) {
    const callback = parseCallback(raw, redirect, state);
    if (!callback || busy) return false;
    busy = true;
    try { return ["verifying", "completed"].includes((await send(callback)).status); }
    catch { busy = false; return false; }
  }
  if (bind) {
    const server = createServer(async (req, res) => {
      const ok = req.method === "GET" && req.headers.host === target.host && req.url?.startsWith("/callback?")
        && await deliver(target.origin + req.url);
      res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Connection: "close" });
      res.end(ok ? "<h1>Sign-in received</h1>Return to Scout to check completion." : "<h1>Callback not accepted</h1>");
    });
    try {
      server.listen(+target.port, "127.0.0.1");
      await once(server, "listening");
      return { bound: true, close: () => { server.close(); server.closeAllConnections(); } };
    } catch { server.close(); }
  }
  context.stderr("Paste the full loopback callback URL here after authorizing (even if the browser cannot connect):");
  const lines = createInterface({ input: process.stdin, terminal: false });
  lines.on("line", async line => {
    if (await deliver(line.trim())) lines.close();
    else context.stderr("Callback not accepted. Check the URL and try again.");
  });
  return { bound: false, close: () => lines.close() };
}

export async function runLogin(context: ScoutCommandContext, options: ReturnType<typeof parseLogin>, request?: RequestLogin, signal?: AbortSignal) {
  const { host, harness, mode, email, noOpen } = options;
  const call: RequestLogin = request ?? ((path, body) => requestScoutBrokerJson<Login>(
    context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(), "/v1/harnesses/login/" + path, {
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      method: body ? "POST" : "GET", body, signal: AbortSignal.timeout(12_000), redirect: "error",
    }));
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  const deadline = AbortSignal.any([stop.signal, AbortSignal.timeout(310_000), ...(signal ? [signal] : [])]);
  let listener: Awaited<ReturnType<typeof relay>> | undefined;
  let active: string | undefined;
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    let login = await call("start", { host, harness, email, ...(options.force ? { force: true } : {}), ...(mode ? { [mode]: true } : {}) });
    const id = login.id;
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new ScoutCliError("Invalid login response");
    active = id;
    let shown = false;
    while (["starting", "awaiting_user", "verifying"].includes(login.status)) {
      deadline.throwIfAborted();
      if (!shown && login.status === "awaiting_user") {
        const url = new URL(required(login.verificationUrl, "login.verificationUrl"));
        if (harness === "codex" ? url.href !== "https://auth.openai.com/codex/device" || !/^[A-Z0-9]{4,5}-[A-Z0-9]{4,5}$/.test(login.userCode ?? "")
          : !/^https:\/\/(claude\.ai|console\.anthropic\.com|platform\.claude\.com)\/oauth\/authorize\?/.test(url.href)) {
          throw new ScoutCliError("Invalid login challenge");
        }
        const open = context.isTty && !noOpen;
        if (host && harness === "claude") {
          listener = await relay(context, url, open, body => call(id + "/callback", { ...body, host }));
        }
        context.stderr(context.output.mode === "json" ? JSON.stringify(login)
          : "Authorize at " + url.href + (login.userCode ? "\nUser code: " + login.userCode : ""));
        if (open && (!listener || listener.bound)) await openInBrowser(url.href, context.env).catch(() => false);
        shown = true;
      }
      await delay(1000, undefined, { signal: deadline });
      login = await call(id + (host ? "?host=" + encodeURIComponent(host) : ""));
    }
    active = undefined;
    if (login.status !== "completed") throw new ScoutCliError(harness + " login " + login.status);
    context.output.writeValue({ harness, host, id, status: login.status }, () => harness + " login completed");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "already_signed_in") {
      throw new ScoutCliError("already_signed_in: use --force only to replace the existing login");
    }
    throw error;
  } finally {
    listener?.close();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    if (active) await call(active + "/cancel", { host }).catch(() => {});
  }
}
