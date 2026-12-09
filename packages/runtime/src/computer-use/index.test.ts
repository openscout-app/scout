import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { resolve as resolvePath } from "node:path";
import {
  COMPUTER_PROGRAMMATIC_DIR,
  COMPUTER_USER_DIR,
  computerProgrammaticRoot,
  createScoutComputerClient,
  defaultAgentCapabilityTokenPath,
  DRIVE_NOTE_MAX_CHARACTERS,
  normalizeDriveNoteLine,
  withAgentCapabilityToken,
  type ComputerAgentCall,
  type ComputerRuntimeAnswer,
  type ScoutComputerClient,
} from "./index.ts";

const LEASE = "drive_20261130_ab12cd34";
const TOKEN = "tok-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const METHODS = ["drive.begin", "drive.status", "drive.touch", "drive.release", "windows.order", "windows.list", "ui.inspect", "capture.ocr",
  "capture.screenshotAppWindow", "app.activate", "app.launch", "pointer.click", "pointer.scroll", "pointer.drag", "input.key", "input.text", "ui.press", "ui.setValue",
  "screen.open", "screen.close", "screen.status", "screen.snapshot", "screen.pip", "screen.place", "screen.share"];
const LEASED_HOST: ComputerRuntimeAnswer = { status: 200, body: { reachable: true, leased: true, methods: METHODS } };
const OLDER_HOST: ComputerRuntimeAnswer = { status: 200, body: { reachable: true, leased: false, methods: ["drive.begin", "drive.status", "drive.touch", "drive.release", "app.launch", "capture.screenshotAppWindow"] } };

type Route = (body: Record<string, unknown>) => ComputerRuntimeAnswer | null;

/** A client whose only two ways out are recorded: the runtime, and the one token-only read of the agent. */
function harness(options: { capabilities?: ComputerRuntimeAnswer | null; routes?: Record<string, Route>; agent?: ComputerAgentCall; browserProfiles?: Record<string, { pid: number; bundleId: string }> } = {}) {
  const runtime: Array<{ method: string; path: string; body?: unknown }> = [];
  const agent: string[] = [];
  const capabilities = "capabilities" in options ? options.capabilities : LEASED_HOST;
  const client = createScoutComputerClient({
    runtimeRequestImpl: async (method, path, body) => {
      runtime.push({ method, path, ...(body !== undefined ? { body } : {}) });
      if (path === "/capabilities") return capabilities ?? null;
      const route = options.routes?.[path];
      if (route) return route((body ?? {}) as Record<string, unknown>);
      if (path === "/drive/status") return { status: 200, body: { connected: true, state: "idle", leases: [] } };
      if (path === "/drive/begin") return { status: 200, body: { leaseId: LEASE, driveToken: TOKEN, consent: "active" } };
      return { status: 200, body: { status: "ok" } };
    },
    agentCallImpl: async (method, params, callOptions) => {
      agent.push(method);
      return options.agent ? options.agent(method, params, callOptions) : { ok: false, error: "not asked for in this test" };
    },
    browserProfileImpl: async (profile) => {
      const found = options.browserProfiles?.[profile];
      return found ? { profile, ...found } : null;
    },
  });
  /** What was sent beyond the two reads every gate may make. */
  const sent = () => runtime.filter((entry) => entry.path !== "/capabilities" && entry.path !== "/drive/status");
  return { client, runtime, agent, sent };
}

