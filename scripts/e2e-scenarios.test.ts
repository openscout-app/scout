// Full-Stack Zero-LLM Fragility Scenario Suite (HTTP + SSE + Ed25519 Mesh + Real Stdio Wire Mocks).
// Turns Scout's highest-severity real-world failure modes into permanent sub-second regression scenarios
// across all 4 transport families (Claude stream-json, Codex app-server, ACP JSON-RPC, Pi RPC).

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMockStack } from "./mock-stack.js";

async function jsonPost<T>(url: string, body: Record<string, unknown>): Promise<{ status: number; data: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as T };
}

async function waitFlightHttp(baseUrl: string, flightId: string, timeoutMs = 5_000) {
  const res = await fetch(`${baseUrl}/v2/flights/${encodeURIComponent(flightId)}/wait?timeoutMs=${timeoutMs}`);
  return (await res.json()) as {
    ok: boolean;
    flight?: { id: string; state: string; output: string | null; errorCode: string | null; errorMessage: string | null };
  };
}

describe("Full-Stack Zero-LLM Fragility Scenarios (HTTP + SSE + Mesh + All 4 Mock Transports)", () => {
  test("S1: all 4 transport families (Claude, Codex, ACP, Pi) dispatch over HTTP and preserve cold-resume memory", async () => {
    const stack = await createMockStack();
    try {
      const { baseUrl } = stack.alpha;

      // 1. Claude: REMEMBER -> close -> cold resume -> RECALL
      const c1 = await jsonPost<{ ok: boolean; session: { id: string }; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "claude" },
        body: "REMEMBER:CLAUDE_E2E_77",
        senderId: "ui-user",
      });
      expect(c1.status).toBe(200);
      const cw1 = await waitFlightHttp(baseUrl, c1.data.flight.id);
      expect(cw1.flight?.state).toBe("completed");
      expect(cw1.flight?.output).toBe("ACK:CLAUDE_E2E_77");

      await jsonPost(`${baseUrl}/v2/control`, {
        target: { kind: "session", id: c1.data.session.id },
        action: "close",
        senderId: "ui-user",
      });
      const c2 = await jsonPost<{ ok: boolean; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "session", id: c1.data.session.id },
        body: "RECALL",
        senderId: "ui-user",
      });
      const cw2 = await waitFlightHttp(baseUrl, c2.data.flight.id);
      expect(cw2.flight?.state).toBe("completed");
      expect(cw2.flight?.output).toBe("RECALLED:CLAUDE_E2E_77");

      // 2. Codex app-server: REMEMBER -> close -> cold thread/resume -> RECALL
      const x1 = await jsonPost<{ ok: boolean; session: { id: string }; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "codex" },
        body: "REMEMBER:CODEX_E2E_88",
        senderId: "ui-user",
      });
      expect(x1.status).toBe(200);
      const xw1 = await waitFlightHttp(baseUrl, x1.data.flight.id);
      expect(xw1.flight?.state).toBe("completed");
      expect(xw1.flight?.output).toBe("ACK:CODEX_E2E_88");

      await jsonPost(`${baseUrl}/v2/control`, {
        target: { kind: "session", id: x1.data.session.id },
        action: "close",
        senderId: "ui-user",
      });
      const x2 = await jsonPost<{ ok: boolean; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "session", id: x1.data.session.id },
        body: "RECALL",
        senderId: "ui-user",
      });
      const xw2 = await waitFlightHttp(baseUrl, x2.data.flight.id);
      expect(xw2.flight?.state).toBe("completed");
      expect(xw2.flight?.output).toBe("RECALLED:CODEX_E2E_88");

      // 3. ACP (kimi-acp): PONG round-trip
      const a1 = await jsonPost<{ ok: boolean; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "kimi" },
        body: "PONG",
        senderId: "ui-user",
      });
      expect(a1.status).toBe(200);
      const aw1 = await waitFlightHttp(baseUrl, a1.data.flight.id);
      expect(aw1.flight?.state).toBe("completed");
      expect(aw1.flight?.output).toBe("PONG");

      // 4. Pi RPC: REMEMBER -> close -> cold --session resume -> RECALL
      const p1 = await jsonPost<{ ok: boolean; session: { id: string }; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "pi" },
        body: "REMEMBER:PI_E2E_99",
        senderId: "ui-user",
      });
      expect(p1.status).toBe(200);
      const pw1 = await waitFlightHttp(baseUrl, p1.data.flight.id);
      expect(pw1.flight?.state).toBe("completed");
      expect(pw1.flight?.output).toBe("ACK:PI_E2E_99");

      await jsonPost(`${baseUrl}/v2/control`, {
        target: { kind: "session", id: p1.data.session.id },
        action: "close",
        senderId: "ui-user",
      });
      const p2 = await jsonPost<{ ok: boolean; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "session", id: p1.data.session.id },
        body: "RECALL",
        senderId: "ui-user",
      });
      const pw2 = await waitFlightHttp(baseUrl, p2.data.flight.id);
      expect(pw2.flight?.state).toBe("completed");
      expect(pw2.flight?.output).toBe("RECALLED:PI_E2E_99");
    } finally {
      await stack.shutdown();
    }
  });

  test("S2-S5: live-owner 409 refusal (non-UTC TZ), interactive gate approve, hung turn interrupt, and crash respawn", async () => {
    const stack = await createMockStack();
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const prevTz = process.env.TZ;

    try {
      const { baseUrl, claudeDir } = stack.alpha;

      // S2: Live external owner with UTC procStart refuses competing writer under America/New_York -> 409!
      const psProc = Bun.spawn(["/bin/ps", "-p", String(child.pid), "-o", "lstart="], {
        stdout: "pipe",
        stderr: "ignore",
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      });
      const utcStart = (await new Response(psProc.stdout).text()).trim();
      const heldNativeId = "11111111-2222-4333-8444-555555555555";
      const sessionsDir = join(claudeDir, "sessions");
      const projectsDir = join(claudeDir, "projects", "p1");
      mkdirSync(sessionsDir, { recursive: true });
      mkdirSync(projectsDir, { recursive: true });
      writeFileSync(join(projectsDir, `${heldNativeId}.jsonl`), `${JSON.stringify({ cwd: stack.projectDir })}\n`);
      writeFileSync(
        join(sessionsDir, `${child.pid}.json`),
        JSON.stringify({ pid: child.pid, sessionId: heldNativeId, cwd: stack.projectDir, status: "idle", procStart: utcStart }),
      );

      process.env.TZ = "America/New_York";
      const refused = await jsonPost<{ ok: boolean; error?: { code: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "native", id: heldNativeId, harness: "claude" },
        body: "must not hijack live session",
        senderId: "ui-user",
      });
      expect(refused.status).toBe(409);
      expect(refused.data.error?.code).toBe("live_session_not_attachable");

      // S3: Interactive permission gate ([[GATE]] on ACP) -> GET /v2/gates -> POST /v2/gates/:id/answer -> completed!
      const gReq = await jsonPost<{ ok: boolean; session: { id: string }; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "kimi" },
        body: "[[GATE]] deploy check",
        senderId: "ui-user",
      });
      expect(gReq.status).toBe(200);
      let openGateId: string | null = null;
      for (let i = 0; i < 40; i++) {
        const gatesRes = (await (await fetch(`${baseUrl}/v2/gates?sessionId=${encodeURIComponent(gReq.data.session.id)}`)).json()) as {
          gates: Array<{ id: string }>;
        };
        if (gatesRes.gates.length > 0) {
          openGateId = gatesRes.gates[0]!.id;
          break;
        }
        await Bun.sleep(25);
      }
      expect(openGateId).not.toBeNull();
      const answered = await jsonPost<{ ok: boolean }>(`${baseUrl}/v2/gates/${encodeURIComponent(openGateId!)}/answer`, {
        senderId: "operator",
        answer: { decision: "approve" },
      });
      expect(answered.status).toBe(200);
      const gw = await waitFlightHttp(baseUrl, gReq.data.flight.id);
      expect(gw.flight?.state).toBe("completed");
      expect(gw.flight?.output).toContain("APPROVED");

      // S4: Hung turn ([[HANG]] on Codex) -> POST /v2/control interrupt -> cancelled cleanly!
      const hReq = await jsonPost<{ ok: boolean; session: { id: string }; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "codex" },
        body: "[[HANG]]",
        senderId: "ui-user",
      });
      expect(hReq.status).toBe(200);
      await Bun.sleep(100);
      const ctrl = await jsonPost<{ ok: boolean }>(`${baseUrl}/v2/control`, {
        target: { kind: "session", id: hReq.data.session.id },
        action: "interrupt",
        senderId: "ui-user",
      });
      expect(ctrl.status).toBe(200);
      const hw = await waitFlightHttp(baseUrl, hReq.data.flight.id);
      expect(hw.flight?.state).toBe("cancelled");

      // S5: Crash mid-turn ([[CRASH]] on Claude) -> turn_failed -> next turn respawns & recalls prior state!
      const m1 = await jsonPost<{ ok: boolean; session: { id: string }; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "claude" },
        body: "REMEMBER:BEFORE_CRASH",
        senderId: "ui-user",
      });
      expect((await waitFlightHttp(baseUrl, m1.data.flight.id)).flight?.output).toBe("ACK:BEFORE_CRASH");

      const crash = await jsonPost<{ ok: boolean; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "session", id: m1.data.session.id },
        body: "[[CRASH]]",
        senderId: "ui-user",
      });
      const crashDone = await waitFlightHttp(baseUrl, crash.data.flight.id);
      expect(crashDone.flight?.state).toBe("failed");

      const afterCrash = await jsonPost<{ ok: boolean; flight: { id: string } }>(`${baseUrl}/v2/dispatch`, {
        target: { kind: "session", id: m1.data.session.id },
        body: "RECALL",
        senderId: "ui-user",
      });
      const afterDone = await waitFlightHttp(baseUrl, afterCrash.data.flight.id);
      expect(afterDone.flight?.state).toBe("completed");
      expect(afterDone.flight?.output).toBe("RECALLED:BEFORE_CRASH");
    } finally {
      child.kill();
      await child.exited.catch(() => {});
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
      await stack.shutdown();
    }
  });

  test("S6-S7: cross-host Ed25519 mesh hop (alpha -> beta mock Claude) + streaming tokens + SSE Last-Event-ID & reset", async () => {
    const stack = await createMockStack({ withPeer: true });
    try {
      // S6: alpha -> beta signed Ed25519 hop executing real mock Claude on beta!
      const hopped = await jsonPost<{ ok: boolean; flight: { id: string } }>(`${stack.alpha.baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "claude", node: "beta" },
        body: "PONG",
        senderId: "art",
      });
      expect(hopped.status).toBe(200);
      const hopDone = await waitFlightHttp(stack.alpha.baseUrl, hopped.data.flight.id);
      expect(hopDone.flight?.state).toBe("completed");
      expect(hopDone.flight?.output).toBe("PONG");

      // S7: Streaming tokens ([[STREAM:10]] on Codex) + SSE Last-Event-ID replay + stale Last-Event-ID reset!
      const sReq = await jsonPost<{ ok: boolean; flight: { id: string } }>(`${stack.alpha.baseUrl}/v2/dispatch`, {
        target: { kind: "project", dir: stack.projectDir, harness: "codex" },
        body: "[[STREAM:10]]",
        senderId: "ui-user",
      });
      const sDone = await waitFlightHttp(stack.alpha.baseUrl, sReq.data.flight.id);
      expect(sDone.flight?.state).toBe("completed");
      expect(sDone.flight?.output).toBe("tok-0 tok-1 tok-2 tok-3 tok-4 tok-5 tok-6 tok-7 tok-8 tok-9");

      const latest = stack.alpha.runtime.store.latestChangeSeq();
      expect(latest).toBeGreaterThan(0);

      // Reconnect with stale cursor ahead of latest -> receives explicit `event: reset`!
      const abort = new AbortController();
      const sseRes = await fetch(`${stack.alpha.baseUrl}/v2/events`, {
        headers: { "last-event-id": String(latest + 500) },
        signal: abort.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const deadline = Date.now() + 2_000;
      while (!buf.includes("event: reset") && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      abort.abort();
      expect(buf).toContain("event: reset");
      expect(buf).toContain(`"latestSeq":${latest}`);
    } finally {
      await stack.shutdown();
    }
  });
});
