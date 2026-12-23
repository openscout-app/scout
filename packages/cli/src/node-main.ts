import { extractInstanceFlag, hasVersionDriftFlag, parseScoutArgv, validateVersionArgs, VERSION_HELP } from "../bin/lifecycle-preflight.mjs";
import { runCoreBootstrap } from "./cli/core-bootstrap.ts";

if (process.argv[2] === "hook" && process.argv[3] === "ingest") {
  // Never fail or block harness hook execution when running on the Node fallback.
  process.exit(0);
}

try {
  const { argv } = extractInstanceFlag(process.argv.slice(2));
  const parsed = parseScoutArgv(argv);
  if (parsed.versionRequested) {
    if (parsed.helpRequested) {
      if (parsed.outputMode === "json") {
        const { resolveCliVersionString } = await import("./cli/version.ts");
        const version = resolveCliVersionString();
        const flags = [
          { name: "--help", takesValue: false },
          { name: "-h", takesValue: false },
          { name: "--drift", takesValue: false },
          { name: "--json", takesValue: false },
          { name: "--instance", takesValue: true },
        ];
        const summary = "Print the Scout CLI version";
        const usage = "scout version [options]";
        const markdown = [
          `Usage: ${usage}`,
          "",
          summary,
          "",
          "Flags:",
          ...flags.map((flag) => `  ${flag.name}${flag.takesValue ? " <value>" : ""}`),
          "",
          "Detailed usage and examples: scout version --help",
        ].join("\n");
        process.stdout.write(`${JSON.stringify({
          schemaVersion: 1,
          version,
          name: "version",
          path: ["version"],
          provider: "builtin",
          summary,
          usage,
          flags,
          subcommands: {},
          markdown,
        })}\n`);
      } else {
        console.log(VERSION_HELP);
      }
    } else {
      validateVersionArgs(parsed);
      if (hasVersionDriftFlag(parsed)) {
        process.stderr.write("scout version --drift requires the Bun CLI runtime.\n");
        process.exitCode = 1;
      } else {
        const { resolveCliVersionInfo, resolveCliVersionString } = await import("./cli/version.ts");
        if (parsed.outputMode === "json") {
          process.stdout.write(`${JSON.stringify(resolveCliVersionInfo())}\n`);
        } else {
          process.stdout.write(`${resolveCliVersionString()}\n`);
        }
      }
    }
  } else if (!await runCoreBootstrap(process.argv.slice(2))) {
    await import("./node-onboarding.ts");
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