/** Every call that reads or acts on an app, or on an agent screen. */
function appCalls(client: ScoutComputerClient, lease: { leaseId?: string } = {}): Array<[string, () => Promise<{ ok: boolean; error?: string; data?: unknown }>]> {
  const target = { bundleId: "com.apple.Safari" };
  return [
    ["click", () => client.act({ kind: "click", x: 1, y: 2, ...lease })],
    ["scroll", () => client.act({ kind: "scroll", x: 1, y: 2, deltaY: 3, ...lease })],
    ["drag", () => client.act({ kind: "drag", x: 1, y: 2, toX: 3, toY: 4, ...lease })],
    ["type", () => client.act({ kind: "type", text: "hello", target, ...lease })],
    ["key", () => client.act({ kind: "key", key: "return", target, ...lease })],
    ["ax_press", () => client.act({ kind: "ax_press", title: "OK", target, ...lease })],
    ["ax_set", () => client.act({ kind: "ax_set", title: "Address", value: "x", target, ...lease })],
    ["ocr", () => client.act({ kind: "ocr", target, ...lease })],
    ["inspect", () => client.inspect({ ...target, ...lease })],
    ["windows of an app", () => client.listWindows({ ...target, ...lease })],
    ["screenshot of an app", () => client.screenshot({ ...target, ...lease })],
    ["screenshot of the screen", () => client.screenshot({ ...lease })],
    ["screenshot of a region", () => client.screenshot({ region: { x: 0, y: 0, width: 5, height: 5 }, ...lease })],
    ["focus", () => client.focus({ ...target, ...lease })],
    ["focus by title", () => client.focus({ ...target, title: "Inbox", ...lease })],
    ["launch", () => client.focus({ ...target, launch: true, ...lease })],
    ["layer open", () => client.layerOpen({ ...target, ...lease })],
    ["layer open by pid", () => client.layerOpen({ pid: 9, ...lease })],
    ["layer place", () => client.layerPlace({ apps: ["com.apple.Safari"], ...lease })],
    ["layer share", () => client.layerShare({ sharing: "watch", ...lease })],
    ["layer snapshot", () => client.layerSnapshot({ ...lease })],
    ["layer pip", () => client.layerPip({ ...lease })],
    ["layer close", () => client.layerClose({ ...lease })],
    ["drive note", () => client.driveNote({ line: "reading", ...lease })],
    ...(lease.leaseId ? [["drive release", () => client.driveRelease({ leaseId: lease.leaseId! })] as [string, () => Promise<{ ok: boolean; error?: string; data?: unknown }>]] : []),
  ];
}

describe("scout computer agent capability token", () => {
  test("places programmatic runtime state under ~/.openscout/computer and respects OPENSCOUT_HOME", () => {
    expect(COMPUTER_PROGRAMMATIC_DIR).toBe(".openscout/computer");
    expect(COMPUTER_USER_DIR).toBe("Library/Application Support/Scout Computer");
    expect(computerProgrammaticRoot({})).toBe(resolvePath(homedir(), ".openscout/computer"));
    expect(defaultAgentCapabilityTokenPath({})).toBe(
      resolvePath(homedir(), ".openscout/computer/runtime/agent/capability-token"),
    );
    expect(defaultAgentCapabilityTokenPath({ OPENSCOUT_HOME: "/tmp/custom-openscout" })).toBe(
      "/tmp/custom-openscout/computer/runtime/agent/capability-token",
    );
  });

  test("keeps a token and protocol version that the caller already set", () => {
    expect(withAgentCapabilityToken(
      { leaseId: "lease-1", authToken: "caller-token", protocolVersion: "3" },
      "file-token",
    )).toEqual({ leaseId: "lease-1", authToken: "caller-token", protocolVersion: "3" });
    expect(withAgentCapabilityToken({ leaseId: "lease-1" }, "file-token")).toEqual({
      leaseId: "lease-1",
      authToken: "file-token",
      protocolVersion: "2",
    });
    const params = { leaseId: "lease-1" };
    expect(withAgentCapabilityToken(params, undefined)).toBe(params);
  });
});

