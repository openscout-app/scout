import { required } from "../errors.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeputyLedger } from "@openscout/runtime/storage";
import { parseScoutArgv } from "../argv.ts";
import { createScoutCommandContext } from "../context.ts";
import { findScoutCommandRegistration } from "../registry.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { loadScoutCommandHandler } from "./index.ts";
import { runDeputyCommand } from "./deputy.ts";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "deputy-cli-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function run(...argv: string[]) {
  const { args, outputMode } = parseScoutArgv(["deputy", ...argv]);
  const lines: string[] = [];
  await runDeputyCommand(createScoutCommandContext({
    env: { OPENSCOUT_HOME: home, OPENSCOUT_BROKER_URL: "http://127.0.0.1:1", OPENSCOUT_BROKER_SOCKET_PATH: join(home, "r.sock") },
    outputMode, stdout: line => lines.push(line),
  }), args);
  return lines.join("\n");
}

const rule = { id: "brief", effect: "post_brief", scope: "team:1", authoredBy: "operator", dryRunOnly: false };
const preview = ["preview", "--scope", rule.scope, "--effect", rule.effect];

test("deputy is discoverable, lazy and exempt from runtime maintenance", async () => {
  expect(await loadScoutCommandHandler("deputy")).toBe(runDeputyCommand);
  const grammar = required(findScoutCommandRegistration("deputy")?.grammar, "deputy grammar");
  const help = await run("--help");
  for (const name of ["leases", "preview", "ledger", "ack"]) {
    expect(required(grammar.subcommands, "grammar.subcommands")[name]).toBeDefined();
    expect(help).toContain(`scout deputy ${name}`);
    expect(shouldEnsureBrokerUptodateForCommand("deputy", [name])).toBe(false);
  }
  expect(help).not.toMatch(/\b(broker|spine|swarm|pilot|mac)\b/i);
});

test("preview is always a dry run, including explicit opt-in and declared operator-only effects", async () => {
  expect(JSON.parse(await run(...preview, "--json")).verdict).toBe("deny_no_rule");
  const policy = JSON.stringify({ version: 1, rules: [{ ...rule, createdAt: Date.now() }] });
  const path = join(home, "deputy.json");
  writeFileSync(path, policy);
  expect(JSON.parse(await run(...preview, "--effects=post.brief", "--json"))).toMatchObject({
    verdict: "dry_run_allow", matchedRuleId: "brief", requiresOperator: true,
  });
  expect(await run(...preview, "--effects", "post.brief, git_push")).toContain("deny_operator_only");
  expect(readFileSync(path, "utf8")).toBe(policy);
  expect(readdirSync(home)).toEqual(["deputy.json"]);
});

test("leases distinguishes an empty home, active, expired and invalid leases without writing", async () => {
  expect(await run("leases")).toContain("No deputy leases");
  expect(readdirSync(home)).toEqual([]);
  const future = Date.now() + 60_000;
  writeFileSync(join(home, "deputy.json"), JSON.stringify({ version: 1, rules: [
    { ...rule, createdAt: Date.now() }, { ...rule, id: "old", scope: "team:2", createdAt: 1 }, null,
    { ...rule, id: "later", scope: "team:3", createdAt: future },
    { ...rule, id: "bad", scope: "team:4", createdAt: 1, ["extra\nline"]: true },
  ] }));
  expect(JSON.parse(await run("leases", "--json"))).toMatchObject({
    leases: [{ id: "brief", expired: false, tier: 0, dryRunOnly: false, fireCount: 0, undoCount: 0 },
      { id: "old", expired: true, remainingMs: 0 }, { id: "later", pending: true }],
    invalid: [{ index: 2 }, { index: 4 }],
  });
  const text = await run("leases");
  expect(text).toContain(`pending startsAt=${new Date(future).toISOString()}`);
  expect(text.split("\n")).toHaveLength(5);
  for (const field of ["active", "expired", "remaining", "expiresAt=", "Skipped invalid rules[2]"]) expect(text).toContain(field);
  expect(readdirSync(home)).toEqual(["deputy.json"]);
});

