import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  executionForBrokerRuntimeProfile,
  resolveBrokerRuntimeProfile,
  setBrokerRuntimeProfilePresetSource,
} from "./broker-runtime-profiles.js";
import { ExecuteOperationError, ExecuteRegistry, parseExecuteRequest, type ExecuteOperation } from "./execute-operations.js";
import { createProfileExecuteOperations } from "./execute-profile-operations.js";
import type { OpenScoutUserConfig } from "./user-config.js";

const agent = { actorId: "worker.main", operator: false };
const operator = { actorId: "operator", operator: true };

function memoryConfig(initial: OpenScoutUserConfig = {}) {
  let config: OpenScoutUserConfig = structuredClone(initial);
  const writes: OpenScoutUserConfig[] = [];
  return {
    load: () => structuredClone(config),
    save: (next: OpenScoutUserConfig) => { config = structuredClone(next); writes.push(structuredClone(next)); },
    current: () => config,
    writes,
  };
}

async function expectExecuteError(promise: Promise<unknown>, code: string, field?: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ExecuteOperationError);
    expect((error as ExecuteOperationError).code).toBe(code as ExecuteOperationError["code"]);
    if (field) expect((error as ExecuteOperationError).field).toBe(field);
    return error as ExecuteOperationError;
  }
  throw new Error(`expected ${code}`);
}

describe("ExecuteRegistry", () => {
  const echo: ExecuteOperation<{ text: string }, string, string> = {
    id: "demo.echo",
    summary: "Echo text.",
    access: "agent",
    inputSchema: z.object({ text: z.string().min(1) }).strict(),
    preview: ({ text }) => `would echo ${text}`,
    execute: ({ text }) => text,
  };
  const guarded: ExecuteOperation<Record<string, never>, string, string> = {
    id: "demo.guarded",
    summary: "Operator only.",
    access: "operator",
    inputSchema: z.object({}).strict(),
    preview: () => "would run",
    execute: () => "ran",
  };

  test("the catalog lists every operation with a JSON Schema for its args", () => {
    const catalog = new ExecuteRegistry([guarded, echo]).catalog();
    expect(catalog.schema).toBe("scout.execute-catalog/v1");
    expect(catalog.operations.map((entry) => entry.op)).toEqual(["demo.echo", "demo.guarded"]);
    const args = catalog.operations[0]!.args as { type: string; properties: Record<string, unknown>; required: string[] };
    expect(args.type).toBe("object");
    expect(Object.keys(args.properties)).toEqual(["text"]);
    expect(args.required).toEqual(["text"]);
  });

  test("runs, dry-runs and refuses with structured errors", async () => {
    const registry = new ExecuteRegistry([echo, guarded]);
    expect(await registry.run({ op: "demo.echo", args: { text: "hi" } }, agent)).toEqual({ ok: true, op: "demo.echo", dryRun: false, result: "hi" });
    expect(await registry.run({ op: "demo.echo", args: { text: "hi" }, dryRun: true }, agent)).toEqual({ ok: true, op: "demo.echo", dryRun: true, preview: "would echo hi" });

    const unknown = await expectExecuteError(registry.run({ op: "demo.ech" }, agent), "unknown_operation", "op");
    expect(unknown.message).toContain("demo.echo");
    expect(unknown.status).toBe(404);
    await expectExecuteError(registry.run({ op: "" }, agent), "invalid_request", "op");
    await expectExecuteError(registry.run({ op: "demo.echo", args: {} }, agent), "invalid_args", "text");
    await expectExecuteError(registry.run({ op: "demo.echo", args: { text: "hi", extra: 1 } }, agent), "invalid_args", "extra");
    const refused = await expectExecuteError(registry.run({ op: "demo.guarded" }, agent), "operator_required");
    expect(refused.status).toBe(403);
    expect(await registry.run({ op: "demo.guarded" }, operator)).toMatchObject({ ok: true, result: "ran" });
  });

  test("refuses duplicate and malformed operation ids", () => {
    expect(() => new ExecuteRegistry([echo, echo])).toThrow("already registered");
    expect(() => new ExecuteRegistry([{ ...echo, id: "Echo" }])).toThrow("dotted lowercase");
  });

  test("parseExecuteRequest accepts only op, args, dryRun and requestId", () => {
    expect(parseExecuteRequest({ op: "demo.echo", args: { text: "x" }, dryRun: true, requestId: " k1 " }))
      .toEqual({ op: "demo.echo", args: { text: "x" }, dryRun: true, requestId: "k1" });
    expect(() => parseExecuteRequest({ op: "demo.echo", senderId: "x" })).toThrow('unrecognized execute field "senderId"');
    expect(() => parseExecuteRequest({ op: "demo.echo", args: [] })).toThrow("args must be an object");
    expect(() => parseExecuteRequest({ op: "demo.echo", dryRun: "yes" })).toThrow("dryRun must be a boolean");
    expect(() => parseExecuteRequest({ op: "demo.echo", requestId: "" })).toThrow("requestId");
    expect(() => parseExecuteRequest([])).toThrow("execute expects");
  });
});

