import { required } from "./errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adoptBrokerAttributionKey,
  forgetAdoptedBrokerAttributionKey,
  requestScoutBrokerJson,
  setUnsignedOperatorClaimPolicy,
} from "@openscout/runtime/client";
import { resolveOperatorName } from "@openscout/runtime/config";
import {
  OPERATOR_TERMINAL_SIGNED_ROUTES,
  OPERATOR_TERMINAL_UNSIGNED_BODY_KEYS,
  adoptOperatorTerminalKey,
  installUnsignedOperatorClaimPolicy,
  isOperatorTerminal,
  shouldAdoptOperatorTerminalKey,
} from "./operator-terminal-attribution.ts";

const tty = { stdinIsTty: true, stdoutIsTty: true };

describe("isOperatorTerminal", () => {
  test("a plain terminal with a TTY counts", () => {
    expect(isOperatorTerminal({ env: {}, ...tty })).toBe(true);
    expect(isOperatorTerminal({ env: {}, stdinIsTty: true, stdoutIsTty: false })).toBe(true);
    expect(isOperatorTerminal({ env: {}, stdinIsTty: false, stdoutIsTty: true })).toBe(true);
  });

  test("no TTY on stdin or stdout never counts", () => {
    expect(isOperatorTerminal({ env: {}, stdinIsTty: false, stdoutIsTty: false })).toBe(false);
  });

  test("a coding-agent host never counts", () => {
    expect(isOperatorTerminal({ env: { CLAUDECODE: "1" }, ...tty })).toBe(false);
    expect(isOperatorTerminal({ env: { CODEX_THREAD_ID: "thread-1" }, ...tty })).toBe(false);
    expect(isOperatorTerminal({ env: { OPENSCOUT_MANAGED_AGENT: "1" }, ...tty })).toBe(false);
  });

  test("OPENSCOUT_AGENT never counts", () => {
    expect(isOperatorTerminal({ env: { OPENSCOUT_AGENT: "builder" }, ...tty })).toBe(false);
  });

  test("a Herdr agent name never counts", () => {
    expect(isOperatorTerminal({ env: { HERDR_ENV: "1", HERDR_PANE_ID: "p1", HERDR_AGENT_NAME: "vera" }, ...tty })).toBe(false);
    expect(isOperatorTerminal({ env: { HERDR_AGENT_NAME: "vera" }, ...tty })).toBe(false);
    expect(isOperatorTerminal({ env: { HERDR_ENV: "1", HERDR_PANE_ID: "p1" }, ...tty })).toBe(true);
  });
});

describe("shouldAdoptOperatorTerminalKey", () => {
  test("serving and supervising commands never adopt", () => {
    for (const command of ["mcp", "server", "web", "pair", "up", "restart", "hook", "permission-hook", "statusline"]) {
      expect(shouldAdoptOperatorTerminalKey(command, { env: {}, ...tty })).toBe(false);
    }
    expect(shouldAdoptOperatorTerminalKey("ask", { env: {}, ...tty })).toBe(true);
  });

  test("an explicit OPENSCOUT_ATTRIBUTION_KEY_FILE keeps today's path", () => {
    expect(shouldAdoptOperatorTerminalKey("ask", { env: { OPENSCOUT_ATTRIBUTION_KEY_FILE: "/k" }, ...tty })).toBe(false);
  });
});

describe("OPERATOR_TERMINAL_SIGNED_ROUTES", () => {
  test("never lists an operator-only route", () => {
    for (const route of OPERATOR_TERMINAL_SIGNED_ROUTES) {
      expect(route).not.toMatch(/ \/v1\/(permissions|decisions|tasks\/ready|operator-requests|hub|actors|workspace|conversations|commands|mesh)\b/);
    }
    expect(OPERATOR_TERMINAL_SIGNED_ROUTES).toContain("GET /v1/head");
    expect(OPERATOR_TERMINAL_SIGNED_ROUTES).toContain("POST /v1/deliver");
    expect(OPERATOR_TERMINAL_SIGNED_ROUTES).toContain("POST /v1/work/plan");
    expect(OPERATOR_TERMINAL_SIGNED_ROUTES).toContain("POST /v1/work/checkpoint");
  });
});