test("invalid arguments never reach the ledger or create policy", async () => {
  for (const args of [
    ["grant"], ["leases", "--edit"], ["preview", "--effect", "post_brief"], [...preview, "--now=1"],
    [...preview, "--effects=a,,b"], [...preview, "--effects=git_push", "--effects=post.brief"],
    ["ledger", "--kind", "other"], ["ledger", "--limit=0"], ["ledger", "--limit=2x"], ["ledger", "--limit=1001"],
    ["ack"], ["ack", "one", "two"], ["ack", ".."], ["ack", "id", "--by=other"], ["ack", "id", "--note", " "],
  ]) await expect(run(...args)).rejects.toThrow(/deputy|option|argument|--/i);
  expect(readdirSync(home)).toEqual([]);
});

test("ack rejects terminal controls before sending a review, even in JSON mode", async () => {
  for (const note of ["\x00", "\x1b[31m", "\u009b2J", "ok\n"]) {
    await expect(run("ack", "dwy-1", "--note", note, "--json")).rejects.toThrow("printable characters");
  }
});

test("help flags can be literal option values or an id after --", async () => {
  const requests: string[] = [];
  const server = Bun.serve({ unix: join(home, "r.sock"), async fetch(request) {
    requests.push(new URL(request.url).pathname, await request.text());
    return Response.json({ error: "unauthorized" }, { status: 401 });
  } });
  try {
    expect(await run("ack", "--help")).toContain("Usage:");
    await expect(run("ack", "dwy-1", "--note", "--help")).rejects.toThrow("operator access");
    await expect(run("ack", "--", "-h")).rejects.toThrow("operator access");
    expect(requests).toEqual(["/v1/deputy/ledger/dwy-1/ack", '{"note":"--help"}', "/v1/deputy/ledger/-h/ack", "{}"]);
    expect(await run("preview", "--effect", "-h", "--scope", "--help")).toContain("deny_no_rule");
    await expect(run("ledger", "--limit", "--help")).rejects.toThrow("--limit must");
  } finally { server.stop(true); }
});

test("ledger rejects malformed and remote URLs with a local runtime diagnostic", async () => {
  for (const url of ["not a URL", "https://example.test"]) {
    const context = createScoutCommandContext({ env: { OPENSCOUT_BROKER_URL: url } });
    await expect(runDeputyCommand(context, ["ledger"])).rejects.toThrow("The deputy ledger requires a local runtime.");
  }
});

test("ledger passes filters and ack sends only the note to the operator-gated runtime", async () => {
  const ledger = new DeputyLedger({ path: join(home, "ledger.jsonl"), now: () => 1234 });
  const entry = ledger.record({ id: "dwy-a/b", kind: "default_action", actorId: "lead", subjectId: "inv-1",
    decision: "continue", rationale: "The answer window closed.", reversible: false });
  const calls: string[] = [];
  const server = Bun.serve({ unix: join(home, "r.sock"), async fetch(request) {
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.pathname}${url.search}`);
    if (request.method === "GET") return Response.json({ entries: ledger.list({ unreviewed: true }) });
    if (url.pathname.endsWith("/refused/ack")) return Response.json({ error: "operator_attribution_required" }, { status: 403 });
    const body = await request.json() as { note?: string };
    calls.push(JSON.stringify(body));
    return Response.json({ ok: true, entry: ledger.ack(entry.id, "operator", body.note) });
  } });
  try {
    expect(JSON.parse(await run("ledger", "--kind=default_action", "--unreviewed", "--limit", "1", "--json"))).toEqual({ entries: [entry] });
    await expect(run("ack", "refused")).rejects.toThrow("operator access");
    expect(ledger.get(entry.id)?.reviewedAt).toBeUndefined();
    expect(JSON.parse(await run("ack", entry.id, "--note", "Checked", "--json"))).toMatchObject({
      ok: true, entry: { id: entry.id, reviewedAt: 1234, reviewedBy: "operator", reviewNote: "Checked" },
    });
    expect(await run("ack", entry.id)).toContain("reviewed by operator");
    expect(await run("ledger", "--unreviewed")).toContain("No matching");
    expect(calls).toEqual([
      "GET /v1/deputy/ledger?kind=default_action&unreviewed=true&limit=1", "POST /v1/deputy/ledger/refused/ack",
      "POST /v1/deputy/ledger/dwy-a%2Fb/ack", '{"note":"Checked"}',
      "POST /v1/deputy/ledger/dwy-a%2Fb/ack", "{}", "GET /v1/deputy/ledger?unreviewed=true",
    ]);
  } finally { server.stop(true); }
});