describe("scout computer without a lease", () => {
  test("every call that reads or acts on an app is refused with scoped_lease_required, and nothing is sent", async () => {
    // Whether the runtime answers or not: with the agent unreachable an act once ran unchecked.
    for (const capabilities of [LEASED_HOST, null, { status: 404, body: { error: "not_found" } }, { status: 503, body: { error: "host_agent_unavailable" } }]) {
      const h = harness({ capabilities });
      for (const [name, run] of appCalls(h.client)) {
        const receipt = await run();
        expect(receipt.ok, name).toBe(false);
        expect(receipt.data, name).toEqual({ code: "scoped_lease_required", via: "runtime", retryable: false });
        expect(receipt.error, name).toBe(
          "Scout Computer reads and acts on an app only under a scoped lease: begin one with drive begin, naming targets (app bundle ids, or agent-screen), and pass its leaseId. Nothing was run. (scoped_lease_required)",
        );
      }
      expect(await h.client.layerStatus()).toMatchObject({ active: false, handoff: { via: "runtime", code: "scoped_lease_required" } });
      // Only the capability read: no act, no capture, no window list, no agent call.
      expect(h.runtime.map((entry) => entry.path).filter((path) => path !== "/capabilities")).toEqual([]);
      expect(h.agent).toEqual([]);
    }
  });

  test("on a host whose Scout Computer serves no leases every such call is refused with host_agent_unsupported", async () => {
    for (const lease of [{}, { leaseId: LEASE }]) {
      const h = harness({ capabilities: OLDER_HOST });
      for (const [name, run] of appCalls(h.client, lease)) {
        const receipt = await run();
        expect(receipt.ok, name).toBe(false);
        expect(receipt.data, name).toEqual({ code: "host_agent_unsupported", via: "runtime", retryable: false });
        expect(receipt.error, name).toBe("This host's Scout Computer does not serve leases, so it cannot be used from here. Nothing was run. (host_agent_unsupported)");
      }
      expect(await h.client.layerStatus(lease)).toMatchObject({ active: false, handoff: { code: "host_agent_unsupported" } });
      expect(await h.client.listWindows()).toMatchObject({ ok: false, data: { code: "host_agent_unsupported" } });
      for (const begin of [await h.client.driveBegin({ task: "t" }), await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"] }),
        await h.client.driveBegin({ task: "t", targets: ["agent-screen"], joinScreen: "screen-9", joinRole: "watch" })]) {
        expect(begin).toMatchObject({ ok: false, action: "drive_begin", data: { code: "host_agent_unsupported" } });
        expect(begin.error).toContain("No lease was begun");
        expect(begin.leaseId).toBeUndefined();
      }
      expect(await h.client.driveStatus()).toEqual({ connected: false, state: "disconnected", leases: [] });
      expect(h.sent()).toEqual([]);
      expect(h.agent).toEqual([]);
    }
  });

  test("a lease id the runtime does not hold is refused with scoped_lease_required, whatever the agent says about it", async () => {
    const refusedFor = async (leases: unknown[] | null) => {
      const h = harness({ routes: { "/drive/status": () => leases ? { status: 200, body: { connected: true, state: "driving", leases } } : null } });
      const codes = new Set<unknown>();
      for (const [name, run] of appCalls(h.client, { leaseId: LEASE })) {
        const receipt = await run();
        expect(receipt.ok, name).toBe(false);
        expect(receipt.error, name).toContain("Nothing was run");
        codes.add((receipt.data as { code?: unknown }).code);
      }
      expect(h.sent()).toEqual([]);
      expect(h.agent).toEqual([]);
      return [...codes];
    };
    expect(await refusedFor([])).toEqual(["scoped_lease_required"]); // not listed
    // An active lease with no targets and no consent state: the kind that once ran without the runtime.
    expect(await refusedFor([{ leaseId: LEASE, status: "driving", mode: "attention", pointerControl: true, held: false }])).toEqual(["scoped_lease_required"]);
    expect(await refusedFor([{ leaseId: LEASE, status: "driving", held: false, targets: ["com.apple.Safari"], consent: "active" }])).toEqual(["scoped_lease_required"]);
    expect(await refusedFor([{ leaseId: LEASE, status: "released", held: false }])).toEqual(["scoped_lease_required"]);
    expect(await refusedFor(null)).toEqual(["lease_unverified"]); // the runtime did not say
  });

  test("drive begin needs targets and a host the runtime reaches", async () => {
    const h = harness();
    for (const begin of [await h.client.driveBegin({ task: "t" }), await h.client.driveBegin({ task: "t", targets: [] }), await h.client.driveBegin({ task: "t", tiers: ["act"], screen: "live" })]) {
      expect(begin).toMatchObject({ ok: false, action: "drive_begin", data: { code: "scoped_lease_required" } });
      expect(begin.error).toBe(
        "Every lease is scoped: pass targets, the app bundle ids the run may touch (such as com.apple.Safari), or agent-screen for the agent's own screen. No lease was begun. (scoped_lease_required)",
      );
    }
    expect(h.sent()).toEqual([]);
    // A refused begin leaves no lease in play.
    expect(await h.client.act({ kind: "click", x: 1, y: 2 })).toMatchObject({ ok: false, data: { code: "scoped_lease_required" } });

    for (const capabilities of [null, { status: 503, body: { error: "host_agent_unavailable" } }]) {
      const away = harness({ capabilities });
      const begin = await away.client.driveBegin({ task: "t", targets: ["com.apple.Safari"] });
      expect(begin).toMatchObject({ ok: false, data: { code: "host_agent_unavailable" } });
      expect(begin.error).toContain("No lease was begun");
      expect(await away.client.driveStatus()).toEqual({ connected: false, state: "disconnected", leases: [] });
      expect(away.sent()).toEqual([]);
    }

    const partial = harness({ capabilities: { status: 200, body: { reachable: true, leased: true, methods: ["windows.order"] } } });
    expect(await partial.client.driveBegin({ task: "t", targets: ["com.apple.Safari"] })).toMatchObject({ ok: false, data: { code: "host_agent_unsupported" } });
    expect(partial.sent()).toEqual([]);
  });
});

