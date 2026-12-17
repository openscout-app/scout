import { describe, expect, test } from "bun:test";

import type { ExecCatalog } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { parseExecCommandOptions, renderExecCatalogText, runExecCommand } from "./exec.ts";

const catalog: ExecCatalog = {
  schema: "scout.exec-catalog/v1",
  operations: [
    {
      op: "profiles.add",
      summary: "Add a launch profile.",
      access: "agent",
      args: {
        type: "object",
        properties: {
          id: { type: "string", description: "Profile name." },
          runtime: { type: "string" },
          replace: { type: "boolean" },
        },
        required: ["id", "runtime"],
      },
    },
  ],
};

function harness(response: unknown = { ok: true, op: "profiles.add", dryRun: false, result: { action: "add", id: "review-bot" } }) {
  const calls: Array<{ path: string; method: string; body?: unknown }> = [];
  let text = "";
  let value: unknown;
  const context = {
    cwd: "/tmp/scout",
    env: {},
    json: false,
    output: {
      writeText: (next: string) => { text = next; },
      writeValue: <T>(next: T, render: (v: T) => string) => { value = next; text = render(next); },
    },
    stderr: () => {},
  } as unknown as ScoutCommandContext;
  const deps = {
    resolveBrokerUrl: () => "http://127.0.0.1:43110",
    request: async <T>(_url: string, path: string, init: { method: "GET" | "POST"; body?: unknown; acceptErrorJson?: (v: unknown) => v is T }) => {
      calls.push({ path, method: init.method, ...(init.body !== undefined ? { body: init.body } : {}) });
      return (init.method === "GET" ? catalog : response) as T;
    },
    readStdin: async () => '{"id":"stdin-bot","runtime":"codex"}',
  };
  return { context, deps, calls, text: () => text, value: () => value };
}

describe("scout exec options", () => {
  test("parses key=value pairs with typed literals", () => {
    expect(parseExecCommandOptions(["profiles.add", "id=review-bot", "runtime=claude/opus/high", "replace=true", "--dry-run", "--request-id", "k1", "--as=worker.main"]))
      .toEqual({
        op: "profiles.add",
        args: { id: "review-bot", runtime: "claude/opus/high", replace: true },
        readArgsFromStdin: false,
        dryRun: true,
        requestId: "k1",
        as: "worker.main",
        help: false,
      });
  });

  test("parses a JSON object or stdin, but only one way", () => {
    expect(parseExecCommandOptions(["profiles.add", '{"id":"x-bot","runtime":"codex"}']).args).toEqual({ id: "x-bot", runtime: "codex" });
    expect(parseExecCommandOptions(["profiles.add", "-"]).readArgsFromStdin).toBe(true);
    expect(() => parseExecCommandOptions(["profiles.add", '{"id":"x"}', "runtime=codex"])).toThrow("pass args one way");
    expect(() => parseExecCommandOptions(["profiles.add", "[1]"])).toThrow(ScoutCliError);
    expect(() => parseExecCommandOptions(["profiles.add", "loose"])).toThrow("use key=value");
    expect(() => parseExecCommandOptions(["profiles.add", "--force"])).toThrow("unknown option --force");
    expect(() => parseExecCommandOptions(["profiles.add", "--request-id"])).toThrow("missing value for --request-id");
  });
});

describe("scout exec", () => {
  test("with no op lists the catalog", async () => {
    const h = harness();
    await runExecCommand(h.context, [], h.deps);
    expect(h.calls).toEqual([{ path: "/v1/exec", method: "GET" }]);
    expect(h.text()).toBe(renderExecCatalogText(catalog));
    expect(h.text()).toContain("profiles.add  Add a launch profile.");
  });

  test("op --help shows that operation's arguments", async () => {
    const h = harness();
    await runExecCommand(h.context, ["profiles.add", "--help"], h.deps);
    expect(h.text()).toContain("id=<string>  Profile name.");
    expect(h.text()).toContain("replace=<boolean> (optional)");
    await expect(runExecCommand(h.context, ["profiles.nope", "--help"], h.deps)).rejects.toThrow('unknown exec operation "profiles.nope"');
  });

  test("posts the op, args, dry run, request id and caller", async () => {
    const h = harness({ ok: true, op: "profiles.add", dryRun: true, preview: { action: "add", id: "review-bot" } });
    await runExecCommand(h.context, ["profiles.add", "id=review-bot", "runtime=codex", "--dry-run", "--request-id=k1", "--as", "worker.main"], h.deps);
    expect(h.calls).toEqual([{
      path: "/v1/exec",
      method: "POST",
      body: { op: "profiles.add", args: { id: "review-bot", runtime: "codex" }, dryRun: true, requestId: "k1", requesterId: "worker.main" },
    }]);
    expect(h.text()).toStartWith("profiles.add (dry run, nothing changed)");
  });

  test("reads args from stdin with -", async () => {
    const h = harness();
    await runExecCommand(h.context, ["profiles.add", "-", "--as", "worker.main"], h.deps);
    expect(h.calls[0]?.body).toMatchObject({ args: { id: "stdin-bot", runtime: "codex" } });
    expect(h.text()).toStartWith("profiles.add done");
  });

  test("turns a refusal into a CLI error naming the field", async () => {
    const h = harness({ ok: false, error: "conflict", message: 'profile "review-bot" already exists', field: "id" });
    await expect(runExecCommand(h.context, ["profiles.add", "id=review-bot", "runtime=codex", "--as", "worker.main"], h.deps))
      .rejects.toThrow('exec profiles.add: profile "review-bot" already exists (id)');
  });
});
