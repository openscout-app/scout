import { describe, expect, test } from "bun:test";
import type { BrowserActionRequest, BrowserAdapterHealth, BrowserReceipt } from "@openscout/protocol";
import { BrowserRouter, createComputerBrowserSupervision, type BrowserAdapter, type ScoutComputerClient } from "@openscout/runtime";
import { createScoutCommandContext, type ScoutCommandContext } from "../context.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeBrowser, prepareStore } from "../../lib/browser-setup.ts";
import { companionFolder, runBrowserCommand } from "./browser.ts";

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

function stubAdapter(id: BrowserAdapter["id"], available: boolean, mode: BrowserAdapterHealth["mode"] = "companion"): BrowserAdapter {
  return {
    id,
    async health() {
      return { id, available, mode };
    },
    async execute(request: BrowserActionRequest): Promise<BrowserReceipt> {
      return {
        ok: true,
        action: request.action,
        adapter: id,
        mode,
        url: request.url,
        controlAvailable: true,
        data: request.action === "profiles" ? { profiles: [{ name: "work", source: "action" }] } : undefined,
        at: 1000,
      };
    },
  };
}

describe("scout browser CLI", () => {
  test("setup reports each step, says what to do next, and fails only when not a dry run", async () => {
    const router = new BrowserRouter([]);
    const seen: Array<{ dryRun: boolean; profile?: string }> = [];
    const notPaired = (dryRun: boolean) => ({
      ok: false,
      dryRun,
      profileDirectory: "Scout",
      steps: [
        { id: "chrome" as const, status: "ok" as const, detail: "Google Chrome" },
        { id: "profile" as const, status: "ok" as const, detail: "Chrome profile 'Scout' (Scout)" },
        { id: "bridge" as const, status: "ok" as const, detail: "Bridge answering on 127.0.0.1:4321." },
        { id: "extension" as const, status: "missing" as const, detail: "not connected", next: "load the extension in the Scout profile" },
      ],
      next: "load the extension in the Scout profile",
    });
    const run = async (options: { dryRun: boolean; profile?: string }) => { seen.push(options); return notPaired(options.dryRun); };

    const dry = makeContext("plain");
    const previousExitCode = process.exitCode;
    try {
      await runBrowserCommand(dry.context, ["setup", "--dry-run"], router, run);
      expect(process.exitCode ?? 0).toBe(previousExitCode ?? 0);
      const text = dry.lines.join("\n");
      expect(text).toContain("Dry run: Chrome profile 'Scout' is unavailable");
      expect(text).toContain("Companion bridge");
      expect(text).toContain("Next: load the extension in the Scout profile");

      const real = makeContext("json");
      await runBrowserCommand(real.context, ["setup", "--profile", "Scout-work", "--json"], router, run);
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(real.lines[0]!)).toMatchObject({ ok: false, dryRun: false });
      expect(seen).toEqual([{ dryRun: true, profile: undefined }, { dryRun: false, profile: "Scout-work" }]);
      await runBrowserCommand(dry.context, ["setup", "--repair", "--dry-run"], router, run);
      expect(seen.at(-1)).toMatchObject({ dryRun: true, repair: true });
      await expect(runBrowserCommand(dry.context, ["open", "--repair"], router, run)).rejects.toThrow("--repair");
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }
  });

  test("setup separates a connection outage from an approval request", async () => {
    const { context, lines } = makeContext("plain");
    const router = new BrowserRouter([stubAdapter("scout-desktop", true, "managed")]);
    await runBrowserCommand(context, ["setup", "--dry-run"], router, async () => ({
      ok: false, dryRun: true, profileDirectory: "Scout", lastScoutHelloAt: 123,
      steps: [{ id: "extension", status: "disconnected", detail: "Waiting for Chrome." }],
      next: "Open the existing Scout profile.",
    }));
    const text = lines.join("\n");
    expect(text).toContain("Chrome profile 'Scout' is disconnected");
    expect(text).toContain("Next: Open the existing Scout profile.");
    expect(text).not.toContain("Needs approval");
  });

  test("only a permitted foreground open can wake a profile, and the request runs once", async () => {
    const adapter = stubAdapter("scout-companion", true, "regular");
    const steps: string[] = [];
    const execute = adapter.execute.bind(adapter);
    adapter.execute = async (request) => {
      steps.push(request.action);
      return execute(request);
    };
    const router = new BrowserRouter([adapter]);
    const open = { action: "open", url: "https://example.com", mode: "regular", driverId: "test",
      adapter: "scout-companion" } as const;
    const run = (request: BrowserActionRequest) => executeBrowser(router, request, async options => {
      steps.push(options.resume ?? "skip");
      return { ok: true, dryRun: options.dryRun, profileDirectory: "Scout", steps: [] };
    });
    await run(open);
    await run({ ...open, background: true });
    await run({ ...open, profileScope: "personal", profile: "Personal", allowPersonalProfile: true });
    await run({ ...open, action: "tabs", url: undefined });
    expect(steps).toEqual(["wake", "open", "wait", "open", "skip", "open", "skip", "tabs"]);
    steps.length = 0;
    const denied = await run({ ...open, policy: { allowOrigins: ["https://allowed.example"] } });
    expect(denied.ok).toBe(false);
    expect(steps).toEqual(["skip"]);
    const invalid = await run({ ...open, tabId: " " });
    expect(invalid.ok).toBe(false);
    expect(steps).not.toContain("wake");
  });

  test("a previously paired open cannot fall through to native Chrome when the worker drops", async () => {
    const native = stubAdapter("scout-native", true, "regular");
    const companion = stubAdapter("scout-companion", false, "regular");
    const calls: string[] = [];
    for (const adapter of [native, companion]) {
      const execute = adapter.execute.bind(adapter);
      adapter.execute = async request => {
        calls.push(adapter.id + "/" + request.mode);
        return { ...await execute(request), ok: false, controlAvailable: false, data: { code: "companion_not_connected" } };
      };
    }
    const router = new BrowserRouter([native, companion]);
    for (const background of [false, true]) {
      for (const connectedAtSetup of [false, true]) {
        const receipt = await executeBrowser(router,
          { action: "open", url: "https://example.com", driverId: "test", background,
            mode: process.platform === "darwin" && !background ? undefined : "regular" },
          async () => ({ ok: connectedAtSetup, dryRun: false, profileDirectory: "Profile 7", lastScoutHelloAt: 123, steps: [] }));
        expect(receipt.ok).toBe(false);
        expect(receipt.adapter).toBe("scout-companion");
      }
    }
    expect(calls).toEqual(Array(4).fill("scout-companion/regular"));
  });

  test("prints adapter health for status", async () => {
    const router = new BrowserRouter([
      stubAdapter("scout-companion", true, "companion"),
      stubAdapter("browser-use", false, "managed"),
    ]);
    const { context, lines } = makeContext("json");
    await runBrowserCommand(context, ["status", "--json"], router);
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0]!) as { adapters: BrowserAdapterHealth[] };
    expect(payload.adapters.map((a) => a.id)).toEqual(["scout-companion", "browser-use"]);
  });

  test("status leads with ready adapters instead of optional Chrome Scout profile setup", async () => {
    const router = new BrowserRouter([
      stubAdapter("scout-desktop", true, "managed"),
      stubAdapter("scout-safari", true, "managed"),
      stubAdapter("scout-native", false, "regular"),
    ]);
    const notPaired = async () => ({
      ok: false,
      dryRun: true,
      profileDirectory: "Scout",
      steps: [
        { id: "access" as const, status: "failed" as const, detail: "macOS TCC denied Chrome User Data access." },
        { id: "bridge" as const, status: "ok" as const, detail: "Bridge answering at http://127.0.0.1:4321." },
        { id: "extension" as const, status: "missing" as const, detail: "No Chrome Companion connected for Scout.", next: "Confirm the dedicated Scout profile." },
      ],
      next: "Confirm the dedicated Scout profile.",
    });

    const plain = makeContext("plain");
    await runBrowserCommand(plain.context, ["status"], router, notPaired);
    const text = plain.lines.join("\n");
    expect(text).toContain("Browser ready: scout-desktop (also available: scout-safari)");
    expect(text).not.toContain("Dry run: Chrome profile 'Scout' is not set up yet");
    expect(text).not.toContain("Needs approval:");
    expect(text).toContain("Ready now with adapter 'scout-desktop'");

    const json = makeContext("json");
    await runBrowserCommand(json.context, ["status", "--json"], router, notPaired);
    const parsed = JSON.parse(json.lines[0]!) as {
      readiness: { ready: boolean; recommendedAdapter: string | null; readyAdapters: string[]; needsApproval: string[]; optionalSetup: string[] };
    };
    expect(parsed.readiness).toMatchObject({
      ready: true,
      recommendedAdapter: "scout-desktop",
      readyAdapters: ["scout-desktop", "scout-safari"],
      needsApproval: [],
    });
    expect(parsed.readiness.optionalSetup.length).toBeGreaterThan(0);
  });

  test("routes open through the router and enforces origin allow-lists", async () => {
    const router = new BrowserRouter([stubAdapter("scout-companion", true, "companion")]);
    const okRun = makeContext("plain");
    await runBrowserCommand(okRun.context, ["open", "https://example.com", "--allow-origin", "https://example.com"], router);
    expect(okRun.lines[0]).toContain("open: ok (scout-companion · https://example.com)");

    const blockedRun = makeContext("plain");
    await expect(
      runBrowserCommand(blockedRun.context, ["open", "https://other.example", "--allow-origin", "https://example.com"], router),
    ).rejects.toThrow("Origin not permitted");
  });

  test("lists profiles via scout-native", async () => {
    const router = new BrowserRouter([stubAdapter("scout-native", true, "managed")]);
    const { context, lines } = makeContext("plain");
    await runBrowserCommand(context, ["profiles"], router);
    expect(lines[0]).toContain("work (managed, action)");
  });

  test("--direct maps to screen='live' and rejects conflicting --screen agent", async () => {
    const seen: BrowserActionRequest[] = [];
    const recordingAdapter: BrowserAdapter = {
      id: "scout-native",
      async health() { return { id: "scout-native", available: true, mode: "managed" }; },
      async execute(request) {
        seen.push(request);
        return { ok: true, action: request.action, adapter: "scout-native", mode: "managed", url: request.url, controlAvailable: true, at: 1000 };
      },
    };
    const router = new BrowserRouter([recordingAdapter]);
    const okRun = makeContext("plain");
    await runBrowserCommand(okRun.context, ["open", "https://example.com", "--direct", "--mode", "managed"], router);
    expect(seen[0]?.screen).toBe("live");

    const badRun = makeContext("plain");
    await expect(
      runBrowserCommand(badRun.context, ["open", "https://example.com", "--direct", "--screen", "agent"], router),
    ).rejects.toThrow("--direct cannot be combined with --screen agent");
  });

  test("an agent screen that is not available is a failure when required, and a stated direct run by default", async () => {
    const adapter = stubAdapter("scout-native", true, "managed");
    let ran = 0;
    const counting: BrowserAdapter = { ...adapter, execute: (request) => { ran += 1; return adapter.execute(request); } };
    const router = (code: string, error: string) => new BrowserRouter([counting], {
      supervision: createComputerBrowserSupervision({ client: { browserLeaseAcquire: async () => ({ ok: false, code, error }) } as unknown as ScoutComputerClient }),
    });
    const open = ["open", "https://example.com", "--mode", "managed"];

    const offline = makeContext("plain");
    await runBrowserCommand(offline.context, open, router("host_agent_unavailable", "Scout Computer is not running."));
    expect(offline.lines.join("\n")).toContain("The browser ran directly, not on the agent screen.");
    expect(ran).toBe(1);

    await expect(runBrowserCommand(makeContext("plain").context, [...open, "--screen", "agent"], router("host_agent_unavailable", "Scout Computer is not running.")))
      .rejects.toThrow("Scout Computer is not running. The browser action was not run.");
    await expect(runBrowserCommand(makeContext("plain").context, open, router("consent_denied", "The operator refused this lease.")))
      .rejects.toThrow("The operator refused this lease. The browser action was not run.");
    expect(ran).toBe(1);
  });

  test("passes --profile-scope and --allow-personal-profile and formats scout-scoped vs personal profiles", async () => {
    const seen: BrowserActionRequest[] = [];
    const adapter: BrowserAdapter = {
      id: "scout-native",
      async health() { return { id: "scout-native", available: true, mode: "regular" }; },
      async execute(request) {
        seen.push(request);
        if (request.action === "profiles") {
          return {
            ok: true,
            action: "profiles",
            adapter: "scout-native",
            mode: "regular",
            controlAvailable: true,
            data: {
              profiles: [
                { name: "Scout", source: "chrome", mode: "regular", profileScope: "scout-scoped", directory: "Scout" },
                { name: "Personal", source: "chrome", mode: "regular", profileScope: "personal", directory: "Default" },
              ],
            },
            at: 1000,
          };
        }
        return { ok: true, action: request.action, adapter: "scout-native", mode: "regular", url: request.url, controlAvailable: false, at: 1000 };
      },
    };
    const router = new BrowserRouter([adapter]);

    const profilesRun = makeContext("plain");
    await runBrowserCommand(profilesRun.context, ["profiles"], router);
    expect(profilesRun.lines[0]).toContain("Scout (regular, scout-scoped, chrome)\nPersonal (regular, personal, chrome, dir=Default)");

    const openRun = makeContext("plain");
    await runBrowserCommand(
      openRun.context,
      ["open", "https://example.com", "--mode", "regular", "--profile", "Personal", "--profile-scope", "personal", "--allow-personal-profile"],
      router,
    );
    expect(seen[1]).toMatchObject({
      mode: "regular",
      profile: "Personal",
      profileScope: "personal",
      allowPersonalProfile: true,
    });

    // B2: switch-shaped --url argument is rejected before reaching the router
    const switchUrlRun = makeContext("plain");
    await expect(
      runBrowserCommand(switchUrlRun.context, ["open", "--url=--user-data-dir=/foreign"], router),
    ).rejects.toThrow("must not start with '-'");

    // Bonus hygiene: --json mode sets non-zero exit code on failed receipts
    const prevExit = process.exitCode;
    process.exitCode = 0;
    try {
      const jsonFailRun = makeContext("json");
      await runBrowserCommand(
        jsonFailRun.context,
        ["close", "--mode", "regular", "--scope", "browser", "--json"],
        router,
      );
      expect(JSON.parse(jsonFailRun.lines[0]!).ok).toBe(false);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prevExit ?? 0;
    }

    // Round 3 B7: CLI rejects empty and whitespace --tab values before dispatch
    const blankTabEq = makeContext();
    await expect(
      runBrowserCommand(blankTabEq.context, ["close", "--tab="], router),
    ).rejects.toThrow("Invalid tabId");
    const blankTabArg = makeContext();
    await expect(
      runBrowserCommand(blankTabArg.context, ["close", "--tab", "   "], router),
    ).rejects.toThrow("Invalid tabId");
  });
});

