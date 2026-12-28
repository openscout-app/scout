/**
 * Compare the mobile roster before and after the roster read, on real data and apart from any runtime.
 *
 *   bun packages/pairing/test/compare-mobile-roster.ts <spine.sqlite> [--rounds 5]
 *   bun packages/pairing/test/compare-mobile-roster.ts --synthetic 400
 *
 * The store is opened read-only and copied to a temporary folder. A private
 * Unix socket serves the copy, and the folder is removed at the end. The
 * report holds counts, times and field names only: no ids, names, paths or text.
 * Attention comes from a separate source, so both sides run without it.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import type { SpineCommand } from "../../runtime/src/spine/types.ts";
import type { ScoutMobileAgentSummary } from "../src/core/mobile/service.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  rounds: { type: "string", default: "5" }, synthetic: { type: "string" },
} });
const rounds = Math.max(1, Number(values.rounds) || 5), synthetic = Number(values.synthetic) || 0;
if (positionals.length !== (synthetic ? 0 : 1)) {
  console.error("usage: compare-mobile-roster.ts <spine.sqlite> [--rounds n] | --synthetic <agents>");
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "scout-roster-compare-"));
// Even an invalid source or a startup error must not leave a copy behind.
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
// Attention and settings must not come from this person's Scout.
process.env.OPENSCOUT_CONTROL_HOME = join(dir, "control");
process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(dir, "support");
process.env.OPENSCOUT_HOME = join(dir, "openscout");
process.env.HOME = join(dir, "home");
let nodeId = "local";
if (!synthetic) {
  const source = new Database(positionals[0]!, { readonly: true });
  try {
    nodeId = source.query<{ node_id: string }, []>("SELECT node_id FROM store_meta WHERE singleton = 1").get()!.node_id;
    source.query("VACUUM INTO ?").run(join(dir, "spine.sqlite"));
  } finally { source.close(); }
}

const { openSpineHost } = await import("./spine-host.ts");
const { wholeRegistryRoster } = await import("./whole-registry-roster.ts");
const { loadScoutBrokerContext } = await import("../src/core/broker/service.ts");
const { getScoutMobileAgents } = await import("../src/core/mobile/service.ts");
const host = openSpineHost({ dir, nodeId });

/** `n` agents, each with registrations, chats, a day of traffic and older history. */
function seed(n: number) {
  const now = Date.now(), commands: SpineCommand[] = [];
  const put = (op: string, record: Record<string, unknown>) => commands.push({ op, idem: `s${commands.length}`, record } as unknown as SpineCommand);
  for (let i = 0; i < n; i++) {
    const id = `agent-${i}`, chat = `chat-${i}`, at = now - i * 60_000;
    put("actor.put", { id, kind: "agent", displayName: `Agent ${i}`, wakePolicy: i % 2 ? "manual" : "on_demand" });
    for (let k = 0; k < 2; k++) put("endpoint.put", { id: `${id}-${k}`, actorId: id, agentId: id, nodeId, transport: "codex_app_server", harness: "codex",
      state: k ? "offline" : "idle", cwd: `/work/${i % 20}`, metadata: { lastSeenAt: at - k } });
    put("conversation.put", { id: chat, title: chat, kind: "direct", visibility: "private", shareMode: "local", authorityNodeId: nodeId, participantIds: ["operator", id] });
    put("member.put", { conversationId: chat, actorId: id, readSeq: 0, lastReadAt: 0 });
    for (let k = 0; k < 30; k++) put("message.post", { id: `${chat}-${k}`, conversationId: chat, actorId: k % 2 ? id : "operator", originNodeId: nodeId,
      class: "agent", body: "Text ".repeat(100), visibility: "private", policy: "durable", createdAt: at - k * 3_600_000 });
    for (let k = 0; k < 3; k++) put("flight.put", { id: `${id}-f${k}`, invocationId: `${id}-i${k}`, requesterId: "operator", targetActorId: id, targetAgentId: id,
      state: k || i % 10 ? "completed" : "running", startedAt: at - k * 7_200_000, updatedAt: at - k * 7_200_000 + 1_000,
      ...(k || i % 10 ? { completedAt: at - k * 7_200_000 + 1_000 } : {}), output: "Result ".repeat(300) });
  }
  for (let i = 0; i < commands.length; i += 500) host.kernel.writer.commitBatch(commands.slice(i, i + 500));
}

async function measure<T>(read: () => Promise<T>) {
  const times: number[] = [];
  let result!: T, requests = 0, bytes = 0;
  for (let round = 0; round < rounds; round++) {
    host.forget();
    host.seen.paths.length = host.seen.bytes = 0;
    const start = performance.now();
    result = await read();
    times.push(performance.now() - start);
    ({ bytes } = host.seen);
    requests = host.seen.paths.length;
  }
  times.sort((a, b) => a - b);
  return { result, cost: { medianMs: +times[times.length >> 1]!.toFixed(1), maxMs: +times.at(-1)!.toFixed(1), requests, kilobytes: Math.round(bytes / 1024) } };
}

try {
  if (synthetic) seed(synthetic);
  const after = await measure(() => getScoutMobileAgents());
  const before = await measure(async () => {
    const broker = await loadScoutBrokerContext();
    return broker && wholeRegistryRoster(broker.snapshot);
  });
  console.table({ before: before.cost, after: after.cost });
  if (!before.result) {
    console.log("The whole-registry read did not finish, so there are no earlier rows to compare.");
    process.exitCode = 1;
  } else {
    const old = new Map(before.result.map((row) => [row.id, row]));
    const differences: Record<string, number> = {};
    const count = (name: string) => { differences[name] = (differences[name] ?? 0) + 1; };
    for (const row of after.result) {
      const was = old.get(row.id);
      if (!was) { count("only after"); continue; }
      old.delete(row.id);
      for (const key of new Set([...Object.keys(was), ...Object.keys(row)]) as Set<keyof ScoutMobileAgentSummary>) {
        if (!Bun.deepEquals(was[key], row[key])) count(key);
      }
    }
    if (old.size) differences["only before"] = old.size;
    const order = after.result.filter((row, i) => before.result?.[i]?.id !== row.id).length;
    if (order) differences.position = order;
    console.log({ agentsBefore: before.result.length, agentsAfter: after.result.length, matches: !Object.keys(differences).length,
      differences });
    if (Object.keys(differences).length) process.exitCode = 1;
  }
} finally {
  host.close();
}
process.exit();
