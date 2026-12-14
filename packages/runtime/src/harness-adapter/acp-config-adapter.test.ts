import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutoApproveForbiddenError,
  createConfigDrivenAcpAdapter,
  createHarnessAdapterRegistry,
  parseAcpHarnessManifest,
} from "./index.js";

function writeFakeAcpExecutable(dir: string): string {
  const scriptPath = join(dir, "fake-acp-harness.mjs");
  const script = `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("fake-acp 2.4.1");
  process.exit(0);
}
if (args.includes("--list-models")) {
  console.log(JSON.stringify([{ id: "synth-model-alpha", default: true }, "synth-model-beta"]));
  process.exit(0);
}

const logPath = process.env.FAKE_ACP_LOG;
const log = (entry) => {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\\n", "utf8");
};
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");

let pendingPromptId = null;
let pendingSessionId = null;
let sessionCounter = 0;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  log({ direction: "in", msg });

  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "fake-acp", version: "2.4.1" } } });
    return;
  }
  if (msg.method === "session/new") {
    sessionCounter += 1;
    send({ id: msg.id, result: { sessionId: "native-sess-" + sessionCounter } });
    return;
  }
  if (msg.method === "session/load") {
    send({ id: msg.id, result: { sessionId: msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/cancel") {
    log({ cancelled: msg.params.sessionId });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text.includes("ASK_PERMISSION")) {
      pendingPromptId = msg.id;
      pendingSessionId = msg.params.sessionId;
      send({
        id: 9001,
        method: "session/request_permission",
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { kind: "execute", title: "run-check" },
          options: [
            { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
            { optionId: "allow-always", kind: "allow_always", name: "Always allow" },
            { optionId: "reject-once", kind: "reject_once", name: "Deny" },
          ],
        },
      });
      return;
    }
    send({
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: (msg.params?.steer ? "steered:" : "echo:") + text },
        },
      },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  // Response to server -> client permission request
  if (msg.id === 9001 && pendingPromptId !== null) {
    const optionId = msg.result?.outcome?.optionId ?? "unknown";
    const promptId = pendingPromptId;
    const sessionId = pendingSessionId;
    pendingPromptId = null;
    pendingSessionId = null;
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "permission:" + optionId },
        },
      },
    });
    send({ id: promptId, result: { stopReason: "end_turn" } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("config-driven ACP engine (acp-config-adapter)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("manifest schema validates clean configs and rejects auto_approve", () => {
    const valid = parseAcpHarnessManifest({
      schemaVersion: 1,
      id: "acme-acp",
      displayName: "Acme ACP",
      binary: "acme-cli",
      args: ["acp"],
    });
    expect(valid.permissionMode).toBe("interactive");

    expect(() =>
      parseAcpHarnessManifest({
        schemaVersion: 1,
        id: "bad-acp",
        displayName: "Bad ACP",
        permissionMode: "auto_approve",
      }),
    ).toThrow(AutoApproveForbiddenError);

    expect(() =>
      parseAcpHarnessManifest({
        schemaVersion: 1,
        id: "bad-bool",
        displayName: "Bad Bool",
        autoApprove: true,
      }),
    ).toThrow(AutoApproveForbiddenError);
  });

  test("probes version/models and drives start/send/steer/interrupt/resume/stop + permission routing", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "openscout-acp-config-"));
    tempDirs.push(workDir);
    const executable = writeFakeAcpExecutable(workDir);
    const logPath = join(workDir, "acp.log");
    writeFileSync(logPath, "", "utf8");

    const registry = createHarnessAdapterRegistry({ harnessesDir: join(workDir, "harnesses") });
    const adapter = registry.register(
      createConfigDrivenAcpAdapter({
        schemaVersion: 1,
        id: "synth-acp",
        displayName: "Synthetic ACP",
        transport: "acp-stdio",
        binary: executable,
        args: [],
        env: { FAKE_ACP_LOG: logPath },
        permissionMode: "interactive",
        versionProbe: { args: ["--version"], pattern: "([0-9]+\\.[0-9]+\\.[0-9]+)" },
        modelProbe: { args: ["--list-models"], format: "json-array" },
        requestTimeoutMs: 5_000,
      }),
    );

    const desc = await adapter.describe();
    expect(desc.available).toBe(true);
    expect(desc.version).toBe("2.4.1");
    expect(desc.models.map((m) => m.id)).toEqual(["synth-model-alpha", "synth-model-beta"]);

    const handle = await adapter.drive!.start({ cwd: workDir, model: "synth-model-alpha" });
    expect(handle.nativeSessionId).toBe("native-sess-1");

    const basic = await adapter.drive!.send(handle.sessionId, { prompt: "hello" });
    expect(basic.output).toBe("echo:hello");

    const steered = await adapter.drive!.steer!(handle.sessionId, { instruction: "focus" });
    expect(steered?.output).toBe("steered:focus");

    // Without a DecisionResponder, permission request MUST fail closed to deny (reject-once).
    const deniedByDefault = await adapter.drive!.send(handle.sessionId, { prompt: "ASK_PERMISSION" });
    expect(deniedByDefault.output).toBe("permission:reject-once");

    // With an explicit DecisionResponder returning allow_once -> allow-once.
    const unsubOnce = adapter.decide!.onDecisionRequest!(() => "allow_once");
    const allowedOnce = await adapter.drive!.send(handle.sessionId, { prompt: "ASK_PERMISSION" });
    expect(allowedOnce.output).toBe("permission:allow-once");
    unsubOnce();

    // With an explicit DecisionResponder returning allow_scope -> allow-always.
    const unsubScope = adapter.decide!.onDecisionRequest!(() => "allow_scope");
    const allowedScope = await adapter.drive!.send(handle.sessionId, { prompt: "ASK_PERMISSION" });
    expect(allowedScope.output).toBe("permission:allow-always");
    unsubScope();

    await adapter.drive!.interrupt!(handle.sessionId);
    await adapter.drive!.stop(handle.sessionId);

    // Cold resume using nativeSessionId
    const resumed = await adapter.drive!.resume({ cwd: workDir, nativeSessionId: handle.nativeSessionId });
    expect(resumed.nativeSessionId).toBe("native-sess-1");
    const afterResume = await adapter.drive!.send(resumed.sessionId, { prompt: "after-resume" });
    expect(afterResume.output).toBe("echo:after-resume");
    await adapter.drive!.stop(resumed.sessionId);

    const logText = readFileSync(logPath, "utf8");
    expect(logText).toContain("session/load");
  });

  test("safe_reject mode denies permissions even when a responder would allow", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "openscout-acp-safereject-"));
    tempDirs.push(workDir);
    const executable = writeFakeAcpExecutable(workDir);

    const adapter = createConfigDrivenAcpAdapter({
      schemaVersion: 1,
      id: "synth-safe-reject",
      displayName: "Synthetic Safe Reject",
      transport: "acp-stdio",
      binary: executable,
      permissionMode: "safe_reject",
      requestTimeoutMs: 5_000,
    });

    adapter.decide!.onDecisionRequest!(() => "allow_once");
    const handle = await adapter.drive!.start({ cwd: workDir });
    const res = await adapter.drive!.send(handle.sessionId, { prompt: "ASK_PERMISSION" });
    expect(res.output).toBe("permission:reject-once");
    await adapter.drive!.stop(handle.sessionId);
  });
});
