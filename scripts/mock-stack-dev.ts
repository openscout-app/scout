#!/usr/bin/env bun
// Launches a live, zero-LLM deterministic Scout v2 HTTP + SSE (+ optional Ed25519 peer) stack
// backed by real-stdio wire mocks for Claude, Codex, ACP, and Pi.
// Ideal for fast Playwright / browser UI E2E tests and live Scout Web / Studio UI craft passes:
//   bun run scripts/mock-stack-dev.ts [--port 43199] [--with-peer]

import { startServer } from "../packages/core/src/index.js";
import { createMeshHttpHandler } from "../packages/mesh/src/index.js";
import { createMockStack } from "./mock-stack.js";

const argv = process.argv.slice(2);
const portIdx = argv.indexOf("--port");
const desiredPort = portIdx >= 0 && argv[portIdx + 1] ? Number.parseInt(argv[portIdx + 1]!, 10) : 0;
const withPeer = argv.includes("--with-peer");

const stack = await createMockStack({ withPeer });

let primaryUrl = stack.alpha.baseUrl;
let customServer: Awaited<ReturnType<typeof startServer>> | null = null;
if (desiredPort > 0) {
  await stack.alpha.server.stop();
  customServer = await startServer({
    pipeline: stack.alpha.runtime.pipeline,
    hostname: "127.0.0.1",
    port: desiredPort,
    extraHandlers: [
      createMeshHttpHandler({
        identity: stack.alpha.identity,
        pipeline: stack.alpha.runtime.pipeline,
      }),
    ],
  });
  primaryUrl = customServer.url;
}

console.log(
  JSON.stringify(
    {
      ready: true,
      alphaUrl: primaryUrl,
      betaUrl: stack.beta?.baseUrl ?? null,
      projectDir: stack.projectDir,
      directives: ["PONG", "REMEMBER:<TOKEN>", "RECALL", "[[STREAM:10]]", "[[GATE]]", "[[HANG]]", "[[CRASH]]"],
      harnesses: ["claude", "codex", "kimi", "pi"],
    },
    null,
    2,
  ),
);

const shutdown = async () => {
  await customServer?.stop().catch(() => {});
  await stack.shutdown();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
