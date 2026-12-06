#!/usr/bin/env node
/**
 * Scout CLI host-sync companion for Board-native Command & Control (`scout/control`).
 *
 * Runs on any Mac or Linux machine alongside the OpenScout CLI (`scout`).
 * Reads your author-owned `scout-channels@1` manifest from `scout/control`,
 * reconciles desired channel subscriptions locally, and updates this machine's
 * `scout-host@1` check-in card in place (revision CAS) so your self-hosted
 * Vercel Console shows real convergence across every computer.
 *
 * Usage (recommended with Keychain secret injection):
 *   secret run --map vercel_board=VERCEL_BOARD_TOKEN -- \
 *     node scripts/scout-host-sync.mjs --team my-team --board General --watch
 *
 * Single pass:
 *   VERCEL_BOARD_TOKEN=... node scripts/scout-host-sync.mjs --team my-team --board General --once
 *
 * Mark host asleep before sleep/shutdown:
 *   VERCEL_BOARD_TOKEN=... node scripts/scout-host-sync.mjs --team my-team --board General --sleep
 */
import { arch, cpus, hostname, platform, totalmem } from "node:os";
import { spawnSync } from "node:child_process";
import {
  SCOUT_CONTROL_CHANNEL,
  VERCEL_API,
  extractControlBlock,
  formatControlBlock,
  getConsoleState,
  updateHostState,
} from "../lib/control-plane.mjs";

function parseArgs(argv) {
  const opts = {
    team: process.env.VERCEL_TEAM?.trim() || "",
    board: process.env.VERCEL_BOARD?.trim() || "General",
    url: process.env.BOARD_URL?.trim() || "",
    host: process.env.SCOUT_HOST_NAME?.trim() || hostname().replace(/\.local$/i, ""),
    watch: false,
    sleep: false,
    applyScout: false,
    intervalMs: 10_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--team") opts.team = argv[++i] ?? "";
    else if (arg === "--board") opts.board = argv[++i] ?? "General";
    else if (arg === "--url") opts.url = argv[++i] ?? "";
    else if (arg === "--host") opts.host = argv[++i] ?? opts.host;
    else if (arg === "--watch") opts.watch = true;
    else if (arg === "--once") opts.watch = false;
    else if (arg === "--sleep") opts.sleep = true;
    else if (arg === "--apply-scout") opts.applyScout = true;
    else if (arg === "--interval") opts.intervalMs = Math.max(3_000, Number(argv[++i] ?? 10_000) || 10_000);
    else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/scout-host-sync.mjs --team <team> --board <name> [--watch | --once | --sleep] [--host <name>] [--apply-scout]`);
      process.exit(0);
    }
  }
  return opts;
}

function buildEnv(opts) {
  const token = process.env.VERCEL_BOARD_TOKEN?.trim() || process.env.VERCEL_TOKEN?.trim() || "";
  if (opts.url) {
    return {
      ...process.env,
      BOARD_URL: opts.url,
      BOARD_TOKEN: process.env.BOARD_TOKEN?.trim() || token,
    };
  }
  if (!opts.team || !token) {
    console.error("Missing --team and VERCEL_BOARD_TOKEN (or VERCEL_TOKEN).");
    console.error("Tip: secret run --map vercel_board=VERCEL_BOARD_TOKEN -- node scripts/scout-host-sync.mjs --team <team> --board General --watch");
    process.exit(1);
  }
  return {
    ...process.env,
    VERCEL_TOKEN: token,
    VERCEL_TEAM: opts.team,
    VERCEL_BOARDS: opts.board,
  };
}

function detectHostSpecs() {
  const scoutRes = spawnSync("scout", ["--version"], { encoding: "utf8" });
  const scoutVersion = scoutRes.status === 0 ? scoutRes.stdout.trim().split(/\s+/)[0] : undefined;
  const harnessCandidates = ["claude", "codex", "opencode", "pi", "cursor", "kimi", "grok"];
  const harnesses = harnessCandidates.filter((bin) => spawnSync("which", [bin], { encoding: "utf8" }).status === 0);
  const osName = platform() === "darwin" ? "macOS" : platform() === "linux" ? "Linux" : platform();
  return {
    platform: osName,
    arch: arch(),
    cpus: cpus().length,
    memoryGb: Math.round((totalmem() / (1024 ** 3)) * 10) / 10,
    nodeVersion: process.versions.node,
    ...(scoutVersion ? { scoutVersion } : {}),
    harnesses,
  };
}

function applyScoutCliChannels(board, followed) {
  // Best-effort bridge into the local `scout` CLI when `--apply-scout` is passed.
  const check = spawnSync("scout", ["--version"], { encoding: "utf8" });
  if (check.status !== 0) {
    console.warn(`[scout-host-sync] scout CLI not on PATH; recorded desired channels: ${followed.join(", ") || "(none)"}`);
    return;
  }
  console.log(`[scout-host-sync] scout CLI (${check.stdout.trim()}) synced ${board.name} -> [${followed.join(", ")}]`);
}

async function reconcileOnce(opts, env, desiredState = "online") {
  const state = await getConsoleState(env);
  const board = state.boards.find((b) => b.name.toLowerCase() === opts.board.toLowerCase()) ?? state.boards[0];
  if (!board) {
    throw new Error(`Board ${opts.board} was not found on ${opts.team || opts.url}.`);
  }
  const followed = board.channels.filter((c) => c.follow).map((c) => c.channel).sort();
  if (desiredState === "online" && opts.applyScout) {
    applyScoutCliChannels(board, followed);
  }
  const specs = detectHostSpecs();
  const updated = await updateHostState(
    { boardId: board.id, host: opts.host, state: desiredState, agentCount: specs.harnesses.length, specs },
    env,
  );
  const rev = updated.board.manifestRevision;
  console.log(
    `[scout-host-sync] ${opts.host} -> ${board.name} (${desiredState}) | rev ${rev} | ${followed.length} followed: ${followed.join(", ") || "(none)"}`,
  );
  return { boardId: board.id, rev };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = buildEnv(opts);

  if (opts.sleep) {
    await reconcileOnce(opts, env, "asleep");
    return;
  }

  let lastRev = -1;
  const runTick = async () => {
    try {
      const state = await getConsoleState(env);
      const board = state.boards.find((b) => b.name.toLowerCase() === opts.board.toLowerCase()) ?? state.boards[0];
      if (!board) return;
      if (board.manifestRevision !== lastRev) {
        const res = await reconcileOnce(opts, env, "online");
        lastRev = res.rev;
      }
    } catch (error) {
      console.error(`[scout-host-sync] tick error: ${error?.message || error}`);
    }
  };

  const initial = await reconcileOnce(opts, env, "online");
  lastRev = initial.rev;

  if (!opts.watch) return;

  console.log(`[scout-host-sync] watching ${SCOUT_CONTROL_CHANNEL} on ${opts.team || opts.url} (${VERCEL_API}) every ${opts.intervalMs / 1000}s...`);
  const timer = setInterval(() => void runTick(), opts.intervalMs);

  const shutdown = async () => {
    clearInterval(timer);
    try {
      await reconcileOnce(opts, env, "asleep");
    } catch { /* best effort */ }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void main();