describe("scout computer window order and targets", () => {
  // What the agent lists: no app names, by design.
  const windows = [
    { windowId: 11, pid: 70, bundleId: "com.apple.finder", layer: 0 },
    { windowId: 12, pid: 90, bundleId: "com.apple.Safari", layer: 0 },
  ];

  test("the window order needs no lease and goes through the runtime; raise is refused", async () => {
    const h = harness({ routes: { "/windows/order": () => ({ status: 200, body: { status: "ok", windows } }) } });
    expect(await h.client.listWindows()).toMatchObject({ ok: true, action: "windows", data: { windows, via: "runtime" } });
    expect(h.sent()).toEqual([{ method: "POST", path: "/windows/order", body: {} }]);
    for (const raised of [await h.client.listWindows({ raise: true }), await h.client.listWindows({ bundleId: "com.apple.Safari", raise: true, leaseId: LEASE, driveToken: TOKEN })]) {
      expect(raised).toMatchObject({ ok: false, data: { code: "invalid_params" } });
      expect(raised.error).toContain("without raise");
    }
    expect(h.sent()).toHaveLength(1);

    const away = harness({ capabilities: null });
    expect(await away.client.listWindows()).toMatchObject({ ok: false, data: { code: "host_agent_unavailable" } });
    const without = harness({ capabilities: { status: 200, body: { reachable: true, leased: true, methods: ["drive.begin"] } } });
    expect(await without.client.listWindows()).toMatchObject({ ok: false, data: { code: "host_agent_unsupported" } });
    expect([...away.sent(), ...without.sent()]).toEqual([]);
  });

  test("a target is a bundle id, a pid, or both, sent as given", async () => {
    const h = harness();
    await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["read", "act"] });
    await h.client.inspect({ bundleId: "com.apple.Safari" });
    await h.client.inspect({ pid: 90 });
    await h.client.act({ kind: "key", key: "return", target: { bundleId: "com.apple.Safari", pid: 90 } });
    const lease = { leaseId: LEASE, driveToken: TOKEN };
    expect(h.sent().slice(1)).toEqual([
      { method: "POST", path: "/inspect", body: { bundleId: "com.apple.Safari", ...lease } },
      { method: "POST", path: "/inspect", body: { pid: 90, ...lease } },
      { method: "POST", path: "/key", body: { bundleId: "com.apple.Safari", pid: 90, key: "return", ...lease } },
    ]);
  });

  test("an app named by display name is refused by name, with or without a lease, and the window order is not read for it", async () => {
    for (const begin of [false, true]) {
      const h = harness({ routes: { "/windows/order": () => ({ status: 200, body: { status: "ok", windows } }) } });
      if (begin) await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["read", "act"] });
      const target = { app: "Safari" } as never;
      const both = { app: "Safari", bundleId: "com.apple.Safari" } as never;
      for (const receipt of [
        await h.client.inspect(target), await h.client.listWindows(target), await h.client.screenshot(target), await h.client.focus(target), await h.client.inspect(both),
        await h.client.act({ kind: "type", text: "x", target }), await h.client.act({ kind: "key", key: "return", target }), await h.client.act({ kind: "click", x: 1, y: 2, target: both }),
        await h.client.act({ kind: "ax_press", title: "Send", target }), await h.client.act({ kind: "ax_set", title: "To", value: "x", target }), await h.client.act({ kind: "ocr", target }),
      ]) {
        expect(receipt.ok).toBe(false);
        expect(receipt.data).toEqual({ code: "invalid_params", via: "runtime", retryable: false });
        expect(receipt.error).toBe(
          "app is not taken: an app is named by its bundle id, not its display name. Pass bundleId; scout computer windows with no target lists the bundle ids. Nothing was run. (invalid_params)",
        );
      }
      expect(h.runtime.map((entry) => entry.path).filter((path) => path !== "/capabilities")).toEqual(begin ? ["/drive/begin"] : []);
    }
  });

  test("ocr reads an app's window under the lease, and needs the app", async () => {
    const h = harness({ routes: { "/ocr": () => ({ status: 200, body: { status: "ok", text: "Inbox", blocks: [] } }) } });
    await h.client.driveBegin({ task: "t", targets: ["com.apple.mail"] });
    expect(await h.client.act({ kind: "ocr", target: { bundleId: "com.apple.mail" } })).toMatchObject({ ok: true, action: "ocr", leaseId: LEASE, data: { text: "Inbox", via: "runtime" } });
    expect(h.sent().at(-1)).toEqual({ method: "POST", path: "/ocr", body: { bundleId: "com.apple.mail", leaseId: LEASE, driveToken: TOKEN } });
    // An image file is not an app: the field is not read, and with no app the call is refused.
    const file = await h.client.act({ kind: "ocr", imagePath: "/tmp/x.png" } as never);
    expect(file).toMatchObject({ ok: false, data: { code: "invalid_params" } });
    expect(file.error).toContain("pass target");
    expect(h.sent().filter((entry) => entry.path === "/ocr")).toHaveLength(1);
  });
});

