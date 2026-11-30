import { describe, expect, test } from "bun:test";
import { createScoutComputerClient, type ScoutComputerClient } from "@openscout/runtime";
import { createScoutCommandContext, type ScoutCommandContext } from "../context.ts";
import { OWN_SOCKET_LEASE_NOTICE, runComputerCommand } from "./computer.ts";

function makeContext(outputMode: "plain" | "json" = "plain"): { context: ScoutCommandContext; lines: string[] } {
  const lines: string[] = [];
  const context = createScoutCommandContext({
    cwd: process.cwd(),
    env: {},
    outputMode,
    stdout: (line) => { lines.push(line); },
    stderr: (line) => { lines.push(line); },
    isTty: false,
  });
  return { context, lines };
}

function stubClient(): { client: ScoutComputerClient; calls: Array<{ method: string; args: unknown }> } {
  const calls: Array<{ method: string; args: unknown }> = [];
  const client: ScoutComputerClient = {
    async status() {
      calls.push({ method: "status", args: undefined });
      return {
        source: "scout-computer",
        available: true,
        binaryPath: "/Applications/ScoutComputer.app/Contents/MacOS/ScoutComputer",
        agentUrl: "ws://127.0.0.1:4319",
        agentConnected: true,
        driveState: "idle",
        activeLeaseId: null,
        layer: { active: false, owner: "caller" },
        permissions: { accessibility: "granted", screenRecording: "granted" },
      };
    },
    async driveStatus() {
      calls.push({ method: "driveStatus", args: undefined });
      return { connected: true, state: "idle", leases: [] };
    },
    async driveBegin(args) {
      calls.push({ method: "driveBegin", args });
      return { source: "scout-computer", ok: true, action: "drive_begin", leaseId: "lease-1", data: args, at: 1000 };
    },
    async driveRelease(args) {
      calls.push({ method: "driveRelease", args });
      return { source: "scout-computer", ok: true, action: "drive_release", leaseId: args.leaseId, at: 1000 };
    },
    async driveNote(args) {
      calls.push({ method: "driveNote", args });
      return { source: "scout-computer", ok: true, action: "drive_note", leaseId: args.leaseId, data: args, at: 1000 };
    },
    async layerStatus(args) {
      calls.push({ method: "layerStatus", args });
      return { active: false, owner: "detached" };
    },
    async layerOpen(args) {
      calls.push({ method: "layerOpen", args });
      return { source: "scout-computer", ok: true, action: "layer_open", data: { active: true }, at: 1000 };
    },
    async layerClose(args) {
      calls.push({ method: "layerClose", args });
      return { source: "scout-computer", ok: true, action: "layer_close", data: { active: false }, at: 1000 };
    },
    async layerSnapshot(args) {
      calls.push({ method: "layerSnapshot", args });
      return { source: "scout-computer", ok: true, action: "layer_snapshot", outputPath: args?.out ?? "/tmp/layer.png", at: 1000 };
    },
    async layerPlace(args) {
      calls.push({ method: "layerPlace", args });
      return { source: "scout-computer", ok: true, action: "layer_place", data: { count: 1 }, at: 1000 };
    },
    async layerShare(args) {
      calls.push({ method: "layerShare", args });
      return { source: "scout-computer", ok: true, action: "layer_share", data: { status: "shared", sharing: args.sharing }, at: 1000 };
    },
    async layerPip(args) {
      calls.push({ method: "layerPip", args });
      return { source: "scout-computer", ok: true, action: "layer_pip", data: { active: true }, at: 1000 };
    },
    async listWindows(args) {
      calls.push({ method: "listWindows", args });
      return { source: "scout-computer", ok: true, action: "windows", data: { windows: [] }, at: 1000 };
    },
    async screenshot(args) {
      calls.push({ method: "screenshot", args });
      return { source: "scout-computer", ok: true, action: "screenshot", outputPath: args?.outputPath ?? "/tmp/out.png", at: 1000 };
    },
    async focus(args) {
      calls.push({ method: "focus", args });
      return { source: "scout-computer", ok: true, action: "focus", at: 1000 };
    },
    async inspect(args) {
      calls.push({ method: "inspect", args });
      return { source: "scout-computer", ok: true, action: "inspect", data: {}, at: 1000 };
    },
    async act(args) {
      calls.push({ method: "act", args });
      return { source: "scout-computer", ok: true, action: args.kind, data: args, at: 1000 };
    },
  };
  return { client, calls };
}

