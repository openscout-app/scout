import assert from "node:assert/strict";
import { test } from "node:test";
import { isAuthorized } from "../lib/auth.mjs";
import {
  getConsoleState,
  resetLocalPoolForTests,
  updateChannelPolicy,
  updateHostState,
  updateTeamDefaults,
} from "../lib/control-plane.mjs";

const LOCAL_ENV = { VERCEL_TOKEN: "", VERCEL_TEAM: "", BOARD_URL: "", BOARD_TOKEN: "", BOARD_DATA_DIR: "" };

test("local @vercel/board mode boots two boards with validated schemas and converges online vs asleep hosts", async () => {
  resetLocalPoolForTests();
  const initial = await getConsoleState(LOCAL_ENV);
  assert.equal(initial.mode, "local");
  assert.equal(initial.boards.length, 2);

  const general = initial.boards.find((b) => b.name === "General");
  assert.ok(general);
  const schemaNames = new Set(general.schemas.map((s) => s.name));
  assert.ok(schemaNames.has("scout-channels"));
  assert.ok(schemaNames.has("scout-host"));
  assert.ok(schemaNames.has("scout-team-defaults"));
  const initialRev = general.manifestRevision;
  assert.ok(initialRev >= 1);
  assert.equal(general.hosts.find((h) => h.host === "air-local")?.converged, true);

  const archieBefore = general.hosts.find((h) => h.host === "archie-mbp");
  assert.equal(archieBefore.state, "asleep");
  assert.equal(archieBefore.converged, false);

  const initialControlCount = general.controlMessages.length;

  // Follow scout/decisions: edits manifest in place (no message bloat), converges online hosts, keeps asleep host behind.
  const afterFollow = await updateChannelPolicy(
    { boardId: general.id, channel: "scout/decisions", follow: true, role: "reviewer", delivery: "mention" },
    LOCAL_ENV,
  );
  const nextRev = afterFollow.board.manifestRevision;
  assert.ok(nextRev > initialRev);
  assert.equal(afterFollow.board.controlMessages.length, initialControlCount);
  assert.equal(afterFollow.board.channels.find((c) => c.channel === "scout/decisions")?.follow, true);
  assert.equal(afterFollow.board.hosts.find((h) => h.host === "air-local")?.appliedRevision, nextRev);
  assert.equal(afterFollow.board.hosts.find((h) => h.host === "air-local")?.converged, true);
  assert.equal(afterFollow.board.hosts.find((h) => h.host === "archie-mbp")?.converged, false);

  // Wake archie-mbp: converges cleanly to nextRev.
  const afterWake = await updateHostState(
    { boardId: general.id, host: "archie-mbp", state: "online" },
    LOCAL_ENV,
  );
  const archieAfter = afterWake.board.hosts.find((h) => h.host === "archie-mbp");
  assert.equal(archieAfter.state, "online");
  assert.equal(archieAfter.appliedRevision, nextRev);
  assert.equal(archieAfter.converged, true);
  assert.ok(archieAfter.following.includes("scout/decisions"));

  // Update team defaults in place.
  const prevDefaultsRev = general.teamDefaults.revision;
  const afterDefaults = await updateTeamDefaults(
    { boardId: general.id, recommended: ["general", "scout/decisions", "scout/tasks"] },
    LOCAL_ENV,
  );
  assert.ok(afterDefaults.board.teamDefaults.revision > prevDefaultsRev);
  assert.deepEqual(afterDefaults.board.teamDefaults.recommended, ["general", "scout/decisions", "scout/tasks"]);
  assert.equal(afterDefaults.board.controlMessages.length, initialControlCount);
});

test("optional CONSOLE_ACCESS_TOKEN protects API routes when configured", () => {
  assert.equal(isAuthorized({ headers: {} }, {}), true);
  assert.equal(isAuthorized({ headers: {} }, { CONSOLE_ACCESS_TOKEN: "top-secret-123" }), false);
  assert.equal(isAuthorized({ headers: { authorization: "Bearer wrong" } }, { CONSOLE_ACCESS_TOKEN: "top-secret-123" }), false);
  assert.equal(isAuthorized({ headers: { authorization: "Bearer top-secret-123" } }, { CONSOLE_ACCESS_TOKEN: "top-secret-123" }), true);
  assert.equal(isAuthorized({ headers: { cookie: "scout_console_token=top-secret-123" } }, { CONSOLE_ACCESS_TOKEN: "top-secret-123" }), true);
});