describe("scout computer agent screen by browser profile", () => {
  const browserProfiles = { "agent-browser": { pid: 5613, bundleId: "com.google.Chrome" } };

  test("a profile places its own browser process alone, by the app's bundle id and that pid", async () => {
    const h = harness({ browserProfiles });
    await h.client.driveBegin({ task: "t", targets: ["agent-screen", "com.google.Chrome"], tiers: ["read", "act"] });
    expect(await h.client.layerOpen({ profile: "agent-browser" })).toMatchObject({ ok: true });
    expect(await h.client.layerPlace({ profile: "agent-browser", apps: ["com.google.Chrome", "com.apple.Safari"] })).toMatchObject({ ok: true });
    const bodies = h.sent().filter((entry) => entry.path.startsWith("/screen/")).map((entry) => [entry.path, entry.body]);
    expect(bodies).toEqual([
      ["/screen/open", expect.objectContaining({ apps: ["com.google.Chrome"], pids: [5613] })],
      ["/screen/place", expect.objectContaining({ apps: ["com.google.Chrome", "com.apple.Safari"], pids: [5613] })],
    ]);
  });

  test("a profile with no running browser, or an empty one, is refused before the runtime is asked", async () => {
    const h = harness({ browserProfiles });
    await h.client.driveBegin({ task: "t", targets: ["agent-screen", "com.google.Chrome"], tiers: ["read", "act"] });
    const before = h.sent().length;
    const away = await h.client.layerPlace({ profile: "work" });
    expect(away).toMatchObject({ ok: false, data: { code: "invalid_params" } });
    expect(away.error).toContain("scua_browser_open with profile work");
    expect(await h.client.layerOpen({ profile: " " })).toMatchObject({ ok: false, data: { code: "invalid_params" } });
    expect(h.sent()).toHaveLength(before);
  });

  test("apps alone still send no pids", async () => {
    const h = harness({ browserProfiles });
    await h.client.driveBegin({ task: "t", targets: ["agent-screen", "com.apple.Safari"], tiers: ["read", "act"] });
    await h.client.layerPlace({ apps: ["com.apple.Safari"] });
    const place = h.sent().find((entry) => entry.path === "/screen/place");
    expect(place?.body).not.toHaveProperty("pids");
  });
});

