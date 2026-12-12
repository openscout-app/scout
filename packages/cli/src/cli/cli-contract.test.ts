import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runScoutDiscovery } from "./discovery.ts";
import { SCOUT_COMMANDS } from "./registry.ts";
import { removedScoutVerbError } from "./removed-verbs.ts";
import { loadScoutCommandHandler } from "./commands/index.ts";
import { runRadarCommand } from "./commands/radar.ts";
import { runPeekCommand } from "./commands/peek.ts";
import { parseAskCommandOptions } from "./options.ts";

describe("Scout CLI executable contracts", () => {
  test("every registered builtin command handles --help and -h with zero network calls and non-empty usage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-cli-contract-"));
    const origExit = process.exit;
    const origFetch = globalThis.fetch;
    const seen = new Set<string>();
    const failures: string[] = [];
    let fetchCalls = 0;

    (globalThis as unknown as { fetch: typeof fetch }).fetch = (() => {
      fetchCalls += 1;
      throw new Error("forbidden network fetch during --help");
    }) as unknown as typeof fetch;

    try {
      for (const reg of SCOUT_COMMANDS) {
        if (reg.provider === "extension" || reg.status === "deprecated") continue;
        const cmd = reg.canonicalName ?? reg.name;
        if (seen.has(cmd) || cmd === "help" || cmd === "version" || cmd === "completion") continue;
        if (removedScoutVerbError(cmd, ["--help"])) continue;
        seen.add(cmd);

        const handler =
          cmd === "radar"
            ? runRadarCommand
            : cmd === "peek"
              ? runPeekCommand
              : await loadScoutCommandHandler(cmd as Parameters<typeof loadScoutCommandHandler>[0]);

        for (const flag of ["--help", "-h"] as const) {
          let stdoutText = "";
          let stderrText = "";
          (process as unknown as { exit: (code?: number) => never }).exit = ((code = 0) => {
            throw new Error(`__EXIT_${code}__`);
          }) as (code?: number) => never;

          const ctx = {
            cwd: dir,
            env: {
              ...process.env,
              HOME: dir,
              OPENSCOUT_SUPPORT_DIRECTORY: dir,
              OPENSCOUT_BROKER_URL: "http://127.0.0.1:1",
            },
            outputMode: "plain" as const,
            stdout: (line: string) => {
              stdoutText += `${line}\n`;
            },
            stderr: (line: string) => {
              stderrText += `${line}\n`;
            },
            output: {
              writeText: (text: string) => {
                stdoutText += `${text}\n`;
              },
              writeValue: (value: unknown, format?: (v: never) => string) => {
                stdoutText += `${format ? format(value as never) : JSON.stringify(value)}\n`;
              },
            },
          };

          try {
            await handler(ctx as never, [flag]);
            const trimmed = stdoutText.trim();
            if (!trimmed) {
              failures.push(`${cmd} ${flag}: empty stdout (stderr=${stderrText.trim().slice(0, 80)})`);
            } else if (!/usage:|scout\s/i.test(trimmed)) {
              failures.push(`${cmd} ${flag}: non-help output: ${trimmed.slice(0, 80)}`);
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (!(msg === "__EXIT_0__" && /usage:|scout\s/i.test(stdoutText))) {
              failures.push(`${cmd} ${flag}: ${msg}`);
            }
          } finally {
            process.exit = origExit;
          }
        }
      }

      expect(seen.size).toBeGreaterThan(50);
      expect(fetchCalls).toBe(0);
      expect(failures).toEqual([]);
    } finally {
      process.exit = origExit;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("discovery help JSON contract succeeds for every visible builtin command and respects -- delimiter", async () => {
    const visible = SCOUT_COMMANDS.filter((c) => !c.hidden && c.provider !== "extension" && c.status !== "deprecated");
    expect(visible.length).toBeGreaterThan(20);

    for (const cmd of visible) {
      let jsonOut = "";
      const handled = await runScoutDiscovery(
        [cmd.name, "--help", "--json"],
        "0.8.4",
        process.env,
        (text) => {
          jsonOut += text;
        },
      );
      expect(handled).toBe(true);
      const parsed = JSON.parse(jsonOut) as { schemaVersion: number; name?: string; commands?: unknown[] };
      expect(parsed.schemaVersion).toBe(1);
      if (cmd.name !== "help") {
        expect(parsed.name).toBe(cmd.name);
      }
    }

    // Literal --help after `--` must never be hijacked by discovery help.
    let hijackedOut = "";
    const hijacked = await runScoutDiscovery(
      ["ask", "--json", "--", "--help"],
      "0.8.4",
      process.env,
      (text) => {
        hijackedOut += text;
      },
    );
    expect(hijacked).toBe(false);
    expect(hijackedOut).toBe("");

    // Literal --json after `--` must never switch completion --help into JSON mode.
    let completionOut = "";
    const completionHandled = await runScoutDiscovery(
      ["completion", "--help", "--", "--json"],
      "0.8.4",
      process.env,
      (text) => {
        completionOut += text;
      },
    );
    expect(completionHandled).toBe(true);
    expect(completionOut).toContain("Usage: scout completion");
    expect(() => JSON.parse(completionOut)).toThrow();

    // Handlers must ignore --help / -h when placed after `--`.
    for (const cmd of ["down", "env", "ps", "init"] as const) {
      const handler = await loadScoutCommandHandler(cmd);
      const dummyCtx = {
        cwd: process.cwd(),
        env: process.env,
        outputMode: "plain" as const,
        stdout: () => {},
        stderr: () => {},
        output: { writeText: () => {}, writeValue: () => {} },
      };
      await expect(handler(dummyCtx as never, ["--", "--help"])).rejects.toThrow();
      await expect(handler(dummyCtx as never, ["--", "-h"])).rejects.toThrow();
    }
  });

  test("documented scout ask help examples parse cleanly without dispatch", async () => {
    let askHelp = "";
    const handler = await loadScoutCommandHandler("ask");
    await handler(
      {
        cwd: process.cwd(),
        env: process.env,
        outputMode: "plain",
        stdout: (s: string) => {
          askHelp += `${s}\n`;
        },
        stderr: () => {},
        output: {
          writeText: (s: string) => {
            askHelp += `${s}\n`;
          },
          writeValue: () => {},
        },
      } as never,
      ["--help"],
    );

    const exampleLines = askHelp
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("scout ask "));
    expect(exampleLines.length).toBeGreaterThanOrEqual(8);

    for (const line of exampleLines) {
      const tokens = tokenizeShellExample(line.slice("scout ask ".length));
      expect(() => parseAskCommandOptions(tokens, process.cwd())).not.toThrow();
    }
  });
});

function tokenizeShellExample(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}
