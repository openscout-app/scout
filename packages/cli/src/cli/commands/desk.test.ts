import { describe, expect, test } from "bun:test";

import { DESK_HELP, runDeskCommand } from "./desk.ts";

describe("scout desk lifecycle verbs", () => {
  test("help documents open/launch/restart/quit/build lifecycle verbs", () => {
    expect(DESK_HELP).toContain("scout desk open | launch | start | restart | quit | stop | build");
  });

  test("delegates desk open to the Scout Desk menu launcher", async () => {
    const context = {} as Parameters<typeof runDeskCommand>[0];
    const calls: string[][] = [];
    await runDeskCommand(context, ["open"], async (ctx, args) => {
      expect(ctx).toBe(context);
      calls.push(args);
    });
    expect(calls).toEqual([["open"]]);
  });
});