describe("adoptOperatorTerminalKey", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  function keyFile(mode = 0o600): string {
    const dir = mkdtempSync(join(tmpdir(), "scout-operator-terminal-"));
    dirs.push(dir);
    const file = join(dir, "operator-attribution.key");
    writeFileSync(file, `${"ab".repeat(32)}\n`, { mode });
    chmodSync(file, mode);
    return file;
  }
  function fakes(file: string, probe: () => Promise<unknown> = async () => ({})) {
    type AdoptOptions = { onlyFor?: string; onlyRoutes?: readonly string[]; unsignedBodyKeys?: readonly string[] };
    const calls: { adopted: Array<{ env: Record<string, string | undefined> } & AdoptOptions>; forgot: number } = { adopted: [], forgot: 0 };
    return {
      calls,
      deps: {
        keyFile: () => file,
        brokerUrl: () => "http://127.0.0.1:24400",
        socketPath: () => null,
        adopt: (env: Record<string, string | undefined> = {}, options: AdoptOptions = {}) => {
          calls.adopted.push({ env: { ...env }, ...options });
          return true;
        },
        forget: () => { calls.forgot++; },
        probe,
      },
    };
  }

  test("adopts the setup key for the selected broker and the fenced routes only, without touching the environment", async () => {
    const file = keyFile();
    const env: NodeJS.ProcessEnv = {};
    const { calls, deps } = fakes(file);
    expect(await adoptOperatorTerminalKey("ask", { env, ...tty }, deps)).toBe("adopted");
    expect(calls.adopted).toEqual([{ env: { OPENSCOUT_ATTRIBUTION_KEY_FILE: file }, onlyFor: "http://127.0.0.1:24400",
      onlyRoutes: OPERATOR_TERMINAL_SIGNED_ROUTES, unsignedBodyKeys: OPERATOR_TERMINAL_UNSIGNED_BODY_KEYS }]);
    expect(env).toEqual({});
  });

  test("no TTY: nothing is read", async () => {
    const { calls, deps } = fakes(keyFile());
    expect(await adoptOperatorTerminalKey("ask", { env: {}, stdinIsTty: false, stdoutIsTty: false }, deps)).toBe("skipped");
    expect(calls.adopted).toEqual([]);
  });

  test("a missing key file is not an error", async () => {
    const { calls, deps } = fakes("/nonexistent/operator-attribution.key");
    expect(await adoptOperatorTerminalKey("ask", { env: {}, ...tty }, deps)).toBe("no-key");
    expect(calls.adopted).toEqual([]);
  });

  test("an unreadable key file is not an error", async () => {
    const file = keyFile(0o644);
    const { deps } = fakes(file);
    let forgot = 0;
    expect(await adoptOperatorTerminalKey("ask", { env: {}, ...tty }, {
      ...deps,
      adopt: () => { throw new Error("local administration key requires an owner-only regular file"); },
      forget: () => { forgot++; },
    })).toBe("unreadable");
    expect(forgot).toBe(1);
  });

  test("a broker that refuses the proof leaves the command unsigned", async () => {
    const { calls, deps } = fakes(keyFile(), async () => { throw new Error("invalid_local_admin_proof"); });
    expect(await adoptOperatorTerminalKey("ask", { env: {}, ...tty }, deps)).toBe("refused");
    expect(calls.forgot).toBe(1);
  });
});