describe("scout computer CLI", () => {
  test("prints status in plain and json modes", async () => {
    const { client } = stubClient();
    const jsonRun = makeContext("json");
    await runComputerCommand(jsonRun.context, ["status", "--json"], client);
    expect(JSON.parse(jsonRun.lines[0]!).agentConnected).toBe(true);

    const plainRun = makeContext("plain");
    await runComputerCommand(plainRun.context, ["status"], client);
    expect(plainRun.lines[0]).toContain("available: yes");
    expect(plainRun.lines[0]).toContain("agent: connected");
  });

  test("dispatches drive, layer, windows, screenshot, focus, click, key, and ocr subcommands", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");

    await runComputerCommand(run.context, ["drive", "begin", "--task", "Check site"], client);
    expect(calls.at(-1)?.method).toBe("driveBegin");
    expect(run.lines.at(-1)).toContain("lease-1");

    await runComputerCommand(run.context, ["drive", "note", "Checking robots.txt", "--lease-id", "lease-1"], client);
    expect(calls.at(-1)).toEqual({ method: "driveNote", args: { line: "Checking robots.txt", leaseId: "lease-1" } });

    await runComputerCommand(run.context, ["drive", "release", "--lease-id", "lease-1", "--outcome", "done"], client);
    expect(calls.at(-1)?.method).toBe("driveRelease");

    await runComputerCommand(run.context, ["layer", "open", "--bundle-id", "com.google.Chrome", "--window-title", "Cloudflare"], client);
    expect(calls.at(-1)?.method).toBe("layerOpen");

    await runComputerCommand(run.context, ["layer", "snapshot", "--output", "/tmp/layer.png"], client);
    expect(run.lines.at(-1)).toContain("/tmp/layer.png");

    await runComputerCommand(run.context, ["layer", "close"], client);
    expect(calls.at(-1)?.method).toBe("layerClose");

    await runComputerCommand(run.context, ["windows", "--app", "Google Chrome", "--raise"], client);
    expect(calls.at(-1)).toEqual({
      method: "listWindows",
      args: { bundleId: undefined, app: "Google Chrome", pid: undefined, raise: true },
    });

    await runComputerCommand(run.context, ["screenshot", "--bundle-id", "com.google.Chrome", "--output", "/tmp/c.png"], client);
    expect(run.lines.at(-1)).toContain("/tmp/c.png");

    await runComputerCommand(run.context, ["focus", "--bundle-id", "com.google.Chrome", "--title", "Scout"], client);
    expect(calls.at(-1)?.method).toBe("focus");

    await runComputerCommand(run.context, ["click", "--x", "100", "--y", "200"], client);
    expect(calls.at(-1)).toEqual({ method: "act", args: { kind: "click", x: 100, y: 200 } });

    await runComputerCommand(run.context, ["key", "l", "--modifiers", "cmd,shift", "--bundle-id", "com.google.Chrome"], client);
    expect(calls.at(-1)).toEqual({
      method: "act",
      args: {
        kind: "key",
        key: "l",
        modifiers: ["cmd", "shift"],
        target: { bundleId: "com.google.Chrome", app: undefined, pid: undefined },
      },
    });

    await runComputerCommand(run.context, ["ocr", "/tmp/c.png"], client);
    expect(calls.at(-1)).toEqual({ method: "act", args: { kind: "ocr", imagePath: "/tmp/c.png" } });
  });

  test("drive note reports a trimmed line and fails on a failed receipt", async () => {
    const { client } = stubClient();
    const trimmedClient: ScoutComputerClient = {
      ...client,
      async driveNote(args) {
        return { source: "scout-computer", ok: true, action: "drive_note", leaseId: args.leaseId, data: { line: "x".repeat(200), truncated: true }, at: 1000 };
      },
    };
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["drive", "note", "x".repeat(260), "--lease-id", "lease-1"], trimmedClient);
    expect(run.lines.at(-1)).toBe("drive_note: ok · lease-1 · trimmed to 200 characters");

    const failingClient: ScoutComputerClient = {
      ...client,
      async driveNote() {
        return { source: "scout-computer", ok: false, action: "drive_note", error: "Scout Computer has no active drive lease for this note; call scout_computer_drive_begin first.", at: 1000 };
      },
    };
    await expect(runComputerCommand(makeContext("plain").context, ["drive", "note", "Checking"], failingClient)).rejects.toThrow(
      "no active drive lease",
    );
  });

  test("drive begin passes targets, tiers and screen, and prints consent with the next step", async () => {
    const { client, calls } = stubClient();
    const pending: ScoutComputerClient = {
      ...client,
      async driveBegin(args) {
        calls.push({ method: "driveBegin", args });
        return { source: "scout-computer", ok: true, action: "drive_begin", leaseId: "lease-2", at: 1000,
          data: { consent: "pending", next: "The operator has been asked at the host. Retry the act; it answers pending until they decide." } };
      },
    };
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["drive", "begin", "--task", "Read mail", "--targets", "com.apple.mail, agent-screen", "--tiers", "read,act", "--screen", "live"], pending);
    expect(calls.at(-1)).toEqual({ method: "driveBegin", args: {
      targets: ["com.apple.mail", "agent-screen"], revealDriveToken: true, tiers: ["read", "act"], screen: "live", task: "Read mail", agent: undefined, mode: "background", pointerControl: false,
    } });
    expect(run.lines.at(-1)).toBe("drive_begin: ok · lease-2 · consent: pending\nThe operator has been asked at the host. Retry the act; it answers pending until they decide.");

    // Without --targets nothing about scope is passed, as before.
    await runComputerCommand(run.context, ["drive", "begin", "--task", "Check site"], client);
    expect(calls.at(-1)?.args).toEqual({ task: "Check site", agent: undefined, mode: "background", pointerControl: false });
    expect(run.lines.at(-1)).toBe("drive_begin: ok · lease-1");

    await expect(runComputerCommand(run.context, ["drive", "begin", "--task", "t", "--targets", "com.apple.mail", "--tiers", "admin"], client)).rejects.toThrow("--tiers must be read, act, or read,act");
    await expect(runComputerCommand(run.context, ["drive", "begin", "--task", "t", "--targets", "com.apple.mail", "--screen", "both"], client)).rejects.toThrow("--screen must be agent or live");
    await expect(runComputerCommand(run.context, ["drive", "begin", "--task", "t", "--tiers", "act"], client)).rejects.toThrow("need --targets");

    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    expect(help.lines[0]).toContain("--targets <id,id,...>");
    expect(help.lines[0]).toContain("agent-screen");
    expect(help.lines[0]).not.toMatch(/broker/i);
  });

  test("drive begin prints the drive token once, and later commands pass it from --drive-token or SCOUT_DRIVE_TOKEN", async () => {
    const { client, calls } = stubClient();
    const token = "tok-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
    const issuing: ScoutComputerClient = {
      ...client,
      async driveBegin(args) {
        calls.push({ method: "driveBegin", args });
        return { source: "scout-computer", ok: true, action: "drive_begin", leaseId: "lease-3", at: 1000, data: { consent: "active", driveToken: token } };
      },
    };
    const plain = makeContext("plain");
    await runComputerCommand(plain.context, ["drive", "begin", "--task", "t", "--targets", "com.apple.mail"], issuing);
    expect(plain.lines.at(-1)).toBe(
      `drive_begin: ok · lease-3 · consent: active\ndrive token: ${token}\nShown once. Later commands need: --lease-id lease-3 --drive-token <token> (or SCOUT_DRIVE_TOKEN=<token>).`,
    );
    const json = makeContext("json");
    await runComputerCommand(json.context, ["drive", "begin", "--task", "t", "--targets", "com.apple.mail"], issuing);
    expect(JSON.parse(json.lines.at(-1)!)).toMatchObject({ leaseId: "lease-3", data: { driveToken: token } });

    // The flag wins over the environment; neither is sent without --lease-id.
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["click", "--x", "1", "--y", "2", "--lease-id", "lease-3", "--drive-token", token], client);
    expect(calls.at(-1)?.args).toMatchObject({ kind: "click", leaseId: "lease-3", driveToken: token });
    await runComputerCommand(run.context, ["drive", "release", "--lease-id", "lease-3", "--drive-token", token], client);
    expect(calls.at(-1)?.args).toMatchObject({ leaseId: "lease-3", driveToken: token });
    await runComputerCommand(run.context, ["drive", "note", "reading", "--lease-id", "lease-3", "--drive-token", token], client);
    expect(calls.at(-1)?.args).toMatchObject({ leaseId: "lease-3", driveToken: token });
    run.context.env.SCOUT_DRIVE_TOKEN = "tok-from-env";
    await runComputerCommand(run.context, ["inspect", "--bundle-id", "com.apple.mail", "--lease-id", "lease-3"], client);
    expect(calls.at(-1)?.args).toMatchObject({ leaseId: "lease-3", driveToken: "tok-from-env" });
    await runComputerCommand(run.context, ["screenshot", "--bundle-id", "com.apple.mail", "--lease-id", "lease-3", "--drive-token", token], client);
    expect(calls.at(-1)?.args).toMatchObject({ leaseId: "lease-3", driveToken: token });
    await runComputerCommand(run.context, ["click", "--x", "1", "--y", "2"], client);
    expect(JSON.stringify(calls.at(-1)?.args)).not.toContain("driveToken");

    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    expect(help.lines[0]).toContain("--lease-id <id> --drive-token <token>");
    expect(help.lines[0]).toContain("SCOUT_DRIVE_TOKEN=<token>");
  });

  test("layer commands pass --lease-id, the drive token and --screen-id through", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    const ref = { leaseId: "lease-3", driveToken: "tok", screenId: "screen-1" };
    const flags = ["--lease-id", "lease-3", "--drive-token", "tok", "--screen-id", "screen-1"];
    await runComputerCommand(run.context, ["layer", "open", "--width", "1440", "--height", "900", "--lease-id", "lease-3", "--drive-token", "tok"], client);
    expect(calls.at(-1)).toMatchObject({ method: "layerOpen", args: { width: 1440, height: 900, leaseId: "lease-3", driveToken: "tok" } });
    await runComputerCommand(run.context, ["layer", "status", ...flags], client);
    expect(calls.at(-1)).toEqual({ method: "layerStatus", args: ref });
    await runComputerCommand(run.context, ["layer", "snapshot", "--full", ...flags], client);
    expect(calls.at(-1)).toMatchObject({ method: "layerSnapshot", args: { full: true, ...ref } });
    await runComputerCommand(run.context, ["layer", "pip", ...flags], client);
    expect(calls.at(-1)).toEqual({ method: "layerPip", args: ref });
    await runComputerCommand(run.context, ["layer", "close", ...flags], client);
    expect(calls.at(-1)).toEqual({ method: "layerClose", args: ref });
    await runComputerCommand(run.context, ["layer", "open", "--apps", "com.apple.mail, com.apple.Safari", "--lease-id", "lease-3", "--drive-token", "tok"], client);
    expect(calls.at(-1)).toMatchObject({ method: "layerOpen", args: { apps: ["com.apple.mail", "com.apple.Safari"], leaseId: "lease-3", driveToken: "tok" } });
    await runComputerCommand(run.context, ["layer", "place", "--apps", "com.apple.mail", ...flags], client);
    expect(calls.at(-1)).toEqual({ method: "layerPlace", args: { apps: ["com.apple.mail"], ...ref } });
    await expect(runComputerCommand(run.context, ["layer", "place", "--lease-id", "lease-3"], client)).rejects.toThrow("--apps");
    await expect(runComputerCommand(run.context, ["layer", "open", "--apps", "com.apple.mail"], client)).rejects.toThrow("--lease-id");
    // Without --lease-id nothing about a lease is passed.
    await runComputerCommand(run.context, ["layer", "close", "--screen-id", "screen-1"], client);
    expect(calls.at(-1)).toEqual({ method: "layerClose", args: {} });
    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    expect(help.lines[0]).toContain("--screen-id <id>");
    expect(help.lines[0]).toContain("go back when the run ends");
  });

  test("drive begin passes --join-screen and --join-role together, and only with --targets", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["drive", "begin", "--task", "Watch", "--targets", "agent-screen", "--tiers", "read", "--join-screen", "screen-9", "--join-role", "watch"], client);
    expect(calls.at(-1)).toMatchObject({ method: "driveBegin", args: { task: "Watch", targets: ["agent-screen"], tiers: ["read"], joinScreen: "screen-9", joinRole: "watch", revealDriveToken: true } });
    await runComputerCommand(run.context, ["drive", "begin", "--task", "Help", "--targets", "agent-screen,com.apple.Safari", "--tiers", "read,act", "--join-screen=screen-9", "--join-role=act"], client);
    expect(calls.at(-1)).toMatchObject({ method: "driveBegin", args: { joinScreen: "screen-9", joinRole: "act" } });
    // A begin with no join passes neither field.
    await runComputerCommand(run.context, ["drive", "begin", "--task", "t", "--targets", "agent-screen"], client);
    expect(Object.keys((calls.at(-1)!.args as object))).not.toContain("joinScreen");
    expect(Object.keys((calls.at(-1)!.args as object))).not.toContain("joinRole");
    const before = calls.length;
    const refused: Array<[string[], string]> = [
      [["--targets", "agent-screen", "--join-screen", "screen-9"], "go together"],
      [["--targets", "agent-screen", "--join-role", "watch"], "go together"],
      [["--targets", "agent-screen", "--join-screen", "screen-9", "--join-role", "opener"], "watch or act"],
      [["--targets", "agent-screen", "--join-screen", "screen-9", "--join-role", "private"], "watch or act"],
      [["--join-screen", "screen-9", "--join-role", "watch"], "scoped lease"],
    ];
    for (const [flags, said] of refused) {
      await expect(runComputerCommand(run.context, ["drive", "begin", "--task", "t", ...flags], client), flags.join(" ")).rejects.toThrow(said);
    }
    expect(calls).toHaveLength(before);
  });

  test("layer open takes --sharing and layer share changes it, both only with --lease-id", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    const lease = ["--lease-id", "lease-3", "--drive-token", "tok"];
    await runComputerCommand(run.context, ["layer", "open", "--sharing", "watch", ...lease], client);
    expect(calls.at(-1)).toMatchObject({ method: "layerOpen", args: { sharing: "watch", leaseId: "lease-3", driveToken: "tok" } });
    await runComputerCommand(run.context, ["layer", "open", ...lease], client);
    expect(Object.keys((calls.at(-1)!.args as object))).not.toContain("sharing");
    for (const sharing of ["private", "watch", "act"]) {
      await runComputerCommand(run.context, ["layer", "share", "--sharing", sharing, ...lease, "--screen-id", "screen-1"], client);
      expect(calls.at(-1)).toEqual({ method: "layerShare", args: { sharing, leaseId: "lease-3", driveToken: "tok", screenId: "screen-1" } });
    }
    expect(run.lines.at(-1)).toContain("layer_share: ok");
    const before = calls.length;
    const refused: Array<[string[], string]> = [
      [["layer", "share", ...lease], "--sharing private|watch|act"],
      [["layer", "share", "--sharing", "everyone", ...lease], "private, watch or act"],
      [["layer", "open", "--sharing", "public", ...lease], "private, watch or act"],
      [["layer", "share", "--sharing", "watch"], "--lease-id"],
      [["layer", "open", "--sharing", "watch"], "--lease-id"],
      [["layer", "close", "--sharing", "watch", ...lease], "layer open or layer share"],
    ];
    for (const [args, said] of refused) await expect(runComputerCommand(run.context, args, client), args.join(" ")).rejects.toThrow(said);
    expect(calls).toHaveLength(before);
    const help = makeContext("plain");
    await runComputerCommand(help.context, ["help"], client);
    for (const phrase of ["--join-screen <id> --join-role watch|act", "layer share --sharing private|watch|act", "A watcher sees everything on the screen", "Joining gives no app", "A join cannot have any-app", "see what an acting joiner puts there, in its snapshots and recordings"]) {
      expect(help.lines[0], phrase).toContain(phrase);
    }
    expect(help.lines[0]).not.toMatch(/broker|\bMac\b|pilot|coming soon/i);
  });

  test("read commands pass --lease-id through", async () => {
    const { client, calls } = stubClient();
    const run = makeContext("plain");
    await runComputerCommand(run.context, ["inspect", "--bundle-id", "com.apple.mail", "--lease-id", "lease-2"], client);
    expect(calls.at(-1)).toEqual({ method: "inspect", args: { bundleId: "com.apple.mail", app: undefined, pid: undefined, leaseId: "lease-2" } });
    await runComputerCommand(run.context, ["screenshot", "--bundle-id", "com.apple.mail", "--lease-id", "lease-2"], client);
    expect(calls.at(-1)?.args).toMatchObject({ bundleId: "com.apple.mail", leaseId: "lease-2" });
  });

  // A fake agent on a free port: answers each request and records when the
  // command's socket opens and closes.
  function fakeAgent(beginOk = true) {
    const seen = { opened: 0, closed: 0, methods: [] as string[] };
    let onClose: () => void = () => {};
    const closed = new Promise<void>((resolve) => { onClose = resolve; });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, srv) {
        return srv.upgrade(request) ? undefined : new Response("not a websocket", { status: 400 });
      },
      websocket: {
        open() { seen.opened += 1; },
        message(socket, raw) {
          const frame = JSON.parse(String(raw)) as { id: string; method: string };
          seen.methods.push(frame.method);
          const result = frame.method === "drive.status" ? { snapshot: JSON.stringify({ state: "idle", leases: [] }) }
            : frame.method === "drive.begin" ? (beginOk ? { status: "driving", lease: JSON.stringify({ leaseId: "drive_direct_00000001", status: "driving" }) } : undefined)
            : {};
          if (!result) { socket.send(JSON.stringify({ id: frame.id, ok: false, error: "refused" })); return; }
          socket.send(JSON.stringify({ id: frame.id, ok: true, result }));
        },
        close() { seen.closed += 1; onClose(); },
      },
    });
    const makeClient = (extra: Parameters<typeof createScoutComputerClient>[0] = {}) => createScoutComputerClient({
      ...extra,
      agentPort: server.port,
      agentCapabilityTokenPath: "/nonexistent/scout-computer-test-token",
      execImpl: async () => { throw new Error("no binary in this test"); },
    });
    const within = (ms: number) => Promise.race([
      closed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
    ]);
    return { seen, server, makeClient, closedWithin: within };
  }

  test("a command that made its own client closes the agent socket when it ends", async () => {
    const agent = fakeAgent();
    try {
      const run = makeContext("json");
      await runComputerCommand(run.context, ["drive", "status", "--json"], undefined, agent.makeClient);
      expect(JSON.parse(run.lines.join("\n"))).toMatchObject({ connected: true, state: "idle" });
      expect(run.lines).not.toContain(OWN_SOCKET_LEASE_NOTICE);
      expect(agent.seen.opened).toBe(1);
      expect(agent.seen.methods).toEqual(["drive.status"]);
      expect(await agent.closedWithin(2_000)).toBe(true);
    } finally {
      agent.server.stop(true);
    }
  });

  test("a command that fails still closes the agent socket", async () => {
    const agent = fakeAgent();
    try {
      let made: ScoutComputerClient | undefined;
      const failing = () => {
        const real = agent.makeClient();
        made = { ...real, async driveNote(args) { await real.driveStatus(); return { source: "scout-computer", ok: false, action: "drive_note", error: "no lease", at: 1 }; } };
        return made;
      };
      await expect(runComputerCommand(makeContext("plain").context, ["drive", "note", "Checking"], undefined, failing)).rejects.toThrow("no lease");
      expect(agent.seen.opened).toBe(1);
      expect(await agent.closedWithin(2_000)).toBe(true);
    } finally {
      agent.server.stop(true);
    }
  });

  test("a drive begin on the command's own socket keeps the socket open and says so on stderr", async () => {
    const agent = fakeAgent();
    let made: ScoutComputerClient | undefined;
    try {
      const out: string[] = [];
      const err: string[] = [];
      const context = createScoutCommandContext({ cwd: process.cwd(), env: {}, outputMode: "json", stdout: (line) => { out.push(line); }, stderr: (line) => { err.push(line); }, isTty: false });
      await runComputerCommand(context, ["drive", "begin", "--task", "Check site", "--json"], undefined, () => (made = agent.makeClient()));
      expect(JSON.parse(out.join("\n"))).toMatchObject({ ok: true, action: "drive_begin", leaseId: "drive_direct_00000001" });
      expect(err).toEqual([OWN_SOCKET_LEASE_NOTICE]);
      expect(agent.seen.methods).toContain("drive.begin");
      expect(made?.holdsOwnSocketLease?.()).toBe(true);
      expect(await agent.closedWithin(300)).toBe(false);
      // Released on the same socket, the lease no longer holds the client open.
      await made!.driveRelease({ leaseId: "drive_direct_00000001" });
      expect(made?.holdsOwnSocketLease?.()).toBe(false);
    } finally {
      made?.close?.();
      agent.server.stop(true);
    }
  });

  test("a refused drive begin on the command's own socket closes it", async () => {
    const agent = fakeAgent(false);
    try {
      const run = makeContext("plain");
      await expect(runComputerCommand(run.context, ["drive", "begin", "--task", "Check site"], undefined, agent.makeClient)).rejects.toThrow("refused");
      expect(run.lines).not.toContain(OWN_SOCKET_LEASE_NOTICE);
      expect(agent.seen.opened).toBe(1);
      expect(await agent.closedWithin(2_000)).toBe(true);
    } finally {
      agent.server.stop(true);
    }
  });

  test("a drive begin through the runtime closes the client and leaves no agent socket open", async () => {
    const agent = fakeAgent();
    const runtime: string[] = [];
    let closes = 0;
    try {
      const run = makeContext("json");
      const makeClient = () => {
        const real = agent.makeClient({
          runtimeRequestImpl: async (_method, path) => {
            runtime.push(path);
            if (path === "/capabilities") return { status: 200, body: { reachable: true, leased: true, methods: ["drive.begin", "drive.status", "drive.release"] } };
            if (path === "/drive/begin") return { status: 200, body: { leaseId: "drive_runtime_00000001", driveToken: "tok-test", consent: "active", lease: { leaseId: "drive_runtime_00000001" } } };
            return { status: 200, body: { status: "ok" } };
          },
        });
        const close = real.close!.bind(real);
        real.close = () => { closes += 1; close(); };
        return real;
      };
      await runComputerCommand(run.context, ["drive", "begin", "--task", "Read mail", "--targets", "com.apple.mail", "--json"], undefined, makeClient);
      expect(JSON.parse(run.lines.join("\n"))).toMatchObject({ ok: true, action: "drive_begin", leaseId: "drive_runtime_00000001" });
      expect(runtime).toContain("/drive/begin");
      expect(agent.seen.methods).not.toContain("drive.begin");
      expect(run.lines).not.toContain(OWN_SOCKET_LEASE_NOTICE);
      expect(closes).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(agent.seen.opened - agent.seen.closed).toBe(0);
    } finally {
      agent.server.stop(true);
    }
  });

  test("a client the caller passed in is left open", async () => {
    const agent = fakeAgent();
    const client = agent.makeClient();
    try {
      await runComputerCommand(makeContext("json").context, ["drive", "status", "--json"], client);
      expect(agent.seen.opened).toBe(1);
      expect(await agent.closedWithin(300)).toBe(false);
      await runComputerCommand(makeContext("json").context, ["drive", "status", "--json"], client);
      expect(agent.seen.opened).toBe(1);
    } finally {
      client.close?.();
      agent.server.stop(true);
    }
  });
});
