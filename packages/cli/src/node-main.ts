import { runCoreBootstrap } from "./cli/core-bootstrap.ts";

if (process.argv[2] === "hook" && process.argv[3] === "ingest") {
  // Never fail or block harness hook execution when running on the Node fallback.
  process.exit(0);
}

try {
  if (!await runCoreBootstrap(process.argv.slice(2))) await import("./node-onboarding.ts");
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