test("setup fetches once on a cold cache, preferring packaged files then explicit overrides", async () => {
  const cli = mkdtempSync(join(tmpdir(), "scout-cli-"));
  const output = join(cli, "cache");
  let downloads = 0;
  const options = { cli, output, override: "", download: async (_repo: string, source: string) => {
    downloads++;
    mkdirSync(join(source, "src"));
    for (const name of ["manifest.json", "setup.html", "bridge.html"]) writeFileSync(join(source, name), "{}");
    for (const name of ["service-worker", "setup-page", "bridge-page", "messages", "page-actions"]) {
      writeFileSync(join(source, "src", name + ".ts"), "export const ready = true;");
    }
  } };
  try {
    expect(await companionFolder(true, undefined, options)).toBeUndefined();
    expect(downloads).toBe(0);
    expect(await companionFolder(false, undefined, options)).toBe(output);
    expect(await companionFolder(false, undefined, options)).toBe(output);
    expect(downloads).toBe(1);
    const packaged = join(cli, "browser-companion");
    await companionFolder(false, undefined, { ...options, output: packaged });
    expect(await companionFolder(true, undefined, options)).toBe(packaged);
    expect(await companionFolder(true, undefined, { ...options, override: output })).toBe(output);
  } finally { rmSync(cli, { recursive: true, force: true }); }
});

