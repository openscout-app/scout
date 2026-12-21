import { describe, expect, test } from "bun:test";

import { DESK_HELP, runDeskCommand } from "./desk.ts";

describe("scout desk lifecycle verbs", () => {
  test("help documents open/launch/restart/quit/build lifecycle verbs", () => {
    expect(DESK_HELP).toContain("scout desk open | launch | start | restart | quit | stop | build");
  });

  test("delegates desk open to the Scout Desk menu launcher", async () => {
    const opened: string[] = [];
    const values: Array<{ value: unknown; rendered: string }> = [];
    const context = {
      cwd: "/workspace",
      env: {},
      output: {
        writeText: () => { throw new Error("unexpected text"); },
        writeValue: (value: unknown, render: (v: unknown) => string) => {
          values.push({ value, rendered: render(value) });
        },
      },
    } as unknown as Parameters<typeof runDeskCommand>[0];

    const helperPath = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app";
    await runDeskCommand(context, ["open"], {
      menu: {
        platform: "darwin",
        ensureTelemetry: async () => {},
        resolveInstalled: () => ({
          kind: "desk",
          appBundlePath: "/Applications/Scout.app",
          helperPath,
          bundleId: "app.openscout.desk",
          processName: "scout-desk",
          mode: "installed-app",
        }),
        readProcesses: () => [],
        openBundle: (path) => {
          opened.push(path);
          return { ok: true, stdout: "", stderr: "" };
        },
      },
    });

    expect(opened).toEqual([helperPath]);
    expect(values[0]?.rendered).toContain("Opened Scout Desk.");
  });
});
