import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ScoutCommandContext } from "../context.ts";
import { createScoutOutput, type ScoutOutputMode } from "../output.ts";
import { runMemoryCommand } from "./memory.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scout-memory-cli-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], mode: ScoutOutputMode = "json"): Promise<string> {
  const lines: string[] = [];
  const stdout = (line: string) => lines.push(line);
  const context: ScoutCommandContext = {
    cwd: dir,
    env: { OPENSCOUT_MEMORY_DB: join(dir, "memory.sqlite") },
    stdout,
    stderr: () => {},
    output: createScoutOutput(mode, stdout),
    isTty: false,
  };
  await runMemoryCommand(context, args);
  return lines.join("\n");
}

async function json<T = any>(args: string[]): Promise<T> {
  return JSON.parse(await run(args)) as T;
}

describe("scout memory", () => {
  test("help lists every subcommand", async () => {
    const help = await run(["--help"], "plain");
    for (const sub of ["put", "search", "list", "get", "supersede", "forget", "hot-block", "sync"]) {
      expect(help).toContain(`scout memory ${sub}`);
    }
  });

  test("put, get, list and search round-trip through the ledger", async () => {
    const entry = await json(["put", "--scope", "project:scout", "--title", "Dev ports", "--body", "Runtime on 24400.",
      "--tags", "ports,dev", "--pinned", "--source", "commit abc123", "--trust", "receipt"]);
    expect(entry).toMatchObject({ scope: "project:scout", title: "Dev ports", tags: ["ports", "dev"], pinned: true, trust: "receipt", sourceRef: "commit abc123" });

    expect(await json(["get", entry.id])).toEqual(entry);
    expect((await json(["list", "--scope", "project:scout"])).entries.map((e: any) => e.id)).toEqual([entry.id]);
    expect((await json(["list", "--scope", "operator"])).entries).toEqual([]);
    const search = await json(["search", "runtime", "24400", "--limit", "5"]);
    expect(search.query).toBe("runtime 24400");
    expect(search.hits.map((h: any) => h.id)).toEqual([entry.id]);
  });

  test("--ttl-hours sets an expiry", async () => {
    const before = Date.now();
    const entry = await json(["put", "--scope", "operator", "--title", "t", "--body", "b", "--ttl-hours", "2"]);
    expect(entry.ttlAt).toBeGreaterThanOrEqual(before + 2 * 3_600_000);
  });

  test("supersede and forget", async () => {
    const old = await json(["put", "--scope", "operator", "--title", "Editor", "--body", "vim"]);
    const result = await json(["supersede", old.id, "--title", "Editor", "--body", "helix", "--source", "operator"]);
    expect(result.superseded.supersededBy).toBe(result.entry.id);
    expect((await json(["list"])).entries.map((e: any) => e.id)).toEqual([result.entry.id]);
    expect((await json(["list", "--include-superseded"])).entries.length).toBe(2);
    expect((await json(["search", "vim", "--include-superseded"])).hits.map((h: any) => h.id)).toEqual([old.id]);

    const forgotten = await json(["forget", result.entry.id]);
    expect(forgotten.forgottenAt).toEqual(expect.any(Number));
    expect((await json(["list"])).entries).toEqual([]);
  });

  test("hot-block takes several scopes and a byte cap", async () => {
    await json(["put", "--scope", "operator", "--title", "Op", "--body", "operator note"]);
    await json(["put", "--scope", "role:reviewer", "--title", "Rev", "--body", "reviewer note"]);
    const block = await json(["hot-block", "--scope", "operator", "--scope", "role:reviewer"]);
    expect(block.maxBytes).toBe(1536 + 3072);
    expect(block.text).toContain("## Memory · operator");
    expect(block.text).toContain("## Memory · role:reviewer");
    expect(block.entryIds.length).toBe(2);

    const plain = await run(["hot-block"], "plain");
    expect(plain).toContain("**Op**");
    expect(plain).not.toContain("Rev");

    const capped = await json(["hot-block", "--scope", "operator", "--max-bytes", "8"]);
    expect(capped.bytes).toBe(0);
  });

  test("sync writes Markdown mirrors", async () => {
    await json(["put", "--scope", "operator", "--title", "Op", "--body", "note"]);
    const result = await json(["sync", "--dir", "mirror"]);
    expect(result.dir).toBe(join(dir, "mirror"));
    expect(result.files).toEqual([join(dir, "mirror", "operator.md")]);
    expect(existsSync(join(dir, "mirror", "operator.md"))).toBe(true);
  });

  test("reports invalid input as a CLI error", async () => {
    await expect(run(["put", "--scope", "team:x", "--title", "t", "--body", "b"])).rejects.toThrow(/invalid memory scope/);
    await expect(run(["put", "--scope", "operator", "--title", "t"])).rejects.toThrow(/requires --body/);
    await expect(run(["put", "--scope", "operator", "--title", "t", "--body", "b", "--trust", "guess"])).rejects.toThrow(/invalid trust/);
    await expect(run(["get", "mem_missing"])).rejects.toThrow(/no memory entry/);
    await expect(run(["list", "--bogus"])).rejects.toThrow(/unknown flag/);
    await expect(run(["search", "x", "--limit", "0"])).rejects.toThrow(/positive integer/);
    await expect(run(["teleport"])).rejects.toThrow(/unknown memory subcommand/);
  });
});
