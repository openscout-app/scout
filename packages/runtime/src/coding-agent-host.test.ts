import { describe, expect, test } from "bun:test";
import { SCOUT_LAUNCHABLE_HARNESSES, SCOUT_RUNTIME_HARNESS_ALIASES } from "@openscout/protocol";

import {
  CODING_AGENT_DETECTION_HINTS,
  detectCodingAgentFromRexStatus,
  detectCodingAgentHost,
  isCodingAgentHost,
  normalizeCodingAgentHarness,
} from "./coding-agent-host.js";

describe("detectCodingAgentHost", () => {
  test("returns null for a plain operator shell", () => {
    expect(detectCodingAgentHost({} as NodeJS.ProcessEnv)).toBeNull();
    expect(isCodingAgentHost({} as NodeJS.ProcessEnv)).toBe(false);
  });

  test("detects Scout-managed and bound-agent sessions", () => {
    expect(detectCodingAgentHost({ OPENSCOUT_AGENT: "openscout.main.mini" } as NodeJS.ProcessEnv)).toEqual({
      harness: "scout",
      signal: "OPENSCOUT_AGENT",
    });
    expect(detectCodingAgentHost({ OPENSCOUT_MANAGED_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "scout",
      signal: "OPENSCOUT_MANAGED_AGENT",
    });
  });

  test("detects Cursor agent shells", () => {
    expect(detectCodingAgentHost({ CURSOR_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "cursor",
      signal: "CURSOR_AGENT",
    });
  });

  test("detects Claude Code host and cloud session markers", () => {
    expect(detectCodingAgentHost({ CLAUDECODE: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "claude",
      signal: "CLAUDECODE",
    });
    expect(detectCodingAgentHost({ CLAUDE_CODE_CHILD_SESSION: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "claude",
      signal: "CLAUDE_CODE_CHILD_SESSION",
    });
    expect(detectCodingAgentHost({ CLAUDE_CODE_REMOTE: "true" } as NodeJS.ProcessEnv)).toEqual({
      harness: "claude",
      signal: "CLAUDE_CODE_REMOTE",
    });
    expect(detectCodingAgentHost({ CLAUDE_CODE_SESSION_ID: "sess-2" } as NodeJS.ProcessEnv)).toEqual({
      harness: "claude",
      signal: "CLAUDE_CODE_SESSION_ID",
    });
    expect(detectCodingAgentHost({ CLAUDE_SESSION_ID: "sess-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "claude",
      signal: "CLAUDE_SESSION_ID",
    });
  });

  test("detects Codex subprocess and integration markers", () => {
    expect(detectCodingAgentHost({ AGENT: "codex" } as NodeJS.ProcessEnv)).toEqual({
      harness: "codex",
      signal: "AGENT",
    });
    expect(detectCodingAgentHost({ CODEX_THREAD_ID: "thread-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "codex",
      signal: "CODEX_THREAD_ID",
    });
    expect(detectCodingAgentHost({ CODEX_CI: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "codex",
      signal: "CODEX_CI",
    });
    expect(detectCodingAgentHost({ CODEX_SANDBOX: "seatbelt" } as NodeJS.ProcessEnv)).toEqual({
      harness: "codex",
      signal: "CODEX_SANDBOX",
    });
  });

  test("detects Herdr-managed coding agents by kind", () => {
    const base = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p2",
      HERDR_AGENT_NAME: "worker",
    } as NodeJS.ProcessEnv;
    expect(detectCodingAgentHost({ ...base, HERDR_AGENT: "kimi" })).toEqual({
      harness: "kimi",
      signal: "HERDR_AGENT_NAME",
    });
    expect(detectCodingAgentHost({ ...base, HERDR_AGENT: "pi" })).toEqual({
      harness: "pi",
      signal: "HERDR_AGENT_NAME",
    });
    expect(detectCodingAgentHost({ ...base, HERDR_AGENT: "claude" })).toEqual({
      harness: "claude",
      signal: "HERDR_AGENT_NAME",
    });
    expect(detectCodingAgentHost({ ...base, HERDR_AGENT: "antigravity" })).toEqual({
      harness: "antigravity",
      signal: "HERDR_AGENT_NAME",
    });
    expect(detectCodingAgentHost({ ...base, HERDR_AGENT: "agy" })).toEqual({
      harness: "antigravity",
      signal: "HERDR_AGENT_NAME",
    });
  });

  test("detects Antigravity CLI and conversation host markers", () => {
    expect(detectCodingAgentHost({ ANTIGRAVITY_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "antigravity",
      signal: "ANTIGRAVITY_AGENT",
    });
    expect(detectCodingAgentHost({ ANTIGRAVITY_CONVERSATION_ID: "3a102f26-6237-46c4-ae20-6152148eecaa" } as NodeJS.ProcessEnv)).toEqual({
      harness: "antigravity",
      signal: "ANTIGRAVITY_CONVERSATION_ID",
    });
  });

  test("rejects incomplete or unknown Herdr managed-agent markers", () => {
    expect(detectCodingAgentHost({
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p2",
      HERDR_AGENT: "kimi",
    } as NodeJS.ProcessEnv)).toBeNull();
    expect(detectCodingAgentHost({
      HERDR_ENV: "1",
      HERDR_AGENT: "kimi",
      HERDR_AGENT_NAME: "worker",
    } as NodeJS.ProcessEnv)).toBeNull();
    expect(detectCodingAgentHost({
      HERDR_ENV: "0",
      HERDR_PANE_ID: "w1:p2",
      HERDR_AGENT: "kimi",
      HERDR_AGENT_NAME: "worker",
    } as NodeJS.ProcessEnv)).toBeNull();
    expect(detectCodingAgentHost({
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p2",
      HERDR_AGENT: "unknown-kind",
      HERDR_AGENT_NAME: "worker",
    } as NodeJS.ProcessEnv)).toBeNull();
  });

  test("detects Devin CLI shells via the exported session-db path", () => {
    expect(detectCodingAgentHost({ CHISEL_SESSION_DB: "/Users/x/.local/share/devin/cli/sessions.db" } as NodeJS.ProcessEnv)).toEqual({
      harness: "devin",
      signal: "CHISEL_SESSION_DB",
    });
    expect(detectCodingAgentHost({ CHISEL_SESSION_DB: "/tmp/unrelated.db" } as NodeJS.ProcessEnv)).toBeNull();
  });

  test("detects Grok CLI and ACP session markers", () => {
    expect(detectCodingAgentHost({ GROK_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "GROK_AGENT",
    });
    expect(detectCodingAgentHost({ GROK_AGENT: "grok" } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "GROK_AGENT",
    });
    expect(detectCodingAgentHost({ GROK_AGENT: "0" } as NodeJS.ProcessEnv)).toBeNull();
    expect(detectCodingAgentHost({
      CURSOR_AGENT: "1",
      __CFBundleIdentifier: "com.anysphere.sand",
    } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "__CFBundleIdentifier",
    });
    expect(detectCodingAgentHost({
      CURSOR_AGENT: "1",
      GROK_AGENT: "1",
    } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "GROK_AGENT",
    });
    expect(detectCodingAgentHost({ GROK_SESSION_ID: "grok-sess-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "GROK_SESSION_ID",
    });
  });

  test("detects OpenCode, Kimi, Pi, Flue, Devin, and Hermes native markers", () => {
    expect(detectCodingAgentHost({ OPENCODE: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "opencode",
      signal: "OPENCODE",
    });
    expect(detectCodingAgentHost({ OPENCODE_CLIENT: "cli" } as NodeJS.ProcessEnv)).toEqual({
      harness: "opencode",
      signal: "OPENCODE_CLIENT",
    });
    expect(detectCodingAgentHost({ OPENCODE_SESSION_ID: "oc-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "opencode",
      signal: "OPENCODE_SESSION_ID",
    });
    expect(detectCodingAgentHost({ KIMI_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "kimi",
      signal: "KIMI_AGENT",
    });
    expect(detectCodingAgentHost({ KIMI_SESSION_ID: "kimi-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "kimi",
      signal: "KIMI_SESSION_ID",
    });
    expect(detectCodingAgentHost({ KIMI_CODE_SESSION_ID: "kimi-code-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "kimi",
      signal: "KIMI_CODE_SESSION_ID",
    });
    expect(detectCodingAgentHost({ PI_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "pi",
      signal: "PI_AGENT",
    });
    expect(detectCodingAgentHost({ PI_CODING_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "pi",
      signal: "PI_CODING_AGENT",
    });
    expect(detectCodingAgentHost({ PI_SESSION_ID: "pi-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "pi",
      signal: "PI_SESSION_ID",
    });
    expect(detectCodingAgentHost({ FLUE_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "flue",
      signal: "FLUE_AGENT",
    });
    expect(detectCodingAgentHost({ FLUE_SESSION_ID: "flue-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "flue",
      signal: "FLUE_SESSION_ID",
    });
    expect(detectCodingAgentHost({ DEVIN_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "devin",
      signal: "DEVIN_AGENT",
    });
    expect(detectCodingAgentHost({ DEVIN_SESSION_ID: "devin-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "devin",
      signal: "DEVIN_SESSION_ID",
    });
    expect(detectCodingAgentHost({ HERMES_AGENT: "1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "hermes",
      signal: "HERMES_AGENT",
    });
    expect(detectCodingAgentHost({ HERMES_SESSION_ID: "hermes-1" } as NodeJS.ProcessEnv)).toEqual({
      harness: "hermes",
      signal: "HERMES_SESSION_ID",
    });
  });

  test("detects OPENSCOUT_HARNESS after vendor flags and rejects unknown values", () => {
    expect(detectCodingAgentHost({ OPENSCOUT_HARNESS: "grok-acp" } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "OPENSCOUT_HARNESS",
    });
    expect(detectCodingAgentHost({ OPENSCOUT_HARNESS: "oc" } as NodeJS.ProcessEnv)).toEqual({
      harness: "opencode",
      signal: "OPENSCOUT_HARNESS",
    });
    expect(detectCodingAgentHost({
      OPENSCOUT_HARNESS: "claude",
      GROK_AGENT: "1",
    } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "GROK_AGENT",
    });
    expect(detectCodingAgentHost({ OPENSCOUT_HARNESS: "scout" } as NodeJS.ProcessEnv)).toBeNull();
    expect(detectCodingAgentHost({ OPENSCOUT_HARNESS: "unknown" } as NodeJS.ProcessEnv)).toBeNull();
  });

  test("detects open-standard AI_AGENT and AGENT markers including versioned slugs", () => {
    expect(detectCodingAgentHost({ AI_AGENT: "grok" } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "AI_AGENT",
    });
    expect(detectCodingAgentHost({ AI_AGENT: "claude-code_2.1_agent" } as NodeJS.ProcessEnv)).toEqual({
      harness: "claude",
      signal: "AI_AGENT",
    });
    expect(detectCodingAgentHost({ AGENT: "opencode" } as NodeJS.ProcessEnv)).toEqual({
      harness: "opencode",
      signal: "AGENT",
    });
    expect(detectCodingAgentHost({ AGENT: "grok-cli" } as NodeJS.ProcessEnv)).toEqual({
      harness: "grok",
      signal: "AGENT",
    });
    expect(detectCodingAgentHost({ AI_AGENT: "unknown-tool" } as NodeJS.ProcessEnv)).toBeNull();
  });

  test("detects harnesses from Rex OSC 7501 program_status and block processes", () => {
    expect(detectCodingAgentFromRexStatus({
      programStatus: [{ state: "working", app: "grok" }],
      foreground: { pid: 42, name: "zsh", invoked_path: "/bin/zsh" },
    })).toEqual({
      harness: "grok",
      signal: "REX_OSC7501_APP",
    });
    expect(detectCodingAgentFromRexStatus({
      programStatus: [{ state: "working", app: "claude-code" }],
      foreground: { pid: 42, name: "node" },
    })).toEqual({
      harness: "claude",
      signal: "REX_OSC7501_APP",
    });
    expect(detectCodingAgentFromRexStatus({
      programStatus: [{ state: "blocked", kind: "permission" }],
      foreground: { pid: 42, name: "version", invoked_path: "/usr/local/bin/grok" },
    })).toEqual({
      harness: "grok",
      signal: "REX_PROCESS",
    });
    expect(detectCodingAgentFromRexStatus({
      programStatus: [{ state: "working", app: "terraform" }],
      foreground: { pid: 42, name: "terraform" },
    })).toBeNull();
  });

  test("exposes actionable open-standard detection hints for harnesses", () => {
    const standards = CODING_AGENT_DETECTION_HINTS.map((hint) => hint.standard);
    expect(standards).toEqual(["env", "osc7501", "osc7577", "scout"]);
  });

  test("covers every launchable Scout harness and alias", () => {
    const herdrBase = {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p2",
      HERDR_AGENT_NAME: "worker",
    };
    for (const harness of [...SCOUT_LAUNCHABLE_HARNESSES, ...Object.keys(SCOUT_RUNTIME_HARNESS_ALIASES)]) {
      const normalized = normalizeCodingAgentHarness(harness);
      expect(normalized).not.toBeNull();
      expect(detectCodingAgentHost({ AI_AGENT: harness } as NodeJS.ProcessEnv)).toEqual({
        harness: normalized!,
        signal: "AI_AGENT",
      });
      expect(detectCodingAgentHost({ AGENT: harness } as NodeJS.ProcessEnv)).toEqual({
        harness: normalized!,
        signal: "AGENT",
      });
      expect(detectCodingAgentHost({ OPENSCOUT_HARNESS: harness } as NodeJS.ProcessEnv)).toEqual({
        harness: normalized!,
        signal: "OPENSCOUT_HARNESS",
      });
      expect(detectCodingAgentHost({ ...herdrBase, HERDR_AGENT: harness } as NodeJS.ProcessEnv)).toEqual({
        harness: normalized!,
        signal: "HERDR_AGENT_NAME",
      });
      expect(detectCodingAgentFromRexStatus({
        programStatus: [{ state: "working", app: harness }],
      })).toEqual({
        harness: normalized!,
        signal: "REX_OSC7501_APP",
      });
    }
  });

  test("prefers Scout binding over vendor flags", () => {
    expect(detectCodingAgentHost({
      OPENSCOUT_AGENT: "openscout.main.mini",
      CURSOR_AGENT: "1",
      CLAUDECODE: "1",
    } as NodeJS.ProcessEnv)).toEqual({
      harness: "scout",
      signal: "OPENSCOUT_AGENT",
    });
  });

  test("prefers Scout binding over Herdr managed-agent markers", () => {
    expect(detectCodingAgentHost({
      OPENSCOUT_AGENT: "openscout.main.mini",
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p2",
      HERDR_AGENT: "kimi",
      HERDR_AGENT_NAME: "worker",
    } as NodeJS.ProcessEnv)).toEqual({
      harness: "scout",
      signal: "OPENSCOUT_AGENT",
    });
  });
});
