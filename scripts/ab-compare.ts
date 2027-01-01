#!/usr/bin/env bun
// 1:1 head-to-head A/B comparison: Legacy Scout (`scout ask`) vs. Scout Runtime v2 (direct library).
// Runs identical prompts against identical harnesses in isolated temp workspaces and prints a clean table.
//
// Usage:
//   bun run scripts/ab-compare.ts                           # default: claude, codex, pi, kimi
//   bun run scripts/ab-compare.ts --harnesses claude,codex  # subset
//   bun run scripts/ab-compare.ts --harnesses all           # all 8 installed harnesses

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutRuntime } from "../packages/adapters/src/index.js";

const ALL_HARNESSES = ["claude", "codex", "antigravity", "kimi", "grok", "opencode", "cursor", "pi"] as const;
const DEFAULT_HARNESSES = ["claude", "codex", "pi", "kimi"] as const;

const argv = process.argv.slice(2);
const hIdx = argv.indexOf("--harnesses");
const requested =
  hIdx >= 0 && argv[hIdx + 1]
    ? argv[hIdx + 1] === "all"
      ? [...ALL_HARNESSES]
      : argv[hIdx + 1]!.split(",").map((s) => s.trim()).filter(Boolean)
    : [...DEFAULT_HARNESSES];

const workRoot = mkdtempSync(join(tmpdir(), "scout-ab-compare-"));
const v1Dir = join(workRoot, "v1-workspace");
const v2Dir = join(workRoot, "v2-workspace");
mkdirSync(v1Dir, { recursive: true });
mkdirSync(v2Dir, { recursive: true });

interface SideResult {
  readonly ok: boolean;
  readonly acceptMs?: number;
  readonly totalMs: number;
  readonly output: string;
  readonly handle?: string;
}

interface ComparisonRow {
  readonly scenario: string;
  readonly harness: string;
  readonly v1: SideResult;
  readonly v2: SideResult;
}

function legacyRuntimeFlag(harness: string): string {
  // Legacy scout maps claude/codex/pi/kimi/grok/opencode/cursor/antigravity via --runtime
  if (harness === "claude") return "claude/haiku";
  return harness;
}