describe("scout computer drive note", () => {
  function noteClient(touch: Route = (body) => ({ status: 200, body: { leaseId: LEASE, status: "driving", line: body.note } })) {
    const h = harness({ routes: { "/drive/touch": touch } });
    return { ...h, begin: () => h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"] }) };
  }

  test("sends the cleaned note under the lease through the runtime", async () => {
    const h = noteClient();
    await h.begin();
    const receipt = await h.client.driveNote({ line: "  Checking robots.txt  ", leaseId: LEASE });
    expect(h.sent().at(-1)).toEqual({ method: "POST", path: "/drive/touch", body: { note: "Checking robots.txt", leaseId: LEASE, driveToken: TOKEN } });
    expect(receipt).toMatchObject({ ok: true, action: "drive_note", leaseId: LEASE, data: { status: "driving", line: "Checking robots.txt" } });
    // Without a lease id the note goes to the last lease begun here.
    await h.client.driveNote({ line: "x".repeat(260) });
    expect(h.sent().at(-1)!.body).toEqual({ note: "x".repeat(DRIVE_NOTE_MAX_CHARACTERS), leaseId: LEASE, driveToken: TOKEN });
    await h.client.driveNote({ line: "Step one\r\n\tstep\u0000two\u001b[31m done\u007f" });
    expect((h.sent().at(-1)!.body as { note: string }).note).toBe("Step one step two [31m done");
  });

  test("rejects a note that is empty after cleaning without asking the runtime", async () => {
    const h = noteClient();
    await h.begin();
    const receipt = await h.client.driveNote({ line: " \n\u0007\t " });
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("non-empty line");
    expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin"]);
  });

  test("a refusal from the host is a failed receipt with the host's reason", async () => {
    const h = noteClient(() => ({ status: 403, body: { error: "note_refused", detail: "The host did not take the note." } }));
    await h.begin();
    expect(await h.client.driveNote({ line: "Clicking Save" })).toMatchObject({ ok: false, action: "drive_note", leaseId: LEASE, error: "The host did not take the note. (note_refused)" });
  });

  test("counts characters the way the agent does, so a trimmed note is never cut again", () => {
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
    const exact = normalizeDriveNoteLine(family.repeat(200));
    expect(exact).toEqual({ line: family.repeat(200), truncated: false });
    const over = normalizeDriveNoteLine(family.repeat(201));
    expect(over).toEqual({ line: family.repeat(200), truncated: true });
  });
});

describe("scout computer status", () => {
  const grants: ComputerAgentCall = async () =>
    ({ ok: true, result: { accessibility: "granted", screenRecording: "granted", bundleId: "example.scout.computer.agent", bundlePath: "/Applications/Example.app/agent", extra: "not shown" } });

  test("reads the runtime's capabilities and drive status, and the agent's own grants in one token-only read", async () => {
    const h = harness({
      agent: grants,
      routes: { "/drive/status": () => ({ status: 200, body: { connected: true, state: "driving", leases: [{ leaseId: "drive_done_00000001", status: "released" }, { leaseId: LEASE, status: "driving", held: true }] } }) },
    });
    expect(await h.client.status()).toEqual({
      source: "scout-computer",
      available: true,
      agentConnected: true,
      driveState: "driving",
      activeLeaseId: LEASE,
      permissions: { accessibility: "granted", screenRecording: "granted", notes: ["source=agent", "bundleId=example.scout.computer.agent", "bundlePath=/Applications/Example.app/agent"] },
    });
    expect(h.runtime).toEqual([{ method: "GET", path: "/capabilities" }, { method: "GET", path: "/drive/status" }]);
    // The read carries no lease and no params of the caller's: the token is added where the call is made.
    expect(h.agent).toEqual(["permissions.snapshot"]);
  });

  test("an agent that does not answer the permissions read leaves them out", async () => {
    for (const agent of [(async () => ({ ok: false, error: "timed out" })) as ComputerAgentCall, (async () => { throw new Error("socket"); }) as ComputerAgentCall]) {
      const status = await harness({ agent }).client.status();
      expect(status).toMatchObject({ available: true, agentConnected: true, driveState: "idle", activeLeaseId: null });
      expect(status.permissions).toBeUndefined();
    }
  });

  test("no runtime, or no Scout Computer behind it: not available, and the agent is not asked", async () => {
    for (const capabilities of [null, { status: 200, body: { reachable: false, leased: false, methods: [] } }]) {
      const h = harness({ capabilities, agent: grants });
      expect(await h.client.status()).toEqual({
        source: "scout-computer", available: false, agentConnected: false, driveState: "disconnected", activeLeaseId: null,
        reason: "The Scout runtime did not report a reachable Scout Computer on this host.",
      });
      expect(h.runtime).toEqual([{ method: "GET", path: "/capabilities" }]);
      expect(h.agent).toEqual([]);
    }
  });

  test("a Scout Computer that serves no leases is connected and not available, and says why", async () => {
    const h = harness({ capabilities: OLDER_HOST, agent: grants });
    const status = await h.client.status();
    expect(status).toMatchObject({ available: false, agentConnected: true, activeLeaseId: null, permissions: { accessibility: "granted" } });
    expect(status.reason).toContain("host_agent_unsupported");
    expect(status.driveState).toBeUndefined();
    expect(h.runtime.map((entry) => entry.path)).toEqual(["/capabilities"]);
  });
});
