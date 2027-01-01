import { afterEach, describe, expect, test } from "bun:test";

import { createScoutCommandContext } from "./context.ts";
import { parseDecideArgs, parsePendingArgs, renderPendingPermissions, type PendingPermission } from "./permission-requests.ts";
import { renderPermissionsCommandHelp, runPermissionsCommand } from "./commands/permissions.ts";

const savedFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = savedFetch; });

const pending: PendingPermission = {
  id: "permission-1", version: "v-1", sessionId: "session-1", harness: "claude", invocationId: "inv-1", flightId: "flt-1",
  decisions: ["once", "deny"], actionKind: "command", title: "Approve Command", detail: "npm publish", summary: "Bash: npm publish",
  text: "Run npm publish", auth: false, actionUrl: null, createdAt: Date.UTC(2026, 11, 29, 9, 30),
};

type Call = { method: string; path: string; body?: Record<string, unknown> };
/** A runtime with one open request. `decide` answers what the test says. */
async function run(args: string[], options: { env?: NodeJS.ProcessEnv; list?: Response; decide?: Response; open?: PendingPermission[] } = {}) {
  const calls: Call[] = [];
  globalThis.fetch = (async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    const body = init?.body ?? (request instanceof Request ? await request.text() : "");
    const method = init?.method ?? (request instanceof Request ? request.method : "GET");
    calls.push({ method, path: `${url.pathname}${url.search}`, ...(body ? { body: JSON.parse(String(body)) } : {}) });
    if (url.pathname === "/v1/permissions/pending") return options.list ?? Response.json({ permissions: options.open ?? [pending] });
    return options.decide ?? Response.json({ ok: true });
  }) as typeof fetch;
  const out: string[] = [];
  const context = createScoutCommandContext({
    cwd: "/work/app", env: { OPENSCOUT_BROKER_URL: "https://broker.test", ...options.env }, stdout: (line) => { out.push(line); }, stderr: () => {}, isTty: true,
  });
  const error = await runPermissionsCommand(context, args).then(() => null, (caught: Error) => caught);
  return { calls, out: out.join("\n"), error };
}

describe("scout permissions pending", () => {
  test("lists each request with the command that answers it", async () => {
    const { calls, out } = await run(["pending", "--session", "session-1"]);
    expect(calls).toEqual([{ method: "GET", path: "/v1/permissions/pending?sessionId=session-1" }]);
    expect(out).toContain("permission-1  Approve Command (claude)\n  npm publish\n  session session-1 · flight flt-1 · since 2026-12-29 09:30");
    expect(out).toContain("version v-1 · offers once, deny");
    expect(out).toContain("scout permissions decide permission-1 --version v-1 --decision <once|deny>");
  });

  test("shows the whole prompt when it is not a command, and the sign-in URL", () => {
    const text = renderPendingPermissions([{ ...pending, actionKind: "tool_call", detail: "/work/app", text: "Trust this folder?\nYes / No",
      auth: true, actionUrl: "https://example.com/login" }]);
    expect(text).toContain("  Trust this folder?\n  Yes / No");
    expect(text).toContain("sign in at https://example.com/login");
    expect(text).not.toContain("held by");
    expect(renderPendingPermissions([{ ...pending, heldBy: "breaker", reason: "Automatic approval is paused." }]))
      .toContain("  held by breaker: Automatic approval is paused.");
    expect(renderPendingPermissions([])).toBe("No permission request is open on this machine.");
  });

  test("says when the runtime is too old to list them", async () => {
    expect((await run(["pending"], { list: Response.json({ error: "not_found" }, { status: 404 }) })).error?.message).toContain("older than this command");
  });

  test("takes only --session", () => {
    expect(parsePendingArgs(["--session=s", "--json"])).toEqual({ sessionId: "s" });
    expect(parsePendingArgs([])).toEqual({});
    expect(() => parsePendingArgs(["s"])).toThrow("takes no arguments");
    expect(() => parsePendingArgs(["--session"])).toThrow("needs a value");
    expect(() => parsePendingArgs(["--since", "7d"])).toThrow("unexpected flag");
  });
});

