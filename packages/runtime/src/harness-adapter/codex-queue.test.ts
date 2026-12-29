import { describe, expect, test } from "bun:test";
import { queueCodexThreadMessage, selectSafeCodexQueueBinary } from "./codex-queue.js";
import { deliverInPlace } from "../in-place/deliver.js";

describe("codex-queue", () => {
  test("refuses Windows .cmd/.bat shims and invokes codex queue without a shell", async () => {
    expect(
      selectSafeCodexQueueBinary({
        platform: "win32",
        candidates: ["C:\\npm\\codex.cmd", "C:\\Codex\\codex.exe"],
      }),
    ).toBe("C:\\Codex\\codex.exe");

    const calls: Array<{ command: string; args: string[] }> = [];
    const res = await queueCodexThreadMessage("01967f33-aaaa-7bbb-8ccc-1234567890ab", "Check Show comments", {
      candidates: ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"],
      exec: async (command, args) => {
        calls.push({ command, args });
        return { stdout: "", stderr: "" };
      },
    });

    expect(res).toEqual({
      ok: true,
      binary: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    });
    expect(calls).toEqual([
      {
        command: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        args: ["queue", "--thread", "01967f33-aaaa-7bbb-8ccc-1234567890ab", "--message", "Check Show comments"],
      },
    ]);
  });

  test("deliverInPlace mode='queue' delivers via codex-queue without Accessibility or GUI fallback", async () => {
    const queued: Array<{ threadId: string; body: string }> = [];
    const result = await deliverInPlace(
      {
        sessionId: "01967f33-aaaa-7bbb-8ccc-1234567890ab",
        harness: "codex",
        body: "Review spot notes",
        mode: "queue",
        allowGuiFallback: false,
      },
      {
        queueCodexThread: async (threadId, body) => {
          queued.push({ threadId, body });
          return { ok: true, binary: "/usr/local/bin/codex" };
        },
      },
    );

    expect(result).toEqual({
      ok: true,
      via: "codex-queue",
      location: "Codex thread queue",
    });
    expect(queued).toEqual([
      { threadId: "01967f33-aaaa-7bbb-8ccc-1234567890ab", body: "Review spot notes" },
    ]);
  });
});
