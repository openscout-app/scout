import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ManagedLocalSessionHarness } from "../harness-adapter/runtime-descriptors.js";
import { execSystemFile } from "../system-probes/exec.js";
import { codexThreadHeldByChatGPTApp } from "./deliver.js";

export type NativeAppThread = {
  sessionId: string;
  harness: Exclude<ManagedLocalSessionHarness, "claude">;
  title: string;
  cwd: string | null;
  location: "native_codex_app" | "native_antigravity_app";
  deliveryModes: readonly ["draft", "submit"] | readonly ["steer", "queue"];
};

export type NativeThreadInventory = { threads: NativeAppThread[]; available: boolean; truncated: boolean };

export type NativeThreadDeps = {
  listLocks: () => Promise<string[]>;
  heldByApp: (id: string) => Promise<boolean>;
  metadata: (id: string) => Promise<{ cwd?: string; title?: string }>;
  listAntigravityThreads?: () => Promise<{ threads: NativeAppThread[]; truncated: boolean }>;
};

export async function discoverOpenAntigravityAppThreads(): Promise<{
  threads: NativeAppThread[];
  truncated: boolean;
}> {
  const { discoverOpenAntigravityAppThreads: impl } = await import("../harness-adapter/antigravity-app-socket.js");
  return await impl();
}

/** Read-only live evidence, independent of the optional transcript search index. */
export async function readNativeAppThreads(overrides: Partial<NativeThreadDeps> = {}): Promise<NativeThreadInventory> {
  const home = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const hasCodexOnlyOverrides = Boolean(
    (overrides.listLocks || overrides.heldByApp || overrides.metadata)
    && !overrides.listAntigravityThreads,
  );
  const deps: NativeThreadDeps = {
    listLocks: () => readdir(join(home, "thread-writer-locks")),
    heldByApp: codexThreadHeldByChatGPTApp,
    metadata: async (id) => {
      const { stdout } = await execSystemFile("find", [join(home, "sessions"), "-name", `rollout-*-${id}.jsonl`, "-print", "-quit"], { timeoutMs: 3000, maxStdoutBytes: 4096 });
      if (!stdout.trim()) return {};
      const file = await open(stdout.trim(), "r");
      try {
        const buffer = Buffer.alloc(16_384);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const first = buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0];
        const payload = JSON.parse(first || "{}").payload;
        return { cwd: typeof payload?.cwd === "string" ? payload.cwd : undefined };
      } finally { await file.close(); }
    },
    listAntigravityThreads: hasCodexOnlyOverrides
      ? async () => ({ threads: [], truncated: false })
      : discoverOpenAntigravityAppThreads,
    ...overrides,
  };

  const threads: NativeAppThread[] = [];
  let codexAvailable = true;
  let codexTruncated = false;
  let ids: string[] = [];
  try {
    ids = [...new Set((await deps.listLocks()).filter(name => /^[0-9a-f-]{16,}\.lock$/iu.test(name)).map(name => name.slice(0, -5)))].sort();
    codexTruncated = ids.length > 128;
  } catch {
    codexAvailable = false;
  }

  if (codexAvailable) {
    // Bound process probes; advertise truncation rather than implying absence.
    for (let start = 0; start < Math.min(ids.length, 128); start += 8) {
      await Promise.all(ids.slice(start, Math.min(start + 8, 128)).map(async sessionId => {
        let held: boolean;
        try { held = await deps.heldByApp(sessionId); } catch { codexAvailable = false; return; }
        if (!held) return; // Lock files can outlive their writers.
        const meta = await deps.metadata(sessionId).catch(() => ({} as { cwd?: string; title?: string }));
        threads.push({
          sessionId,
          harness: "codex",
          title: meta.title || `Native Codex thread ${sessionId}`,
          cwd: meta.cwd ?? null,
          location: "native_codex_app",
          deliveryModes: ["draft", "submit"],
        });
      }));
    }
  }

  let antigravityAvailable = false;
  let antigravityTruncated = false;
  if (deps.listAntigravityThreads) {
    try {
      const agy = await deps.listAntigravityThreads();
      threads.push(...agy.threads);
      antigravityAvailable = !hasCodexOnlyOverrides;
      antigravityTruncated = agy.truncated;
    } catch {
      antigravityAvailable = false;
    }
  }

  return {
    threads: threads.sort((a, b) => a.harness.localeCompare(b.harness) || a.sessionId.localeCompare(b.sessionId)),
    available: codexAvailable || antigravityAvailable,
    truncated: codexTruncated || antigravityTruncated,
  };
}
