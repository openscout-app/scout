import "reflect-metadata";
import { codexProfile } from "./local-tool-profile.ts";
import { runScoutMcpServer } from "./launch.ts";

await runScoutMcpServer({
  profile: codexProfile(true),
  defaultCurrentDirectory: process.cwd(),
});