describe("the terminal route fence", () => {
  type Seen = { method: string; path: string; signed: boolean; body?: Record<string, unknown> };
  const servers: Array<{ stop: (force?: boolean) => void }> = [];
  const dirs: string[] = [];
  afterEach(() => {
    forgetAdoptedBrokerAttributionKey();
    setUnsignedOperatorClaimPolicy(undefined);
    for (const server of servers.splice(0)) server.stop(true);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "scout-operator-fence-"));
    dirs.push(dir);
    const file = join(dir, "operator-attribution.key");
    writeFileSync(file, `${"cd".repeat(32)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    const seen: Seen[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const text = request.method === "GET" ? "" : await request.text();
        let body: Record<string, unknown> | undefined;
        try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
        seen.push({ method: request.method, path: url.pathname, signed: request.headers.has("x-openscout-local-admin"), body });
        return Response.json(url.pathname === "/v1/node" ? { card: { keyId: "broker-key" } } : { ok: true });
      },
    });
    servers.push(server);
    return { file, seen, baseUrl: `http://127.0.0.1:${server.port}` };
  }
  async function send(baseUrl: string, route: string, body: unknown = { ok: true }) {
    const [method, path] = route.split(" ") as ["POST" | "GET" | "PATCH", string];
    await requestScoutBrokerJson(baseUrl, path, { method, ...(method === "GET" ? {} : { body }) });
  }
  const signedFor = (seen: Seen[], route: string) => {
    const [method, path] = route.split(" ") as [string, string];
    return seen.filter(entry => entry.method === method && entry.path === path.split("?")[0]).map(entry => entry.signed);
  };

  test("an unsigned request never claims the operator: it claims the directory's named sender", async () => {
    const { seen, baseUrl } = setup();
    installUnsignedOperatorClaimPolicy({}, () => "/tmp/acme-app");
    const operatorName = resolveOperatorName().trim();
    await send(baseUrl, "POST /v1/deliver", { requesterId: "operator", caller: { actorId: "operator" }, targetAgentId: "operator", body: "hi operator" });
    await send(baseUrl, "POST /v1/messages", { actorId: operatorName || "operator", body: "x" });
    await send(baseUrl, "POST /v1/roles/assignments", { assignedById: "operator" });
    await send(baseUrl, "POST /v1/messages", { actorId: "builder-agent", body: "x" });
    await send(baseUrl, "POST /v1/agents", { actorId: "operator" });
    const [deliver, named, role, agent, registration] = seen.map(entry => entry.body);
    const sender = required(deliver, "deliver").requesterId as string;
    expect(sender).not.toBe("operator");
    expect(sender).toContain("acme-app");
    expect(deliver).toMatchObject({ caller: { actorId: sender }, targetAgentId: "operator", body: "hi operator" });
    expect(required(named, "named").actorId).toBe(sender);
    expect(required(role, "role").assignedById).toBe(sender);
    expect(required(agent, "agent").actorId).toBe("builder-agent");
    expect(required(registration, "registration").actorId).toBe("operator");
    expect(seen.every(entry => !entry.signed)).toBe(true);
  });

  test("local broker writes rewrite their sender claim without changing the subject", async () => {
    // Pinned from broker-http-router (including attributedActorId and task replies),
    // broker-http-entity-write-routes and broker-attachments-http. Mesh bundles
    // carry forwarded claims; actor registration names a subject, not a sender.
    const fields: Record<string, string[]> = {
      requesterId: ["deliver", "skills/run", "flights", "invocations", "collaboration/records/r/invoke", "work/start"],
      senderId: ["messages/reply"],
      actorId: ["messages", "messages/reply", "messages/with-attachments", "operator/notify-with-attachment",
        "attachments/read", "message-reactions", "message-reactions/remove", "tasks/notify", "collaboration/events",
        "work/claim", "work/update", "work/move", "work/review", "roles/slots/r", "missions/m/log",
        "conversations/c/questions/q/respond", "conversations/c/corrections", "conversations/c/pins", "conversations/c/read-cursors",
        "rooms/messages"],
      assignedById: ["roles/assignments"], revokedById: ["roles/assignments/r/revoke"],
      createdById: ["collaboration/records"], requestedById: ["manual-review/dispatches", "manual-review/occurrences"],
      createdByActorId: ["rooms/convene"],
    };
    const { seen, baseUrl } = setup();
    installUnsignedOperatorClaimPolicy({}, () => "/tmp/acme-app");
    for (const [field, paths] of Object.entries(fields)) for (const path of paths) {
      await send(baseUrl, `POST /v1/${path}`, { [field]: "operator", targetAgentId: "operator",
        ...(field === "senderId" ? { ref: "f" } : {}), ...(path.endsWith("/read-cursors") ? { operation: "preferences" } : {}) });
      const body = required(seen.at(-1)?.body, "body");
      expect(body[field], path).toContain("acme-app");
      expect(body.targetAgentId).toBe("operator");
    }
    // Shows and posts carry the sender as caller.actorId.
    for (const path of ["shows", "posts"]) {
      await send(baseUrl, `POST /v1/${path}`, { caller: { actorId: "operator", currentDirectory: "/tmp/acme-app" }, targetAgentId: "operator" });
      const body = required(seen.at(-1)?.body, "body");
      expect((body.caller as { actorId: string }).actorId, path).toContain("acme-app");
      expect(body.targetAgentId).toBe("operator");
    }
  });

  test("a signed request keeps the operator claim, and the operator's name becomes operator", async () => {
    const { file, seen, baseUrl } = setup();
    installUnsignedOperatorClaimPolicy({}, () => "/tmp/acme-app");
    expect(adoptBrokerAttributionKey({ OPENSCOUT_ATTRIBUTION_KEY_FILE: file }, terminalScope(baseUrl))).toBe(true);
    const operatorName = resolveOperatorName().trim() || "operator";
    await send(baseUrl, "POST /v1/deliver", { requesterId: operatorName, caller: { actorId: "operator" } });
    await send(baseUrl, "POST /v1/deliver", { requesterId: "operator", execution: { sandbox: { profile: "none" } } });
    const deliveries = seen.filter(entry => entry.path === "/v1/deliver");
    expect(deliveries[0]).toMatchObject({ signed: true, body: { requesterId: "operator", caller: { actorId: "operator" } } });
    expect(deliveries[1].signed).toBe(false);
    expect(required(deliveries[1]?.body, "body").requesterId).not.toBe("operator");
  });

  const terminalScope = (baseUrl: string) => ({
    onlyFor: baseUrl, onlyRoutes: OPERATOR_TERMINAL_SIGNED_ROUTES, unsignedBodyKeys: OPERATOR_TERMINAL_UNSIGNED_BODY_KEYS,
  });
  const sandboxBodies: Array<[string, unknown]> = [
    ["POST /v1/deliver", { body: "run it", execution: { executionSandbox: { profile: "none" } } }],
    ["POST /v1/deliver", { body: "run it", executionSandbox: { profile: "none" } }],
    ["POST /v1/deliver", { body: "run it", execution: { executionWorkload: "nightly" } }],
    ["POST /v1/deliver", { body: "run it", execution: { sandbox: { profile: "none" } } }],
    ["POST /v1/invocations", { requesterId: "operator", execution: { sandbox: { profile: "other" } } }],
    ["POST /v1/invocations", { requesterId: "operator", metadata: { Workload: "nightly" } }],
    ["POST /v1/invocations", { requesterId: "operator", items: [{ nested: { SandboxPolicy: {} } }] }],
  ];

  test("a body naming a sandbox or workload key goes out unsigned under the terminal scope", async () => {
    const { file, seen, baseUrl } = setup();
    expect(adoptBrokerAttributionKey({ OPENSCOUT_ATTRIBUTION_KEY_FILE: file }, terminalScope(baseUrl))).toBe(true);
    for (const [route, body] of sandboxBodies) {
      seen.length = 0;
      await send(baseUrl, route, body);
      expect({ body, signed: signedFor(seen, route) }).toEqual({ body, signed: [false] });
    }
    seen.length = 0;
    await send(baseUrl, "POST /v1/deliver", { body: "check the sandbox and the workload", execution: { executionMode: "workload", placement: "sandboxed" } });
    expect(signedFor(seen, "POST /v1/deliver")).toEqual([true]);
  });

  test("adoption without a scope signs sandbox and workload bodies as before", async () => {
    const { file, seen, baseUrl } = setup();
    expect(adoptBrokerAttributionKey({ OPENSCOUT_ATTRIBUTION_KEY_FILE: file })).toBe(true);
    for (const [route, body] of sandboxBodies) {
      seen.length = 0;
      await send(baseUrl, route, body);
      expect({ body, signed: signedFor(seen, route) }).toEqual({ body, signed: [true] });
    }
  });

  const neverSigned = [
    "POST /v1/permissions/decide",
    "POST /v1/permissions/hold",
    "POST /v1/permissions/rules",
    "POST /v1/permissions/mode",
    "POST /v1/permissions/classifier",
    "POST /v1/decisions/answer",
    "POST /v1/tasks/ready/decide",
    "POST /v1/operator-requests/dismiss",
    "PATCH /v1/hub/computer-policy",
    "POST /v1/actors",
    "POST /v1/workspace/suggestions/wsug_1/dismiss",
    "POST /v1/conversations/c1/questions/q1/respond",
    "POST /v1/conversations/c1/corrections",
    "POST /v1/commands",
  ];

  test("operator-only routes go out without the proof under the terminal scope", async () => {
    const { file, seen, baseUrl } = setup();
    expect(adoptBrokerAttributionKey({ OPENSCOUT_ATTRIBUTION_KEY_FILE: file }, terminalScope(baseUrl))).toBe(true);
    for (const route of neverSigned) {
      await send(baseUrl, route);
      expect({ route, signed: signedFor(seen, route) }).toEqual({ route, signed: [false] });
    }
  });

  test("allowlisted routes carry the proof under the terminal scope, but not a body over 1 MiB", async () => {
    const { file, seen, baseUrl } = setup();
    expect(adoptBrokerAttributionKey({ OPENSCOUT_ATTRIBUTION_KEY_FILE: file }, terminalScope(baseUrl))).toBe(true);
    for (const route of OPERATOR_TERMINAL_SIGNED_ROUTES) {
      seen.length = 0;
      await send(baseUrl, route);
      expect({ route, signed: signedFor(seen, route).at(-1) }).toEqual({ route, signed: true });
    }
    seen.length = 0;
    await send(baseUrl, "POST /v1/deliver?wait=1");
    expect(signedFor(seen, "POST /v1/deliver")).toEqual([true]);
    seen.length = 0;
    await send(baseUrl, "POST /v1/messages", { body: "x".repeat(1024 * 1024 + 1) });
    expect(signedFor(seen, "POST /v1/messages")).toEqual([false]);
  });

  test("adoption without a route scope (web, pairing) still signs everything", async () => {
    const { file, seen, baseUrl } = setup();
    expect(adoptBrokerAttributionKey({ OPENSCOUT_ATTRIBUTION_KEY_FILE: file })).toBe(true);
    for (const route of neverSigned) {
      await send(baseUrl, route);
      expect({ route, signed: signedFor(seen, route) }).toEqual({ route, signed: [true] });
    }
  });
});