describe("scout permissions decide", () => {
  test("sends the version it was given, once, and reads nothing first", async () => {
    const { calls, out, error } = await run(["decide", "permission-1", "--decision", "once", "--version", "v-0"]);
    expect(error).toBeNull();
    expect(calls).toEqual([{ method: "POST", path: "/v1/permissions/decide", body: { requestId: "permission-1", version: "v-0", decision: "once", via: "cli" } }]);
    expect(out).toBe("Allowed once: permission-1. The session has the answer.");
  });

  test("without a version it answers the prompt open now, within what the harness offers", async () => {
    const { calls } = await run(["decide", "permission-1", "--decision=deny"]);
    expect(calls.map((call) => call.path)).toEqual(["/v1/permissions/pending?id=permission-1", "/v1/permissions/decide"]);
    expect(calls[1]!.body).toMatchObject({ version: "v-1", decision: "deny" });

    const outside = await run(["decide", "permission-1", "--decision", "project"]);
    expect(outside.error?.message).toContain("the harness offers once, deny, not project");
    const closed = await run(["decide", "permission-1", "--decision", "once"], { open: [] });
    expect(closed.error?.message).toContain("is not open on this machine");
    expect([...outside.calls, ...closed.calls].some((call) => call.method === "POST")).toBe(false);
  });

  test("an agent's shell sends nothing, even with the operator's key in its environment", async () => {
    for (const agent of [{ CLAUDECODE: "1" }, { AI_AGENT: "codex" }, { OPENSCOUT_AGENT: "worker" }, { HERDR_AGENT_NAME: "worker" }]) {
      const { calls, error } = await run(["decide", "permission-1", "--decision", "once", "--version", "v-1"],
        { env: { ...agent, OPENSCOUT_ATTRIBUTION_KEY_FILE: "/work/key" } });
      expect(error?.message).toContain("only the operator decides");
      expect(calls).toEqual([]);
    }
  });

  test("says what each refusal means and never retries", async () => {
    for (const [status, body, message] of [
      [403, { error: "operator_attribution_required" }, "only with operator proof"],
      [403, { error: "forbidden" }, "only on the machine that runs the session"],
      [409, { error: "Permission request changed. Refresh.", outcome: "refused" }, "was not answered: Permission request changed. Refresh."],
      [409, { error: "A decision may already have been sent. Open the session.", outcome: "refused" }, "A decision may already have been sent."],
      [410, { error: "Permission request is already settled.", outcome: "ended" }, "is not open on this machine"],
      [502, { error: "Acknowledgement timed out", outcome: "unconfirmed" }, "Do not send it again"],
    ] as const) {
      const { calls, error } = await run(["decide", "permission-1", "--decision", "once", "--version", "v-1"], { decide: Response.json(body, { status }) });
      expect(error?.message).toContain(message);
      expect(error?.message).not.toContain("OPENSCOUT_ATTRIBUTION_KEY_FILE");
      expect(calls).toHaveLength(1);
    }
  });

  test("refuses what it cannot read, and a rule for every project", () => {
    expect(parseDecideArgs(["p", "--decision", "project", "--version=v"])).toEqual({ requestId: "p", decision: "project", version: "v" });
    expect(() => parseDecideArgs(["--decision", "once"])).toThrow("needs one request id");
    expect(() => parseDecideArgs(["p", "q", "--decision", "once"])).toThrow("needs one request id");
    for (const args of [["p"], ["p", "--decision", "user"], ["p", "--decision", "approve"]]) {
      expect(() => parseDecideArgs(args)).toThrow("needs --decision once, project, deny");
    }
    expect(() => parseDecideArgs(["p", "--decision", "once", "--decision", "deny"])).toThrow("only once");
    const help = renderPermissionsCommandHelp();
    expect(help).toContain("scout permissions pending [--session <id>] [--json]");
    expect(help).toContain("scout permissions decide <request id>");
  });
});
