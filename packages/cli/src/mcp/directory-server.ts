import "reflect-metadata";
import { codexProfile } from "./local-tool-profile.ts";
import { runScoutMcpServer } from "./scout-mcp.ts";

await runScoutMcpServer({
  profile: codexProfile(true),
  defaultCurrentDirectory: process.cwd(),
});
