import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { BrokerDeskStore } from "./broker-desk-store.js";
import { handleDeskRoute, type DeskHttpDeps } from "./broker-desk-http.js";
import { discoverDeskRoutines, parseDeskRoutineManifest } from "./desk-routines.js";
import { runInQuickJS } from "./task-callback-sandbox-engine.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function invokeDeskHttp(
  deps: DeskHttpDeps,
  path: string,
  options: { method?: string; body?: unknown; remote?: boolean; origin?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const method = options.method ?? "GET";
  const raw = options.body !== undefined ? JSON.stringify(options.body) : "";
  const stream = Readable.from(raw ? [Buffer.from(raw)] : []);
  const req = Object.assign(stream, {
    method,
    url: path,
    headers: {
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
    },
    transportContext: options.remote
      ? { transport: "remote" as const }
      : { transport: "local" as const },
  }) as unknown as RuntimeHttpRequestLike;

  let status = 0;
  let text = "";
  const res: RuntimeHttpResponseLike = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    setHeader() {},
    end(chunk?: string | Uint8Array) {
      if (typeof chunk === "string") text += chunk;
      else if (chunk) text += Buffer.from(chunk).toString("utf8");
    },
    write(chunk: string | Uint8Array) {
      if (typeof chunk === "string") text += chunk;
      else text += Buffer.from(chunk).toString("utf8");
      return true;
    },
  };

  const handled = await handleDeskRoute(req, res, new URL(path, "http://127.0.0.1:43110"), deps);
  expect(handled).toBe(true);
  return { status, body: JSON.parse(text || "{}") as Record<string, unknown> };
}

describe("BrokerDeskStore & Desk HTTP conduit", () => {
  test("publishes idempotent callouts, prunes expired ones, and persists across reloads", () => {
    const dir = makeTempDir("scout-desk-store-");
    let now = 1_700_000_000_000;
    const store = new BrokerDeskStore(dir, { now: () => now });

    const first = store.publishCallout({
      source: "morning-coach",
      text: "3 PRs shipped and queue is clear.",
      tone: "warm",
      ttlMs: 60_000,
      speak: true,
    });
    expect(first.id).toBe("morning-coach:callout");
    expect(first.expiresAt).toBe(now + 60_000);

    // Same source replaces the existing callout idempotently.
    now += 10_000;
    store.publishCallout({
      source: "morning-coach",
      text: "4 PRs shipped — good moment for coffee.",
      tone: "warm",
      ttlMs: 60_000,
    });
    expect(store.snapshot().callouts).toHaveLength(1);
    expect(store.snapshot().callouts[0]!.text).toContain("4 PRs shipped");

    // Persists to disk and reloads cleanly.
    const reloaded = new BrokerDeskStore(dir, { now: () => now });
    expect(reloaded.snapshot().callouts).toHaveLength(1);

    // Prunes automatically after TTL elapses.
    now += 61_000;
    expect(reloaded.snapshot().callouts).toHaveLength(0);
  });

  test("upserts and clears idempotent loose ends via HTTP and notifies on change", async () => {
    const dir = makeTempDir("scout-desk-http-");
    const store = new BrokerDeskStore(dir);
    const changes: Array<{ kind: string; key?: string }> = [];
    const deps: DeskHttpDeps = { store, onChanged: (change) => changes.push(change) };

    const created = await invokeDeskHttp(deps, "/v1/desk/loose-end", {
      method: "POST",
      body: {
        key: "github:org/repo#42",
        source: "github-watcher",
        title: "PR #42 waiting on review",
        subtitle: "checks green · 2h old",
        project: "scout",
        url: "https://github.com/org/repo/pull/42",
      },
    });
    expect(created.status).toBe(201);
    expect(changes).toHaveLength(1);

    const read = await invokeDeskHttp(deps, "/v1/desk");
    expect(read.status).toBe(200);
    expect((read.body.looseEnds as Array<{ key: string }>)[0]?.key).toBe("github:org/repo#42");

    const cleared = await invokeDeskHttp(deps, "/v1/desk/loose-end", {
      method: "POST",
      body: { key: "github:org/repo#42", clear: true },
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.removed).toBe(true);

    const afterClear = await invokeDeskHttp(deps, "/v1/desk");
    expect(afterClear.body.looseEnds).toEqual([]);

    // Rejects remote writes.
    const forbidden = await invokeDeskHttp(deps, "/v1/desk/callout", {
      method: "POST",
      remote: true,
      body: { text: "remote attempt" },
    });
    expect(forbidden.status).toBe(403);
  });

  test("parses Eve-aligned AGENT.md manifests and discovers local routines", () => {
    const dir = makeTempDir("scout-desk-routines-");
    const coachDir = join(dir, "morning-coach");
    mkdirSync(coachDir, { recursive: true });
    writeFileSync(join(coachDir, "AGENT.md"), `---
id: morning-coach
name: Desk Coach
version: 1
enabled: true
schedule:
  every: 10m
  quietHours: "22:00-07:30"
runtime:
  mode: script
sources:
  - scout.fleet
  - github.prs
desk:
  tone: warm
  speak: false
---

Stay quiet unless there is a genuinely helpful nudge.
`);
    writeFileSync(join(coachDir, "run.ts"), "export default async function () {}\n");

    const parsed = parseDeskRoutineManifest(`---
id: atc
name: Tower ATC
enabled: false
desk:
  tone: atc
  speak: true
---
Short crisp callouts only.
`, "fallback");
    expect(parsed.id).toBe("atc");
    expect(parsed.enabled).toBe(false);
    expect(parsed.desk).toEqual({ tone: "atc", speak: true });

    const discovered = discoverDeskRoutines(dir);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.manifest.id).toBe("morning-coach");
    expect(discovered[0]!.manifest.sources).toEqual(["scout.fleet", "github.prs"]);
    expect(discovered[0]!.manifest.schedule?.every).toBe("10m");
    expect(discovered[0]!.scriptPath).toBe(join(coachDir, "run.ts"));
  });

  test("QuickJS sandbox exposes nested scout.desk.callout and scout.desk.looseEnd", async () => {
    const calls: Array<{ name: string; arg: unknown }> = [];
    const run = await runInQuickJS({
      code: `export default async function ({ scout }) {
        await scout.desk.callout({ text: "Airspace clear", tone: "warm" });
        await scout.desk.looseEnd({ key: "k1", title: "Review PR #9" });
      }`,
      data: { runtime: { openPermissions: 0 } },
      scout: {
        "desk.callout": async (arg) => { calls.push({ name: "callout", arg }); return { ok: true }; },
        "desk.looseEnd": async (arg) => { calls.push({ name: "looseEnd", arg }); return { ok: true }; },
      },
    });
    expect(run.ok).toBe(true);
    expect(calls).toEqual([
      { name: "callout", arg: { text: "Airspace clear", tone: "warm" } },
      { name: "looseEnd", arg: { key: "k1", title: "Review PR #9" } },
    ]);
  });
});
