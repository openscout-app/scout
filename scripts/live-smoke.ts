#!/usr/bin/env bun
// Live end-to-end smoke verifier for Scout Runtime v2.1 against real installed harness binaries.
// Proves: spawn -> async acceptance -> bound nativeId -> control("close") -> cold resume memory round-trip!
//
// Usage:
//   bun run scripts/live-smoke.ts                    # inventory + Claude (spawn+resume) + Codex (spawn+resume)
//   bun run scripts/live-smoke.ts --claude           # Claude spawn + close + cold resume
//   bun run scripts/live-smoke.ts --codex            # Codex spawn + close + cold resume
//   bun run scripts/live-smoke.ts --harness <name>   # single turn on any installed harness (kimi, grok, pi, antigravity, etc.)
//   bun run scripts/live-smoke.ts --inventory        # binary & provider inventory only (0 tokens)

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutRuntime } from "../packages/adapters/src/index.js";

const argv = process.argv.slice(2);
const args = new Set(argv);
const inventoryOnly = args.has("--inventory");
const explicitHarnessIdx = argv.indexOf("--harness");
const explicitHarness = explicitHarnessIdx >= 0 ? argv[explicitHarnessIdx + 1] : null;
const runClaude = !inventoryOnly && !explicitHarness && (args.size === 0 || args.has("--claude"));
const runCodex = !inventoryOnly && !explicitHarness && (args.size === 0 || args.has("--codex"));

const workDir = mkdtempSync(join(tmpdir(), "scout-v2-live-smoke-"));
const runtime = createScoutRuntime({
  localNodeId: "live-smoke-node",
  storePath: join(workDir, "smoke.sqlite"),
});

async function runSpawnAndResume(harness: string, timeoutMs = 45_000): Promise<boolean> {
  const token = `ZEBRA_${Math.floor(1000 + Math.random() * 9000)}`;
  console.log(`\n=== Live smoke (spawn + close + cold resume): ${harness} (token=${token}) ===`);

  const t0 = Date.now();
  const res1 = await runtime.pipeline.dispatch({
    target: { kind: "project", dir: workDir, harness },
    body: `Remember this exact codeword: ${token}. Reply with ONLY the word ACK.`,
    senderId: "live-smoke",
    requestId: `smoke-${harness}-1-${Date.now()}`,
    policy: { sandbox: "read-only" },
    runtime: harness === "claude" ? { model: "haiku" } : undefined,
  });

  if (!res1.ok) {
    console.error(`  FAIL turn 1 dispatch: ${res1.error.code} — ${res1.error.message}`);
    return false;
  }
  console.log(`  turn 1 accepted in ${Date.now() - t0}ms -> session=${res1.session.id} flight=${res1.flight.id} state=${res1.flight.state}`);

  const done1 = await runtime.pipeline.waitForFlight(res1.flight.id, timeoutMs);
  const sess1 = runtime.store.getSession(res1.session.id);
  console.log(
    `  turn 1 finished in ${Date.now() - t0}ms -> state=${done1?.state} nativeId=${sess1?.nativeId ?? "none"} output=${JSON.stringify((done1?.output ?? "").trim().slice(0, 80))}`,
  );
  if (done1?.state !== "completed" || !sess1?.nativeId) {
    console.error(`  FAIL turn 1: state=${done1?.state} nativeId=${sess1?.nativeId} error=${done1?.errorMessage}`);
    return false;
  }

  // Close the live process completely so turn 2 MUST perform a true cold resume!
  const closed = await runtime.pipeline.control({
    target: { kind: "session", id: sess1.id },
    action: "close",
    senderId: "live-smoke",
  });
  console.log(`  closed live handle -> ok=${closed.ok}`);

  const t1 = Date.now();
  const res2 = await runtime.pipeline.dispatch({
    target: { kind: "session", id: sess1.id },
    body: "What was the exact codeword I asked you to remember? Reply with ONLY the codeword.",
    senderId: "live-smoke",
    requestId: `smoke-${harness}-2-${Date.now()}`,
    policy: { sandbox: "read-only" },
    runtime: harness === "claude" ? { model: "haiku" } : undefined,
  });
  if (!res2.ok) {
    console.error(`  FAIL turn 2 resume dispatch: ${res2.error.code} — ${res2.error.message}`);
    return false;
  }
  console.log(`  turn 2 cold-resume accepted in ${Date.now() - t1}ms -> flight=${res2.flight.id} adapter=${res2.adapterId}`);

  const done2 = await runtime.pipeline.waitForFlight(res2.flight.id, timeoutMs);
  const out2 = (done2?.output ?? "").trim();
  const remembered = out2.includes(token);
  console.log(
    `  turn 2 finished in ${Date.now() - t1}ms -> state=${done2?.state} remembered=${remembered} output=${JSON.stringify(out2.slice(0, 80))}`,
  );
  if (done2?.state !== "completed" || !remembered) {
    console.error(`  FAIL turn 2 cold resume: expected "${token}" in output, got ${JSON.stringify(out2)}`);
    return false;
  }
  return true;
}

async function runSingleTurn(harness: string, timeoutMs = 45_000): Promise<boolean> {
  console.log(`\n=== Live smoke (single turn): ${harness} ===`);
  const t0 = Date.now();
  const res = await runtime.pipeline.dispatch({
    target: { kind: "project", dir: workDir, harness },
    body: "Reply with exactly one word: PONG",
    senderId: "live-smoke",
    requestId: `smoke-${harness}-${Date.now()}`,
  });
  if (!res.ok) {
    console.error(`  FAIL dispatch: ${res.error.code} — ${res.error.message}`);
    return false;
  }
  const done = await runtime.pipeline.waitForFlight(res.flight.id, timeoutMs);
  const sess = runtime.store.getSession(res.session.id);
  console.log(
    `  finished in ${Date.now() - t0}ms -> state=${done?.state} nativeId=${sess?.nativeId ?? "none"} output=${JSON.stringify((done?.output ?? "").trim().slice(0, 80))}`,
  );
  return done?.state === "completed";
}

let ok = true;
try {
  console.log("=== Installed Harness Inventory ===");
  for (const provider of runtime.registry.getAllProviders()) {
    const installed = provider.isInstalled ? await provider.isInstalled() : false;
    const adapters = runtime.registry.getAdaptersForHarness(provider.harness).map((a) => a.id);
    console.log(
      `  ${installed ? "✓" : "·"} ${provider.harness.padEnd(13)} installed=${String(installed).padEnd(5)} adapters=[${adapters.join(", ")}]`,
    );
  }

  if (explicitHarness) {
    ok = await runSingleTurn(explicitHarness);
  } else {
    if (runClaude) ok = (await runSpawnAndResume("claude")) && ok;
    if (runCodex) ok = (await runSpawnAndResume("codex")) && ok;
  }
} finally {
  await runtime.shutdown();
  rmSync(workDir, { recursive: true, force: true });
}

if (!ok) process.exit(1);
console.log("\nALL LIVE SMOKE CHECKS PASSED.");
