import "./bun-bootstrap.ts";
import { extractInstanceFlag, hasVersionDriftFlag, parseScoutArgv, validateVersionArgs, VERSION_HELP } from "../bin/lifecycle-preflight.mjs";

let fastHandled = false;
try {
  const { argv } = extractInstanceFlag(process.argv.slice(2));
  const parsed = parseScoutArgv(argv);
  if (parsed.versionRequested) {
    if (parsed.helpRequested) {
      if (parsed.outputMode !== "json") {
        console.log(VERSION_HELP);
        fastHandled = true;
      }
    } else {
      validateVersionArgs(parsed);
      if (!hasVersionDriftFlag(parsed)) {
        const { resolveCliVersionInfo, resolveCliVersionString } = await import("./cli/version.ts");
        if (parsed.outputMode === "json") {
          process.stdout.write(`${JSON.stringify(resolveCliVersionInfo(), null, 2)}\n`);
        } else {
          process.stdout.write(`${resolveCliVersionString()}\n`);
        }
        fastHandled = true;
      }
    }
  }
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

if (!fastHandled) {
  await import("./cli/main.ts");
}