async function runLegacyAsk(args: string[], timeoutMs = 60_000): Promise<SideResult> {
  const t0 = Date.now();
  const proc = Bun.spawn(["scout", "ask", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {}
  }, timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const totalMs = Date.now() - t0;
  const combined = (stdout.trim() || stderr.trim()).replace(/\s+/g, " ");
  // Try to parse a flight/task handle for follow-ups (e.g. ref:..., flt-..., work-...)
  const handleMatch = combined.match(/\b(ref:[a-z0-9-]+|flt-[a-z0-9-]+|work-[a-z0-9-]+)\b/i);
  const ok = code === 0 && !/error:|failed|not sent|timed out/i.test(combined.slice(0, 120));
  return {
    ok,
    totalMs,
    output: combined.slice(0, 90),
    handle: handleMatch?.[1],
  };
}

const v2Runtime = createScoutRuntime({
  localNodeId: "ab-v2",
  storePath: join(workRoot, "v2.sqlite"),
});

async function runV2Turn(
  harness: string,
  prompt: string,
  opts: { readonly sessionId?: string; readonly closeAfter?: boolean } = {},
  timeoutMs = 60_000,
): Promise<SideResult & { readonly sessionId?: string; readonly nativeId?: string }> {
  const t0 = Date.now();
  const res = await v2Runtime.pipeline.dispatch({
    target: opts.sessionId
      ? { kind: "session", id: opts.sessionId }
      : { kind: "project", dir: v2Dir, harness },
    body: prompt,
    senderId: "ab-compare",
    requestId: `ab-${harness}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    runtime: harness === "claude" ? { model: "haiku" } : undefined,
  });
  const acceptMs = Date.now() - t0;

  if (!res.ok) {
    return {
      ok: false,
      acceptMs,
      totalMs: Date.now() - t0,
      output: `${res.error.code}: ${res.error.message}`.slice(0, 90),
    };
  }

  const done = await v2Runtime.pipeline.waitForFlight(res.flight.id, timeoutMs);
  const sess = v2Runtime.store.getSession(res.session.id);

  if (opts.closeAfter) {
    await v2Runtime.pipeline.control({
      target: { kind: "session", id: res.session.id },
      action: "close",
      senderId: "ab-compare",
    });
  }

  const totalMs = Date.now() - t0;
  const output = (done?.output ?? done?.errorMessage ?? "").replace(/\s+/g, " ").trim();
  return {
    ok: done?.state === "completed",
    acceptMs,
    totalMs,
    output: output.slice(0, 90),
    sessionId: res.session.id,
    nativeId: sess?.nativeId ?? undefined,
  };
}

const rows: ComparisonRow[] = [];

try {
  console.log(`Running 1:1 A/B comparison across [${requested.join(", ")}]...\n`);

  // 1. Fresh single-turn PONG across each requested harness (v1 vs v2).
  for (const harness of requested) {
    const prompt = "Reply with exactly one word: PONG";
    console.log(`  [1:1 fresh-turn] ${harness}...`);
    const [v1, v2] = await Promise.all([
      runLegacyAsk([
        "--project",
        v1Dir,
        "--runtime",
        legacyRuntimeFlag(harness),
        "--reply-mode",
        "inline",
        "--timeout",
        "45",
        prompt,
      ]),
      runV2Turn(harness, prompt, { closeAfter: true }),
    ]);
    rows.push({ scenario: "fresh-pong", harness, v1, v2 });
  }

  // 2. Cold-resume memory round-trip on Claude (if included).
  if (requested.includes("claude")) {
    const token = `KESTREL_${Math.floor(1000 + Math.random() * 9000)}`;
    console.log(`  [1:1 cold-resume] claude (token=${token})...`);

    const v1Run = async (): Promise<SideResult> => {
      const t0 = Date.now();
      const s1 = await runLegacyAsk([
        "--project",
        v1Dir,
        "--runtime",
        "claude/haiku",
        "--reply-mode",
        "inline",
        "--timeout",
        "45",
        `Remember this exact codeword: ${token}. Reply with ONLY ACK.`,
      ]);
      if (!s1.ok || !s1.handle) {
        return { ok: false, totalMs: Date.now() - t0, output: `step1 failed: ${s1.output}`.slice(0, 90) };
      }
      const s2 = await runLegacyAsk([
        "--continue",
        s1.handle,
        "--reply-mode",
        "inline",
        "--timeout",
        "45",
        "What was the exact codeword I asked you to remember? Reply with ONLY the codeword.",
      ]);
      return {
        ok: s2.ok && s2.output.includes(token),
        totalMs: Date.now() - t0,
        output: s2.output,
      };
    };

    const v2Run = async (): Promise<SideResult> => {
      const t0 = Date.now();
      const s1 = await runV2Turn(
        "claude",
        `Remember this exact codeword: ${token}. Reply with ONLY ACK.`,
        { closeAfter: true },
      );
      if (!s1.ok || !s1.sessionId) {
        return { ok: false, totalMs: Date.now() - t0, output: `step1 failed: ${s1.output}`.slice(0, 90) };
      }
      const s2 = await runV2Turn(
        "claude",
        "What was the exact codeword I asked you to remember? Reply with ONLY the codeword.",
        { sessionId: s1.sessionId, closeAfter: true },
      );
      return {
        ok: s2.ok && s2.output.includes(token),
        acceptMs: s2.acceptMs,
        totalMs: Date.now() - t0,
        output: s2.output,
      };
    };

    const [v1, v2] = await Promise.all([v1Run(), v2Run()]);
    rows.push({ scenario: "cold-resume-2turn", harness: "claude", v1, v2 });
  }

  // 3. Honest error comparison: nonexistent UUID session target.
  console.log("  [1:1 missing-session] error honesty...");
  const bogusUuid = "00000000-0000-4000-8000-000000000099";
  const [v1Missing, v2Missing] = await Promise.all([
    runLegacyAsk(["--to", bogusUuid, "--reply-mode", "inline", "--timeout", "15", "ping"]),
    (async (): Promise<SideResult> => {
      const t0 = Date.now();
      const r = await v2Runtime.pipeline.dispatch({
        target: { kind: "native", id: bogusUuid },
        body: "ping",
        senderId: "ab-compare",
      });
      return {
        ok: !r.ok && r.error.code === "session_not_found" && r.error.nothingSent,
        totalMs: Date.now() - t0,
        output: r.ok ? "unexpected ok" : `${r.error.code} (nothingSent=${r.error.nothingSent}): ${r.error.message}`,
      };
    })(),
  ]);
  rows.push({
    scenario: "missing-uuid-refusal",
    harness: "routing",
    v1: { ...v1Missing, ok: !v1Missing.ok }, // refusal expected
    v2: v2Missing,
  });

  // Print clean 1:1 comparison table.
  console.log("\n=== 1:1 A/B Comparison: Legacy Scout (v1) vs. Scout Runtime v2 ===\n");
  console.log(
    `${"Scenario".padEnd(20)} | ${"Harness".padEnd(11)} | ${"v1 Legacy".padEnd(22)} | ${"v2 Direct".padEnd(26)} | Speedup`,
  );
  console.log("-".repeat(98));
  for (const row of rows) {
    const v1Cell = `${row.v1.ok ? "PASS" : "FAIL"} ${row.v1.totalMs}ms`;
    const acceptTag = row.v2.acceptMs !== undefined ? ` (acc ${row.v2.acceptMs}ms)` : "";
    const v2Cell = `${row.v2.ok ? "PASS" : "FAIL"} ${row.v2.totalMs}ms${acceptTag}`;
    const ratio = row.v2.totalMs > 0 ? `${(row.v1.totalMs / row.v2.totalMs).toFixed(1)}x` : "-";
    console.log(
      `${row.scenario.padEnd(20)} | ${row.harness.padEnd(11)} | ${v1Cell.padEnd(22)} | ${v2Cell.padEnd(26)} | ${ratio}`,
    );
    console.log(`  v1 out: ${row.v1.output}`);
    console.log(`  v2 out: ${row.v2.output}`);
  }
} finally {
  await v2Runtime.shutdown();
  rmSync(workRoot, { recursive: true, force: true });
}
