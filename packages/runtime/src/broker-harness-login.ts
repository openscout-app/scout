import { execFile, spawn } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";

type Harness = "claude" | "codex";
type Phase = "starting" | "awaiting_user" | "verifying" | "completed" | "failed" | "cancelled" | "expired";
type Login = {
  id: string;
  harness: Harness;
  status: Phase;
  verificationUrl?: string;
  userCode?: string;
};

function launch(command: Harness, args: string[], browser: string) {
  return spawn(command, args, {
    env: { ...process.env, BROWSER: browser },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

type Job = {
  view: Login;
  child?: ReturnType<typeof launch>;
  timer: ReturnType<typeof setTimeout>;
  callback?: { port: string; state: string };
  abort: AbortController;
};

function loginArgs(harness: Harness, input: Record<string, unknown>) {
  const flags = ["console", "claudeai", "sso"];
  const modes = flags.filter(key => input[key] === true);
  const email = input.email;
  if (flags.some(key => input[key] !== undefined && typeof input[key] !== "boolean")
    || modes.length > 1 || (harness === "codex" && (modes.length || email !== undefined))) {
    throw new TypeError("Invalid login options");
  }
  if (harness === "codex") return ["login", "--device-auth"];
  const args = ["auth", "login", ...modes.map(mode => "--" + mode)];
  if (email !== undefined) {
    if (typeof email !== "string" || !/^[^-\s@][^\s@]*@[^\s@]+$/.test(email)) throw new TypeError("Invalid email");
    args.push("--email", email);
  }
  return args;
}

function readChallenge(job: Job, text: string) {
  const view = job.view;
  if (view.harness === "codex") {
    const url = text.match(/https:\/\/auth\.openai\.com\/codex\/device(?=\s|$)/)?.[0];
    const code = text.match(/\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/)?.[0];
    if (!url || !code) return;
    view.verificationUrl = url;
    view.userCode = code;
  } else {
    const raw = text.match(/https:\/\/(?:claude\.ai|console\.anthropic\.com|platform\.claude\.com)\/oauth\/authorize\?[^\s]+/)?.[0];
    if (!raw) return;
    const url = new URL(raw);
    const params = url.searchParams;
    const redirect = params.get("redirect_uri")?.match(/^http:\/\/(?:127\.0\.0\.1|localhost):(\d{4,5})\/callback$/);
    const state = params.get("state");
    if (!redirect || +redirect[1] < 1024 || +redirect[1] > 65535 || !state
      || params.getAll("state").length !== 1 || params.getAll("redirect_uri").length !== 1
      || url.hash || ["access_token", "refresh_token", "code_verifier"].some(k => params.has(k))) return;
    job.callback = { port: redirect[1], state };
    view.verificationUrl = raw;
  }
  view.status = "awaiting_user";
}

function statusArgs(harness: Harness) {
  return harness === "claude" ? ["auth", "status"] : ["login", "status"];
}

async function signedIn(harness: Harness): Promise<boolean> {
  try {
    await promisify(execFile)(harness, statusArgs(harness), { timeout: 5000, killSignal: "SIGKILL" });
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw new Error("Unable to verify login status");
  }
}

export function createHarnessLoginManager(deps: {
  signedIn?: (harness: Harness) => Promise<boolean>;
  spawn?: typeof launch;
  fetch?: typeof fetch;
  ttlMs?: number;
} = {}) {
  const jobs = new Map<string, Job>();
  let closed = false;
  function get(id: string) {
    const job = jobs.get(id);
    if (!job) throw new TypeError("Unknown login");
    return job;
  }
  function finish(job: Job, status: Phase) {
    if (job.abort.signal.aborted) return;
    job.view = { id: job.view.id, harness: job.view.harness, status };
    job.callback = undefined;
    clearTimeout(job.timer);
    job.abort.abort();
    job.child?.kill("SIGKILL");
    job.child = undefined;
    setTimeout(() => jobs.delete(job.view.id), 60_000).unref();
  }
  function run(job: Job, args: string[], checking = false) {
    const { harness } = job.view;
    try {
      const child = job.child = (deps.spawn ?? launch)(harness, args, harness === "claude" ? "true" : "false");
      child.once("error", () => finish(job, "failed"));
      child.once("exit", code => {
        if (job.abort.signal.aborted) return;
        job.child = undefined;
        if (code !== 0 || checking) return finish(job, code === 0 ? "completed" : "failed");
        job.view = { id: job.view.id, harness, status: "verifying" };
        job.callback = undefined;
        run(job, statusArgs(harness), true);
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("error", () => { if (job.child === child) finish(job, "failed"); });
        if (checking) { stream.resume(); continue; }
        let buffer = "";
        stream.setEncoding("utf8").on("data", chunk => {
          if (job.view.status !== "starting") return;
          buffer = (buffer + chunk).slice(-16384);
          const output = stripVTControlCharacters(buffer);
          const end = Math.max(output.lastIndexOf("\n"), output.lastIndexOf("\r"));
          if (end >= 0) readChallenge(job, output.slice(0, end));
          if (job.view.status !== "starting") buffer = "";
        });
      }
    } catch { finish(job, "failed"); }
  }
  return {
    async start(input: Record<string, unknown>) {
      const harness = input.harness;
      if (closed || (harness !== "claude" && harness !== "codex")) throw new TypeError("Invalid harness");
      const args = loginArgs(harness, input);
      if (input.force !== true && await (deps.signedIn ?? signedIn)(harness)) {
        throw Object.assign(new Error("already_signed_in"), { code: "already_signed_in" });
      }
      if (closed) throw new Error("Login unavailable");
      for (const job of jobs.values()) {
        if (!job.abort.signal.aborted && job.view.harness === harness) throw new Error("Login already active");
      }
      const id = crypto.randomUUID();
      const job: Job = {
        view: { id, harness, status: "starting" }, abort: new AbortController(),
        timer: setTimeout(() => finish(job, "expired"), deps.ttlMs ?? 300_000),
      };
      jobs.set(id, job);
      run(job, args);
      return { ...job.view };
    },
    status(id: string) { return { ...get(id).view }; },
    cancel(id: string) {
      const job = get(id);
      finish(job, "cancelled");
      return { ...job.view };
    },
    async deliverCallback(id: string, { code, state }: Record<string, unknown>) {
      const job = get(id);
      const callback = job.callback;
      if (job.view.status !== "awaiting_user" || !callback || callback.state !== state
        || typeof code !== "string" || !code || code.length > 4096) throw new TypeError("Invalid callback");
      job.view = { id, harness: job.view.harness, status: "verifying" };
      job.callback = undefined;
      const child = job.child;
      const query = new URLSearchParams({ code, state });
      try {
        const response = await (deps.fetch ?? fetch)(`http://127.0.0.1:${callback.port}/callback?${query}`, {
          redirect: "manual", signal: AbortSignal.any([job.abort.signal, AbortSignal.timeout(10_000)]),
        });
        void response.body?.cancel().catch(() => {});
        if (response.status >= 400 && job.child === child) finish(job, "failed");
      } catch {
        if (job.child === child) finish(job, "failed");
      }
      return { ...job.view };
    },
    shutdown() {
      closed = true;
      for (const job of jobs.values()) finish(job, "cancelled");
    },
  };
}
