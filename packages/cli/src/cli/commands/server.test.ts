import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import type { WebProvenanceDeps, WebServerStatus } from "../../lib/host/web-provenance.ts";
import { createScoutCommandContext } from "../context.ts";
import {
  normalizeServerOpenPath,
  parseServerUseArgs,
  requestScoutWebControl,
  renderServerCommandHelp,
  renderWebServerStatus,
  renderWebServerUse,
  resolveBunExecutable,
  resolveScoutWebServerEntry,
  resolveServerBrowserUrl,
  runServerCommand,
  withLiveBrokerInternalUrl,
} from "./server.ts";

describe("server command helpers", () => {
  test("documents the open workflow", () => {
    expect(renderServerCommandHelp()).toContain("scout server open [options]");
    expect(renderServerCommandHelp()).toContain("scout server caddyfile [options]");
    expect(renderServerCommandHelp()).toContain("scout server edge [options]");
    expect(renderServerCommandHelp()).toContain("deprecated alias for `scout server open`");
    expect(renderServerCommandHelp()).toContain("--host <h>");
    expect(renderServerCommandHelp()).toContain("--local-name NAME");
    expect(renderServerCommandHelp()).toContain("--public-origin URL");
    expect(renderServerCommandHelp()).toContain("--http");
    expect(renderServerCommandHelp()).toContain("--https");
    expect(renderServerCommandHelp()).toContain("--both");
  });

  test("normalizes relative browser paths", () => {
    expect(normalizeServerOpenPath("agents/arc")).toBe("/agents/arc");
    expect(normalizeServerOpenPath("/agents/arc")).toBe("/agents/arc");
    expect(normalizeServerOpenPath("")).toBe("/");
  });

  test("rejects absolute URLs for browser paths", () => {
    expect(() => normalizeServerOpenPath("https://local.openscout.app")).toThrow(
      "--path must be a local path, not an absolute URL",
    );
  });

  test("opens the Scout portal URL by default", () => {
    expect(
      resolveServerBrowserUrl(
        { OPENSCOUT_WEB_ADVERTISED_HOST: "hudson-mini.local" },
        43120,
        "/agents",
      ),
    ).toBe("http://scout.local:43120/agents");
  });

  test("opens public origin when configured", () => {
    expect(
      resolveServerBrowserUrl(
        { OPENSCOUT_WEB_PUBLIC_ORIGIN: "https://scout.local/" },
        43120,
        "agents",
      ),
    ).toBe("https://scout.local/agents");
  });

  test("opens configured portal host", () => {
    expect(
      resolveServerBrowserUrl(
        { OPENSCOUT_WEB_PORTAL_HOST: "local.scout" },
        43120,
        "agents",
      ),
    ).toBe("http://local.scout:43120/agents");
  });

  test("resolves bun from explicit environment overrides", () => {
    const directory = mkdtempSync(join(tmpdir(), "scout-server-bun-"));
    const bunPath = join(directory, "bun");

    try {
      writeFileSync(bunPath, "#!/bin/sh\nexit 0\n");
      chmodSync(bunPath, 0o755);

      expect(resolveBunExecutable({ OPENSCOUT_BUN_BIN: bunPath })).toBe(bunPath);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  test("uses the broker as the only web server owner", async () => {
    const calls: Array<{ url: string; method: string | undefined }> = [];
    const status = await requestScoutWebControl("start", {
      brokerUrl: "http://127.0.0.1:43110",
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), method: init?.method });
        return new Response(JSON.stringify({
          ok: true,
          running: true,
          starting: false,
          managed: true,
          webUrl: "http://127.0.0.1:43120",
          port: 43120,
          pid: 2468,
          error: null,
        }), { headers: { "content-type": "application/json" } });
      },
    });

    expect(calls).toEqual([{ url: "http://127.0.0.1:43110/v1/web/start", method: "POST" }]);
    expect(status.webUrl).toBe("http://127.0.0.1:43120");
    expect(status.managed).toBe(true);
  });

  test("surfaces broker web lifecycle failures without spawning a local server", async () => {
    await expect(requestScoutWebControl("restart", {
      brokerUrl: "http://127.0.0.1:43110",
      fetchImpl: async () => new Response(JSON.stringify({
        ok: false,
        error: "Scout web is running outside broker management.",
      }), { status: 200, headers: { "content-type": "application/json" } }),
    })).rejects.toThrow("Scout web is running outside broker management.");
  });

  test("resolves live broker internal url from /v1/node without pulling /v1/snapshot", async () => {
    const originalFetch = globalThis.fetch;
    const originalSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;
    const originalBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
    const requested: string[] = [];
    process.env.OPENSCOUT_BROKER_URL = "https://broker.test:43110";
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(tmpdir(), `missing-scout-broker-${Date.now()}.sock`);
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requested.push(url.pathname);
      if (url.pathname === "/v1/node") {
        return new Response(JSON.stringify({
          id: "node-1",
          brokerUrl: "http://127.0.0.1:43110",
        }), { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    }) as typeof fetch;

    try {
      const resolved = await withLiveBrokerInternalUrl({});
      expect(resolved.OPENSCOUT_BROKER_INTERNAL_URL).toBe("http://127.0.0.1:43110");
      expect(requested).toEqual(["/v1/node"]);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
      else process.env.OPENSCOUT_BROKER_SOCKET_PATH = originalSocketPath;
      if (originalBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = originalBrokerUrl;
    }
  });
});


describe("server status and use", () => {
  const status: WebServerStatus = {
    state: "running", observedBy: "runtime", url: "http://127.0.0.1:43120", port: 43120, pid: 42, managed: true,
    provenance: "override", entry: "/work/ui/packages/web/server/index.ts", entryKind: "checkout",
    config: { path: "/state/legacy-app-services.json", entry: "/Applications/Scout.app/web.mjs", error: null },
    serviceDefinition: { path: "/agents/app.openscout.plist", state: "installed", entry: "/work/ui/packages/web/server/index.ts" },
    findings: [{ code: "web.provenance-conflict", facet: "web", verdict: "drift", message: "long", actions: [] }],
    next: null,
  };

  test("parses which server to use, and refuses anything else", () => {
    expect(parseServerUseArgs(["bundled"], "/here")).toEqual({ mode: "bundled", path: null, cwd: "/here", dryRun: false });
    expect(parseServerUseArgs(["--dry-run", "checkout", "--path=../ui", "--cwd", "sub"], "/here"))
      .toEqual({ mode: "checkout", path: "../ui", cwd: "/here/sub", dryRun: true });
    expect(() => parseServerUseArgs([], "/here")).toThrow("missing which web server to use");
    expect(() => parseServerUseArgs(["external"], "/here")).toThrow("cannot use external");
    expect(() => parseServerUseArgs(["bundled", "checkout"], "/here")).toThrow("cannot use bundled checkout");
    expect(() => parseServerUseArgs(["bundled", "--path"], "/here")).toThrow("--path requires a value");
    expect(() => parseServerUseArgs(["bundled", "--force"], "/here")).toThrow("unknown option: --force");
  });

  test("help documents both, and asking for it inspects nothing", async () => {
    const lines: string[] = [];
    const context = createScoutCommandContext({ stdout: (line) => lines.push(line) });
    const refuse = (): WebProvenanceDeps => { throw new Error("inspected"); };
    await runServerCommand(context, ["status", "--help"], refuse);
    await runServerCommand(context, ["use", "bundled", "--help"], refuse);
    expect(lines).toEqual([renderServerCommandHelp(), renderServerCommandHelp()]);
    expect(lines[0]).toContain("scout server status [--json]");
    expect(lines[0]).toContain("scout server use <bundled|checkout> [--path <path>] [--cwd <dir>] [--dry-run] [--json]");
    await expect(runServerCommand(context, ["status", "now"], refuse)).rejects.toThrow("unexpected arguments for server status: now");
  });

  test("status names the source, the override and how to settle a conflict", () => {
    const text = renderWebServerStatus(status);
    expect(text).toStartWith("Scout web is running (pid 42, broker-managed).\nurl       http://127.0.0.1:43120\nsource    override (checkout)");
    expect(text).toContain("override  /agents/app.openscout.plist: OPENSCOUT_WEB_SERVER_ENTRY=/work/ui/packages/web/server/index.ts");
    expect(text).toContain("`scout server use bundled` or `scout server use checkout --path <dir>`");
    expect(renderWebServerStatus({ ...status, state: "stopped", managed: null, pid: null, provenance: null, entry: null }))
      .toStartWith("Scout web is stopped (the runtime did not answer).");
  });

  test("a dry run says nothing was written and shows each change", () => {
    const text = renderWebServerUse({
      mode: "bundled", dryRun: true, changed: true,
      before: { provenance: "override", entry: "/old.ts" }, after: { provenance: "bundled", entry: "/new.mjs" },
      config: { path: "/state/legacy-app-services.json", changed: true, before: null, after: "/new.mjs" },
      serviceDefinition: { path: "/agents/app.openscout.plist", variable: "OPENSCOUT_WEB_SERVER_ENTRY", before: "/old.ts", after: null },
      next: { command: "scout service restart", reason: "Because." },
    });
    expect(text).toContain("Nothing was written.");
    expect(text).toContain("before    override /old.ts\nafter     bundled /new.mjs");
    expect(text).toContain("web.entry (unset) -> /new.mjs");
    expect(text).toContain("OPENSCOUT_WEB_SERVER_ENTRY=/old.ts -> removed");
    expect(text).toContain("next      scout service restart");
  });
});

test("web startup requires the apps' explicit server entry and refuses stale fallback", () => {
  const root = mkdtempSync(join(tmpdir(), "scout-app-web-"));
  const before = process.env.OPENSCOUT_WEB_SERVER_ENTRY;
  try {
    process.env.OPENSCOUT_WEB_SERVER_ENTRY = "";
    expect(() => resolveScoutWebServerEntry()).toThrow("supplied by the Scout apps");
    const entry = join(root, "selected.mjs");
    writeFileSync(entry, "export {};", {mode: 0o600});
    process.env.OPENSCOUT_WEB_SERVER_ENTRY = entry;
    expect(resolveScoutWebServerEntry()).toBe(entry);
    process.env.OPENSCOUT_WEB_SERVER_ENTRY = join(root, "missing.mjs");
    expect(() => resolveScoutWebServerEntry()).toThrow("Configured web entry is unavailable");
  } finally {
    if (before === undefined) delete process.env.OPENSCOUT_WEB_SERVER_ENTRY;
    else process.env.OPENSCOUT_WEB_SERVER_ENTRY = before;
    rmSync(root, {recursive: true, force: true});
  }
});
