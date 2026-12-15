import "reflect-metadata";
import { codexProfile } from "../../packages/cli/src/mcp/local-tool-profile.ts";
import { runScoutMcpServer } from "../../packages/cli/src/mcp/scout-mcp.ts";

await runScoutMcpServer({
  profile: codexProfile(true),
  defaultCurrentDirectory: process.cwd(),
});
