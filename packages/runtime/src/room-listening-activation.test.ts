import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateRoomListening } from "./room-listening-activation.js";

test("base waits through empty and disabled stores and wakes once on enrollment", async () => {
  const controlHome = mkdtempSync(join(tmpdir(), "listener-activation-"));
  let starts = 0;
  const gate = activateRoomListening({ controlHome, port: 0, start: () => starts++, warn: () => {} });
  const save = (enabled: boolean) => writeFileSync(join(controlHome, "chat-listening/state.json"),
    JSON.stringify({ subscriptions: [{ enabled }] }));
  try {
    expect(starts).toBe(0);
    save(false);
    await Bun.sleep(50);
    expect(starts).toBe(0);
    save(true);
    for (let i = 0; !starts && i < 100; i++) await Bun.sleep(20);
    expect(starts).toBe(1);
    save(true);
    await Bun.sleep(50);
    expect(starts).toBe(1);
  } finally {
    gate.stop();
    rmSync(controlHome, { recursive: true, force: true });
  }
});
