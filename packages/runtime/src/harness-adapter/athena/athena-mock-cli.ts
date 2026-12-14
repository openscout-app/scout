#!/usr/bin/env bun
/**
 * Runnable stdio NDJSON / ACP-compatible mock CLI for the Athena synthetic
 * harness (`harness: "athena"`).
 *
 * Reads newline-delimited JSON-RPC commands from stdin:
 *   - initialize
 *   - session/new
 *   - session/load
 *   - session/prompt
 *   - session/steer
 *   - session/cancel
 *   - permission/respond
 *   - shutdown
 *
 * Emits streaming `AthenaStreamEvent` notifications and JSON-RPC responses to
 * stdout with zero external LLM calls and zero network access.
 */
import { createInterface } from "node:readline";
import { createAthenaAdapter } from "./backend.js";
import { isAthenaSimProfileName, type AthenaSimProfileName } from "./sim-profiles.js";
import type { CoreDecision } from "../types.js";

interface JsonRpcRequest {
  readonly id?: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface AthenaCliFlags {
  readonly profile: AthenaSimProfileName;
  readonly paceMs: number;
  readonly model: string;
  readonly transcriptDir?: string;
  readonly seed?: number;
}

export function parseAthenaCliArgs(argv: readonly string[]): AthenaCliFlags {
  let profile: AthenaSimProfileName = "opus-workday";
  let paceMs = 0;
  let model = "athena-opus";
  let transcriptDir: string | undefined;
  let seed: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--profile" && argv[i + 1]) {
      const candidate = argv[++i]!;
      if (isAthenaSimProfileName(candidate)) profile = candidate;
    } else if (arg === "--pace-ms" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 0) paceMs = parsed;
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[++i]!;
    } else if (arg === "--transcript-dir" && argv[i + 1]) {
      transcriptDir = argv[++i]!;
    } else if (arg === "--seed" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed)) seed = Math.trunc(parsed);
    }
  }

  return { profile, paceMs, model, transcriptDir, seed };
}

export async function runAthenaMockCli(
  argv: readonly string[] = process.argv.slice(2),
  io: {
    input?: NodeJS.ReadableStream;
    write?: (line: string) => void;
  } = {},
): Promise<void> {
  const flags = parseAthenaCliArgs(argv);
  const write = io.write ?? ((line: string) => process.stdout.write(`${line}\n`));

  const emit = (payload: Record<string, unknown>): void => {
    write(JSON.stringify({ jsonrpc: "2.0", ...payload }));
  };

  const pendingPermissions = new Map<string, (decision: CoreDecision) => void>();

  const athena = createAthenaAdapter({
    defaultProfile: flags.profile,
    defaultModel: flags.model,
    paceMs: flags.paceMs,
    transcriptDir: flags.transcriptDir,
    seed: flags.seed,
    onEvent: (event) => {
      emit({ method: "athena/event", params: event });
    },
  });

  athena.adapter.decide?.onDecisionRequest?.(async (request) => {
    emit({ method: "permission/request", params: request });
    return await new Promise<CoreDecision>((resolve) => {
      pendingPermissions.set(request.requestId, resolve);
    });
  });

  const rl = createInterface({
    input: io.input ?? process.stdin,
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch (error) {
      emit({
        id: null,
        error: { code: -32700, message: `Parse error: ${error instanceof Error ? error.message : String(error)}` },
      });
      continue;
    }

    const params = msg.params ?? {};
    const respond = (result: unknown): void => {
      if (msg.id !== undefined) emit({ id: msg.id, result });
    };
    const fail = (message: string, code = -32000): void => {
      if (msg.id !== undefined) emit({ id: msg.id, error: { code, message } });
    };

    try {
      switch (msg.method) {
        case "initialize": {
          respond({
            protocolVersion: 1,
            agentInfo: await athena.adapter.describe(),
            transcriptDir: athena.transcriptDir,
          });
          break;
        }
        case "session/new": {
          const handle = await athena.adapter.drive!.start({
            cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
            sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
            model: typeof params.model === "string" ? params.model : flags.model,
            metadata: typeof params.metadata === "object" && params.metadata !== null
              ? (params.metadata as Record<string, unknown>)
              : undefined,
          });
          respond(handle);
          break;
        }
        case "session/load": {
          const handle = await athena.adapter.drive!.resume({
            cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
            nativeSessionId: String(params.nativeSessionId ?? ""),
            sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
            model: typeof params.model === "string" ? params.model : flags.model,
          });
          respond(handle);
          break;
        }
        case "session/prompt": {
          const sessionId = String(params.sessionId ?? "");
          const prompt = String(params.prompt ?? "");
          const metadata = typeof params.metadata === "object" && params.metadata !== null
            ? (params.metadata as Record<string, unknown>)
            : undefined;
          // Run asynchronously so concurrent `permission/respond`, `session/steer`,
          // and `session/cancel` commands can be processed while a turn is active.
          void athena.adapter.drive!
            .send(sessionId, { prompt, metadata })
            .then((result) => respond(result))
            .catch((error) => fail(error instanceof Error ? error.message : String(error)));
          break;
        }
        case "session/steer": {
          const res = await athena.adapter.drive!.steer?.(String(params.sessionId ?? ""), {
            instruction: String(params.instruction ?? ""),
          });
          respond(res ?? { ok: true });
          break;
        }
        case "session/cancel": {
          await athena.adapter.drive!.interrupt?.(String(params.sessionId ?? ""));
          respond({ ok: true });
          break;
        }
        case "permission/respond": {
          const requestId = String(params.requestId ?? "");
          const rawDecision = params.decision;
          const decision: CoreDecision =
            rawDecision === "allow_once" || rawDecision === "allow_scope" || rawDecision === "deny"
              ? rawDecision
              : "deny";
          const resolver = pendingPermissions.get(requestId);
          if (resolver) {
            pendingPermissions.delete(requestId);
            resolver(decision);
            respond({ ok: true, requestId, decision });
          } else {
            fail(`No pending permission request "${requestId}"`, -32602);
          }
          break;
        }
        case "shutdown": {
          for (const resolver of pendingPermissions.values()) resolver("deny");
          pendingPermissions.clear();
          for (const s of athena.listSessions()) {
            await athena.adapter.drive!.stop(s.sessionId);
          }
          respond({ ok: true });
          rl.close();
          return;
        }
        default:
          fail(`Unknown method "${msg.method}"`, -32601);
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
}

if (import.meta.main) {
  await runAthenaMockCli();
}