describe("profile execute operations", () => {
  test("profiles.add previews without writing, then writes a user preset", async () => {
    const store = memoryConfig({ runtimeShortlist: ["claude/opus"] });
    const registry = new ExecuteRegistry(createProfileExecuteOperations(store));

    const preview = await registry.run({ op: "profiles.add", args: { id: "Review Bot", runtime: "claude/opus/high", label: "Review" }, dryRun: true }, agent);
    expect(preview).toEqual({
      ok: true, op: "profiles.add", dryRun: true,
      preview: { action: "add", id: "review-bot", before: null, after: { id: "review-bot", label: "Review", runtime: "claude/opus/high" } },
    });
    expect(store.writes).toHaveLength(0);

    await registry.run({ op: "profiles.add", args: { id: "review-bot", runtime: "claude/opus/high", label: "Review" } }, agent);
    expect(store.current()).toEqual({
      runtimeShortlist: ["claude/opus"],
      runtimePresets: [{ id: "review-bot", label: "Review", runtime: "claude/opus/high" }],
    });
  });

  test("profiles.add refuses an existing id unless replace is set", async () => {
    const store = memoryConfig({ runtimePresets: [{ id: "review-bot", runtime: "claude/opus" }] });
    const registry = new ExecuteRegistry(createProfileExecuteOperations(store));
    const conflict = await expectExecuteError(registry.run({ op: "profiles.add", args: { id: "review-bot", runtime: "codex" } }, agent), "conflict", "id");
    expect(conflict.status).toBe(409);
    expect(store.writes).toHaveLength(0);

    const replaced = await registry.run({ op: "profiles.add", args: { id: "review-bot", runtime: "codex", replace: true } }, agent);
    expect(replaced).toMatchObject({ result: { action: "replace", before: { runtime: "claude/opus" }, after: { runtime: "codex" } } });
    expect(store.current().runtimePresets).toEqual([{ id: "review-bot", runtime: "codex" }]);
  });

  test("profiles.add refuses reserved names and bad runtime specs", async () => {
    const store = memoryConfig();
    const registry = new ExecuteRegistry(createProfileExecuteOperations(store));
    const reserved = await expectExecuteError(registry.run({ op: "profiles.add", args: { id: "fable", runtime: "claude/opus" } }, agent), "invalid_args", "id");
    expect(reserved.message).toContain("reserved runtime profile name");
    await expectExecuteError(registry.run({ op: "profiles.add", args: { id: "codex", runtime: "claude" } }, agent), "invalid_args", "id");
    const badSpec = await expectExecuteError(registry.run({ op: "profiles.add", args: { id: "x-bot", runtime: "nope/model" } }, agent), "invalid_args", "runtime");
    expect(badSpec.message).toContain("unsupported runtime harness");
    expect(store.writes).toHaveLength(0);
  });

  test("profiles.remove deletes a user preset and drops an empty list", async () => {
    const store = memoryConfig({ runtimePresets: [{ id: "review-bot", runtime: "claude/opus" }] });
    const registry = new ExecuteRegistry(createProfileExecuteOperations(store));
    await expectExecuteError(registry.run({ op: "profiles.remove", args: { id: "fable" } }, agent), "not_found", "id");
    expect(await registry.run({ op: "profiles.remove", args: { id: "review-bot" }, dryRun: true }, agent))
      .toMatchObject({ preview: { action: "remove", before: { id: "review-bot" }, after: null } });
    expect(store.writes).toHaveLength(0);
    await registry.run({ op: "profiles.remove", args: { id: "Review-Bot" } }, agent);
    expect(store.current()).toEqual({});
  });
});

describe("runtime profile resolution", () => {
  afterEach(() => setBrokerRuntimeProfilePresetSource());

  test("user presets resolve after reserved profiles", () => {
    setBrokerRuntimeProfilePresetSource(() => [
      { id: "review-bot", label: "Review", runtime: "claude/opus/high" },
      { id: "broken", runtime: "nope" },
    ]);
    expect(resolveBrokerRuntimeProfile("fable")).toMatchObject({ id: "fable", execution: { harness: "claude", model: "fable" } });
    expect(resolveBrokerRuntimeProfile("Review-Bot")).toEqual({
      id: "review-bot",
      displayName: "Review",
      supportsReasoningEffort: true,
      source: "user",
      execution: { harness: "claude", model: "opus", reasoningEffort: "high", session: "new" },
    });
    expect(executionForBrokerRuntimeProfile({ profileId: "review-bot", reasoningEffort: "low" }))
      .toEqual({ harness: "claude", model: "opus", reasoningEffort: "low", session: "new" });
    expect(resolveBrokerRuntimeProfile("broken")).toBeNull();
    expect(resolveBrokerRuntimeProfile("missing")).toBeNull();
  });

  test("an unreadable preset source resolves nothing instead of throwing", () => {
    setBrokerRuntimeProfilePresetSource(() => { throw new Error("disk"); });
    expect(resolveBrokerRuntimeProfile("review-bot")).toBeNull();
    expect(resolveBrokerRuntimeProfile("opus")).toMatchObject({ id: "opus" });
  });
});
