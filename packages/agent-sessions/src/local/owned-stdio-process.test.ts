import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { isolateStdioProcessGroup, ownedStdioProcessCleanup } from "./owned-stdio-process.js";

test.skipIf(!isolateStdioProcessGroup)("kills a TERM-resistant MCP descendant after its parent exits", async () => {
  const child = spawn(process.execPath, ["-e", `
    const {spawn} = require("node:child_process");
    spawn(process.execPath, ["-e", ${JSON.stringify(`
      process.on("SIGTERM", () => {});
      console.log("ready");
      setInterval(() => {}, 1000);
    `)}], {stdio:["ignore", "inherit", "inherit"]}).unref();
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const stop = ownedStdioProcessCleanup(child);
  const lines = createInterface({ input: child.stdout });
  try {
    expect(await once(lines, "line")).toEqual(["ready"]);
    const leaderExit = once(child, "exit");
    // The descendant inherits stdout. The pipe can only close after both
    // writers exit, even though TERM alone is enough to kill the leader.
    const pipeClosed = once(lines, "close");
    await stop();
    expect(await leaderExit).toEqual([null, "SIGTERM"]);
    await pipeClosed;
  } finally {
    await stop();
    lines.close();
  }
});