test("setup identifies outdated sources and includes the bundler cause", async () => {
  const cli = mkdtempSync(join(tmpdir(), "scout-cli-"));
  const options = { cli, override: cli, output: join(cli, "cache") };
  try {
    mkdirSync(join(cli, "src"));
    writeFileSync(join(cli, "src/service-worker.ts"), 'import "./missing-module.ts";');
    await expect(companionFolder(false, undefined, options)).rejects.toThrow(/setup.html.*setup-page.ts/);
    for (const file of ["manifest.json", "setup.html", "bridge.html", "src/setup-page.ts", "src/bridge-page.ts", "src/messages.ts", "src/page-actions.ts"]) {
      writeFileSync(join(cli, file), "{}");
    }
    await expect(companionFolder(false, undefined, options)).rejects.toThrow(/missing-module.ts/);
  } finally { rmSync(cli, { recursive: true, force: true }); }
});

test("Web Store registration is opt-in, non-destructive and dry-run safe", async () => {
  const home = mkdtempSync(join(tmpdir(), "scout-store-"));
  const id = "abcd".repeat(8);
  try {
    await expect(prepareStore("../bad", false, home)).rejects.toThrow("Invalid");
    await expect(prepareStore(id, true, home)).rejects.toThrow("not requested");
    expect((await prepareStore(id, false, home)).fixed).toContain("Registered");
    expect((await prepareStore(id, false, home)).fixed).toBeUndefined();
    const file = join(home, "Library/Application Support/Google/Chrome/External Extensions", id + ".json");
    writeFileSync(file, "{}");
    await expect(prepareStore(id, false, home)).rejects.toThrow("Conflicting");
    expect(await Bun.file(file).text()).toBe("{}");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
