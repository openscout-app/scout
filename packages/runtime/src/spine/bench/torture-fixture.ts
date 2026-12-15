/**
 * Deterministic Wave 0 torture fixture generator for Scout's Hard Kernel spine
 * and legacy InMemoryControlRuntime baseline comparison.
 *
 * Generates all six torture shapes from the reconstruction blueprint:
 * 1. Recent-burst 24h flood (> 105 MiB in the last 24h at 100k/1m scale)
 * 2. Hot mega-thread (50,000 messages in one conversation at 100k/1m scale)
 * 3. Actor/endpoint churn (15,000 actors + 10,000 endpoints, 60% expired leases)
 * 4. Clock skew (out-of-order client `created_at` vs strictly monotonic `seq`)
 * 5. Oversized bodies (128 KiB - 16 MiB stored as external content-addressed blobs)
 * 6. Multi-flight invocations, deliveries, decisions, grants & duplicate commands
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  AGENT_HARNESSES,
  type ActorIdentity,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type NodeDefinition,
} from "@openscout/protocol";
import { InMemoryControlRuntime } from "../../broker.js";
import { buildDeterministicBlobBuffer, buildDeterministicBody, SeededPrng } from "./prng.js";
import {
  BODY_PREVIEW_MAX_BYTES,
  INLINE_BODY_MAX_BYTES,
  SpineBenchQueries,
  writeContentAddressedBlob,
} from "./spine-schema.js";

export type SpineBenchScale = "smoke" | "100k" | "1m";

export const DEFAULT_BENCH_SEED = 20261213;
/** Fixed UTC anchor timestamp so every run with the same seed is byte-identical. */
export const BENCH_ANCHOR_NOW_MS = Date.UTC(2026, 11, 13, 0, 0, 0);
export const DAY_MS = 24 * 60 * 60 * 1000;
export const HISTORY_SPAN_MS = 14 * DAY_MS;

export interface SpineBenchPreset {
  scale: SpineBenchScale;
  nodes: number;
  actors: number;
  endpoints: number;
  expiredEndpointRatio: number;
  conversations: number;
  messages: number;
  hotThreadMessages: number;
  recent24hMessageRatio: number;
  recent24hMinBytes: number;
  oversizedSizesBytes: readonly number[];
  oversizedIn24hCount: number;
  invocations: number;
  deliveries: number;
  decisions: number;
  grants: number;
  duplicateCommands: number;
  clockSkewRatio: number;
}

function buildOversizedSchedule(counts: readonly [number, number][]): number[] {
  const result: number[] = [];
  for (const [count, bytes] of counts) {
    for (let i = 0; i < count; i += 1) {
      result.push(bytes);
    }
  }
  return result;
}

const KIB = 1024;
const MIB = 1024 * 1024;

export const SPINE_BENCH_PRESETS: Record<SpineBenchScale, SpineBenchPreset> = {
  smoke: {
    scale: "smoke",
    nodes: 4,
    actors: 1_500,
    endpoints: 1_000,
    expiredEndpointRatio: 0.6,
    conversations: 400,
    messages: 10_000,
    hotThreadMessages: 2_500,
    recent24hMessageRatio: 0.6,
    recent24hMinBytes: 12 * MIB,
    oversizedSizesBytes: buildOversizedSchedule([
      [2, 2 * MIB],
      [4, 512 * KIB],
      [6, 256 * KIB],
      [6, 128 * KIB],
    ]),
    oversizedIn24hCount: 16,
    invocations: 500,
    deliveries: 1_500,
    decisions: 200,
    grants: 80,
    duplicateCommands: 200,
    clockSkewRatio: 0.08,
  },
  "100k": {
    scale: "100k",
    nodes: 8,
    actors: 15_000,
    endpoints: 10_000,
    expiredEndpointRatio: 0.6,
    conversations: 3_000,
    messages: 100_000,
    hotThreadMessages: 50_000,
    recent24hMessageRatio: 0.6,
    recent24hMinBytes: 105 * MIB,
    oversizedSizesBytes: buildOversizedSchedule([
      [4, 16 * MIB],
      [4, 2 * MIB],
      [10, 512 * KIB],
      [22, 256 * KIB],
      [36, 128 * KIB],
    ]),
    oversizedIn24hCount: 60,
    invocations: 5_000,
    deliveries: 20_000,
    decisions: 2_000,
    grants: 500,
    duplicateCommands: 1_000,
    clockSkewRatio: 0.08,
  },
  "1m": {
    scale: "1m",
    nodes: 12,
    actors: 15_000,
    endpoints: 10_000,
    expiredEndpointRatio: 0.6,
    conversations: 6_000,
    messages: 1_000_000,
    hotThreadMessages: 50_000,
    recent24hMessageRatio: 0.25,
    recent24hMinBytes: 105 * MIB,
    oversizedSizesBytes: buildOversizedSchedule([
      [10, 16 * MIB],
      [12, 4 * MIB],
      [28, 1 * MIB],
      [50, 256 * KIB],
      [100, 128 * KIB],
    ]),
    oversizedIn24hCount: 140,
    invocations: 20_000,
    deliveries: 100_000,
    decisions: 5_000,
    grants: 1_000,
    duplicateCommands: 5_000,
    clockSkewRatio: 0.08,
  },
};

export interface TortureFixtureManifest {
  scale: SpineBenchScale;
  seed: number;
  anchorNowMs: number;
  seedDurationMs: number;
  hotConversationId: string;
  counts: {
    nodes: number;
    actors: number;
    endpoints: number;
    expiredEndpoints: number;
    activeEndpoints: number;
    conversations: number;
    members: number;
    messages: number;
    hotThreadMessages: number;
    recent24hMessages: number;
    oversizedMessages: number;
    invocations: number;
    multiFlightInvocations: number;
    flights: number;
    deliveries: number;
    decisions: number;
    grants: number;
    logRows: number;
    receipts: number;
    duplicateReplaysChecked: number;
    duplicateRowsAdded: number;
  };
  tortureShapes: {
    recent24hBodyBytes: number;
    recent24hMinTargetBytes: number;
    totalMessageBodyBytes: number;
    totalLogicalPayloadBytes: number;
    oversizedMinBytes: number;
    oversizedMaxBytes: number;
    oversizedTotalBytes: number;
    clockSkewedMessages: number;
    clockSkewInversions: number;
    expiredEndpointRatio: number;
  };
  samples: {
    conversationIds: string[];
    messageIds: string[];
    oversizedMessageIds: string[];
    actorIds: string[];
    activeEndpointActorIds: string[];
    flightIds: string[];
    invocationIds: string[];
    receipts: Array<{ requesterId: string; requestId: string; expectedSeq: number; idem: string }>;
  };
  finalSeq: number;
  digestSha256: string;
}

const HARNESS_NAMES = ["adapter-a", "adapter-b", "adapter-c", "adapter-d", "adapter-e", "adapter-f"] as const;
const TRANSPORTS = ["structured", "terminal", "poll"] as const;
const MESSAGE_CLASSES = ["agent", "status", "system", "log"] as const;
const FLIGHT_STATES = ["queued", "waking", "running", "waiting", "completed", "failed"] as const;
const DECISION_KINDS = ["permission", "question", "approval"] as const;
const DECISION_STATUSES = ["open", "decided", "expired"] as const;

function runImmediateTransaction(db: Database, fn: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Seed a Spine SQLite database + external blob directory with a 100%
 * deterministic torture fixture at the requested scale.
 */
export function seedTortureFixture(
  db: Database,
  blobDir: string,
  options: {
    scale?: SpineBenchScale;
    seed?: number;
  } = {},
): TortureFixtureManifest {
  const startMs = performance.now();
  const scale = options.scale ?? "smoke";
  const seed = options.seed ?? DEFAULT_BENCH_SEED;
  const preset = SPINE_BENCH_PRESETS[scale];
  const rng = new SeededPrng(seed);
  mkdirSync(blobDir, { recursive: true });

  const hotConversationId = "conv-hot-0000";
  const recent24hStartMs = BENCH_ANCHOR_NOW_MS - DAY_MS;
  const historyStartMs = BENCH_ANCHOR_NOW_MS - HISTORY_SPAN_MS;
  const digest = createHash("sha256");
  digest.update(`scale:${scale}:seed:${seed}:anchor:${BENCH_ANCHOR_NOW_MS}\n`);

  let totalLogicalPayloadBytes = 0;

  const insLog = db.query(
    `INSERT INTO log (ts, coll, id, rev, op, idem) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insNode = db.query(
    `INSERT INTO node (id, mesh_id, name, host_name, pubkey_ed25519, advertise_scope, capabilities_json, last_seen_at, registered_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insActor = db.query(
    `INSERT INTO actor (id, kind, display_name, handle, agent_class, wake_policy, home_node_id, authority_node_id, owner_id, metadata_json, created_at, updated_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insEndpoint = db.query(
    `INSERT INTO endpoint (id, actor_id, node_id, harness, transport, state, session_id, cwd, capabilities_json, lease_until, updated_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insConversation = db.query(
    `INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, 0, '', ?, 1)`,
  );
  const insMember = db.query(
    `INSERT INTO member (conversation_id, actor_id, role, read_seq, joined_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const insMessage = db.query(
    `INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, class, body, body_bytes, body_sha256, body_ref_only, reply_to_message_id, created_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insReceipt = db.query(
    `INSERT INTO request_receipt (requester_id, operation, request_id, seq, record_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insInvocation = db.query(
    `INSERT INTO invocation (id, parent_id, requester_id, requester_node_id, target_actor_id, conversation_id, message_id, action, task, created_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insFlight = db.query(
    `INSERT INTO flight (id, invocation_id, generation, requester_id, target_actor_id, state, next_move_owner, summary, execution_resolution_json, started_at, updated_at, completed_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insDelivery = db.query(
    `INSERT INTO delivery (id, target_actor_id, message_id, invocation_id, transport, state, lease_owner, lease_generation, lease_until, attempt, created_at, updated_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insDecision = db.query(
    `INSERT INTO decision (id, flight_id, requester_id, kind, prompt, options_json, default_action, status, decided_by, decided_action, decided_at, created_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insGrant = db.query(
    `INSERT INTO grant (id, subject_id, scope_kind, scope_json, granted_by, created_at, expires_at, revoked_at, rev)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  );

  // 1. Seed Nodes, Actors, Endpoints (60% expired leases), Conversations, Members
  const nodeIds: string[] = [];
  const sampleActorIds: string[] = [];
  const activeEndpointActorSet = new Set<string>();
  const sampleConversationIds: string[] = [hotConversationId];

  let expiredEndpoints = 0;
  let activeEndpoints = 0;
  let memberCount = 0;

  runImmediateTransaction(db, () => {
    for (let i = 0; i < preset.nodes; i += 1) {
      const nodeId = `node-${String(i).padStart(3, "0")}`;
      nodeIds.push(nodeId);
      const caps = JSON.stringify(["mesh.peer", "drive.acp", "observe.tail"]);
      const regAt = historyStartMs + i * 1_000;
      insNode.run(nodeId, "mesh-bench", `bench-node-${i}`, `host-${i}.local`, `ed25519-pub-${i}`, "mesh", caps, BENCH_ANCHOR_NOW_MS - i * 500, regAt);
      insLog.run(regAt, "node", nodeId, 1, "upsert", `seed:node:${nodeId}`);
      totalLogicalPayloadBytes += 160 + caps.length;
    }

    for (let i = 0; i < preset.actors; i += 1) {
      const actorId = i === 0 ? "actor-operator" : `actor-${String(i).padStart(5, "0")}`;
      const kind = i === 0 ? "person" : i % 25 === 0 ? "bridge" : "agent";
      const nodeId = nodeIds[i % nodeIds.length]!;
      const createdAt = historyStartMs + rng.int(0, HISTORY_SPAN_MS - DAY_MS);
      const updatedAt = createdAt + rng.int(0, DAY_MS);
      const meta = JSON.stringify({ role: kind === "agent" ? "worker" : kind, slot: i % 16 });
      insActor.run(
        actorId,
        kind,
        kind === "person" ? "Operator" : `Agent ${i}`,
        kind === "person" ? "operator" : `agent-${i}`,
        kind === "agent" ? (i % 3 === 0 ? "builder" : i % 3 === 1 ? "reviewer" : "researcher") : null,
        kind === "agent" ? "on_demand" : null,
        nodeId,
        nodeId,
        kind === "agent" ? "actor-operator" : null,
        meta,
        createdAt,
        updatedAt,
      );
      insLog.run(createdAt, "actor", actorId, 1, "upsert", null);
      totalLogicalPayloadBytes += 140 + meta.length;
      if (sampleActorIds.length < 256 && (i < 64 || i % Math.max(1, Math.floor(preset.actors / 192)) === 0)) {
        sampleActorIds.push(actorId);
      }
    }

    const expiredTarget = Math.round(preset.endpoints * preset.expiredEndpointRatio);
    for (let i = 0; i < preset.endpoints; i += 1) {
      const endpointId = `ep-${String(i).padStart(5, "0")}`;
      const actorIdx = 1 + (i % Math.max(1, preset.actors - 1));
      const actorId = `actor-${String(actorIdx).padStart(5, "0")}`;
      const nodeId = nodeIds[i % nodeIds.length]!;
      const isExpired = i < expiredTarget;
      const leaseUntil = isExpired
        ? BENCH_ANCHOR_NOW_MS - rng.int(60_000, HISTORY_SPAN_MS)
        : BENCH_ANCHOR_NOW_MS + rng.int(60_000, DAY_MS);
      if (isExpired) {
        expiredEndpoints += 1;
      } else {
        activeEndpoints += 1;
        if (activeEndpointActorSet.size < 256) {
          activeEndpointActorSet.add(actorId);
        }
      }
      const harness = HARNESS_NAMES[i % HARNESS_NAMES.length]!;
      const transport = TRANSPORTS[i % TRANSPORTS.length]!;
      const state = isExpired ? "offline" : i % 5 === 0 ? "active" : "idle";
      const caps = JSON.stringify(["drive.steer", "resume.exact", "observe.tail"]);
      const updatedAt = isExpired ? leaseUntil - 30_000 : BENCH_ANCHOR_NOW_MS - rng.int(0, 300_000);
      insEndpoint.run(
        endpointId,
        actorId,
        nodeId,
        harness,
        transport,
        state,
        `sess-${i}`,
        `/workspace/project-${i % 20}`,
        caps,
        leaseUntil,
        updatedAt,
      );
      insLog.run(updatedAt, "endpoint", endpointId, 1, "upsert", null);
      totalLogicalPayloadBytes += 150 + caps.length;
    }

    for (let i = 0; i < preset.conversations; i += 1) {
      const convId = i === 0 ? hotConversationId : `conv-${String(i).padStart(5, "0")}`;
      const kind = i === 0 ? "channel" : i % 10 === 0 ? "channel" : "direct";
      const createdAt = historyStartMs + rng.int(0, 3 * DAY_MS);
      const nodeId = nodeIds[i % nodeIds.length]!;
      insConversation.run(
        convId,
        kind,
        i === 0 ? "Hot Mega-Thread" : `Conversation ${i}`,
        "workspace",
        "local",
        nodeId,
        createdAt,
        createdAt,
      );
      insLog.run(createdAt, "conversation", convId, 1, "upsert", null);
      totalLogicalPayloadBytes += 120;

      // Two to three members per conversation
      const memberActor = `actor-${String(1 + (i % Math.max(1, preset.actors - 1))).padStart(5, "0")}`;
      insMember.run(convId, "actor-operator", "owner", 0, createdAt);
      insMember.run(convId, memberActor, "member", 0, createdAt);
      memberCount += 2;
      if (sampleConversationIds.length < 256 && i > 0) {
        sampleConversationIds.push(convId);
      }
    }
  });

  // 2. Seed Messages with:
  //    - Hot mega-thread (conv-hot-0000)
  //    - Recent 24h burst (> 105 MiB at 100k/1m, > 12 MiB at smoke)
  //    - Clock skew (out-of-order client `created_at` vs strictly monotonic `seq`)
  //    - Oversized bodies (128 KiB - 16 MiB as external content-addressed blobs, `body_ref_only = 1`)
  const recent24hCount = Math.round(preset.messages * preset.recent24hMessageRatio);
  const olderCount = preset.messages - recent24hCount;
  const oversizedCount = preset.oversizedSizesBytes.length;

  // Choose exact deterministic message indices for oversized payloads:
  // `oversizedIn24hCount` placed inside the 24h flood window, remainder in older history.
  const oversizedMap = new Map<number, number>();
  const olderOversized = oversizedCount - preset.oversizedIn24hCount;
  for (let i = 0; i < olderOversized; i += 1) {
    const idx = Math.floor(((i + 1) * olderCount) / (olderOversized + 1));
    oversizedMap.set(idx, preset.oversizedSizesBytes[oversizedCount - 1 - i]!);
  }
  for (let i = 0; i < preset.oversizedIn24hCount; i += 1) {
    // Spread oversized messages across the 24h burst including hot thread & Zipf threads.
    const idx = olderCount + Math.floor(((i + 1) * recent24hCount) / (preset.oversizedIn24hCount + 1));
    oversizedMap.set(idx, preset.oversizedSizesBytes[i]!);
  }

  // Track conversation head state in compact arrays so we update `conversation` cleanly in one pass.
  const convLastSeq = new Int32Array(preset.conversations);
  const convLastMsgAt = new Float64Array(preset.conversations);
  const convMsgCount = new Int32Array(preset.conversations);
  const convLastMsgId = new Array<string | null>(preset.conversations).fill(null);
  const convPreview = new Array<string>(preset.conversations).fill("");

  // Decide how many messages go to the hot mega-thread vs Zipf conversations.
  // Place ~70% of hot thread messages inside the 24h burst so the mega-thread is genuinely hot.
  const hotIn24h = Math.min(recent24hCount, Math.round(preset.hotThreadMessages * 0.7));
  const hotInOlder = preset.hotThreadMessages - hotIn24h;
  const hotOlderStep = hotInOlder > 0 ? olderCount / hotInOlder : Number.POSITIVE_INFINITY;
  const hotRecentStep = hotIn24h > 0 ? recent24hCount / hotIn24h : Number.POSITIVE_INFINITY;
  let nextHotOlder = 0;
  let nextHotRecent = 0;
  let hotAssigned = 0;

  let recent24hMessages = 0;
  let recent24hBodyBytes = 0;
  let totalMessageBodyBytes = 0;
  let oversizedMessages = 0;
  let oversizedMinBytes = Number.POSITIVE_INFINITY;
  let oversizedMaxBytes = 0;
  let oversizedTotalBytes = 0;
  let clockSkewedMessages = 0;
  let clockSkewInversions = 0;
  let prevCreatedAt = 0;
  let receiptCount = 0;

  const sampleMessageIds: string[] = [];
  const oversizedMessageIds: string[] = [];
  const sampleReceipts: Array<{ requesterId: string; requestId: string; expectedSeq: number; idem: string }> = [];
  const sampleMsgStride = Math.max(1, Math.floor(preset.messages / 512));

  const BATCH_SIZE = 10_000;
  for (let batchStart = 0; batchStart < preset.messages; batchStart += BATCH_SIZE) {
    const batchEnd = Math.min(preset.messages, batchStart + BATCH_SIZE);
    runImmediateTransaction(db, () => {
      for (let i = batchStart; i < batchEnd; i += 1) {
        const inRecent24h = i >= olderCount;
        let convIdx: number;
        if (!inRecent24h && hotAssigned < preset.hotThreadMessages && i >= nextHotOlder) {
          convIdx = 0;
          hotAssigned += 1;
          nextHotOlder += hotOlderStep;
        } else if (inRecent24h && hotAssigned < preset.hotThreadMessages && i - olderCount >= nextHotRecent) {
          convIdx = 0;
          hotAssigned += 1;
          nextHotRecent += hotRecentStep;
        } else {
          convIdx = 1 + rng.zipfIndex(Math.max(1, preset.conversations - 1), 1.35);
        }

        const convId = convIdx === 0 ? hotConversationId : `conv-${String(convIdx).padStart(5, "0")}`;
        const msgId = `msg-${String(i).padStart(7, "0")}`;
        const actorIdx = rng.zipfIndex(preset.actors, 1.5);
        const actorId = actorIdx === 0 ? "actor-operator" : `actor-${String(actorIdx).padStart(5, "0")}`;
        const nodeId = nodeIds[i % nodeIds.length]!;
        const msgClass = MESSAGE_CLASSES[i % MESSAGE_CLASSES.length]!;

        // Monotonic commit timestamp within the appropriate era.
        const commitTs = inRecent24h
          ? recent24hStartMs + Math.floor(((i - olderCount) / Math.max(1, recent24hCount)) * (DAY_MS - 1_000))
          : historyStartMs + Math.floor((i / Math.max(1, olderCount)) * (HISTORY_SPAN_MS - DAY_MS - 1_000));

        // Deliberate client clock skew (~8% of messages) creating out-of-order `created_at`
        // relative to strictly monotonic `seq`.
        let createdAt = commitTs;
        if (rng.chance(preset.clockSkewRatio)) {
          clockSkewedMessages += 1;
          const skewSign = rng.chance(0.65) ? -1 : 1;
          const skewDelta = rng.int(5 * 60_000, 6 * 60 * 60_000);
          createdAt = Math.max(historyStartMs, commitTs + skewSign * skewDelta);
          // Keep 24h burst messages inside 24h if skewed forward past anchor.
          if (createdAt > BENCH_ANCHOR_NOW_MS) {
            createdAt = BENCH_ANCHOR_NOW_MS - rng.int(1_000, 60_000);
          }
        }
        if (i > 0 && createdAt < prevCreatedAt) {
          clockSkewInversions += 1;
        }
        prevCreatedAt = createdAt;

        const oversizedTarget = oversizedMap.get(i);
        let body: string | null;
        let bodyBytes: number;
        let bodySha256: string | null = null;
        let bodyRefOnly = 0;
        let previewText: string;

        if (oversizedTarget !== undefined) {
          const blobBuf = buildDeterministicBlobBuffer(msgId, oversizedTarget);
          const written = writeContentAddressedBlob(blobDir, blobBuf);
          body = null;
          bodyBytes = written.bytes;
          bodySha256 = written.sha256;
          bodyRefOnly = 1;
          previewText = `[refOnly blob ${written.sha256.slice(0, 12)} (${written.bytes} B)]`;
          oversizedMessages += 1;
          oversizedTotalBytes += written.bytes;
          if (written.bytes < oversizedMinBytes) oversizedMinBytes = written.bytes;
          if (written.bytes > oversizedMaxBytes) oversizedMaxBytes = written.bytes;
          oversizedMessageIds.push(msgId);
        } else {
          // Ensure recent-24h flood comfortably exceeds recent24hMinBytes.
          const medianBytes = inRecent24h ? 1_050 : 780;
          const targetBytes = rng.logNormalInt(medianBytes, 0.55, 96, 12_000);
          const text = buildDeterministicBody(msgId, targetBytes);
          body = text;
          bodyBytes = Buffer.byteLength(text, "utf8");
          previewText = text.slice(0, BODY_PREVIEW_MAX_BYTES);
        }

        totalMessageBodyBytes += bodyBytes;
        totalLogicalPayloadBytes += bodyBytes + 140;
        if (inRecent24h) {
          recent24hMessages += 1;
          recent24hBodyBytes += bodyBytes;
        }

        const requestId = `req-msg-${i}`;
        const idem = `${actorId}:message.post:${requestId}`;
        const logRes = insLog.run(commitTs, "message", msgId, 1, "upsert", idem) as { lastInsertRowid: number | bigint };
        const seq = Number(logRes.lastInsertRowid);

        insMessage.run(
          convId,
          seq,
          msgId,
          actorId,
          nodeId,
          msgClass,
          body,
          bodyBytes,
          bodySha256,
          bodyRefOnly,
          null,
          createdAt,
        );

        // Record atomic request_receipt for a substantial sample + duplicate replay pool.
        if (i < preset.duplicateCommands || i % 10 === 0) {
          insReceipt.run(actorId, "message.post", requestId, seq, msgId, commitTs);
          receiptCount += 1;
          if (sampleReceipts.length < preset.duplicateCommands) {
            sampleReceipts.push({ requesterId: actorId, requestId, expectedSeq: seq, idem });
          }
        }

        if (seq > convLastSeq[convIdx]!) {
          convLastSeq[convIdx] = seq;
          convLastMsgAt[convIdx] = commitTs;
          convLastMsgId[convIdx] = msgId;
          convPreview[convIdx] = previewText;
        }
        convMsgCount[convIdx] = (convMsgCount[convIdx] ?? 0) + 1;

        if (i % sampleMsgStride === 0) {
          sampleMessageIds.push(msgId);
          digest.update(`m:${msgId}:${convId}:${seq}:${createdAt}:${bodyBytes}:${bodyRefOnly}\n`);
        }
      }
    });
  }

  // Update conversation head rollups in one transaction.
  runImmediateTransaction(db, () => {
    const stmt = db.query(
      `UPDATE conversation
       SET last_seq = ?, last_message_id = ?, last_message_at = ?, message_count = ?, preview_text = ?
       WHERE id = ?`,
    );
    for (let i = 0; i < preset.conversations; i += 1) {
      if (convMsgCount[i]! > 0) {
        const convId = i === 0 ? hotConversationId : `conv-${String(i).padStart(5, "0")}`;
        stmt.run(
          convLastSeq[i]!,
          convLastMsgId[i]!,
          convLastMsgAt[i]!,
          convMsgCount[i]!,
          convPreview[i]!,
          convId,
        );
      }
    }
  });

  // 3. Seed Multi-flight Invocations, Deliveries, Decisions, Grants
  let flightCount = 0;
  let multiFlightInvocations = 0;
  const sampleInvocationIds: string[] = [];
  const sampleFlightIds: string[] = [];

  runImmediateTransaction(db, () => {
    for (let i = 0; i < preset.invocations; i += 1) {
      const invId = `inv-${String(i).padStart(6, "0")}`;
      const parentId = i > 0 && i % 5 === 0 ? `inv-${String(i - 1).padStart(6, "0")}` : null;
      const targetIdx = 1 + (i % Math.max(1, preset.actors - 1));
      const targetActorId = `actor-${String(targetIdx).padStart(5, "0")}`;
      const convIdx = i % preset.conversations;
      const convId = convIdx === 0 ? hotConversationId : `conv-${String(convIdx).padStart(5, "0")}`;
      const createdAt = recent24hStartMs + rng.int(0, DAY_MS - 1_000);
      const task = `Execute scoped task ${i} on ${convId}`;
      insInvocation.run(
        invId,
        parentId,
        "actor-operator",
        nodeIds[0]!,
        targetActorId,
        convId,
        sampleMessageIds[i % Math.max(1, sampleMessageIds.length)] ?? null,
        i % 2 === 0 ? "execute" : "consult",
        task,
        createdAt,
      );
      insLog.run(createdAt, "invocation", invId, 1, "upsert", null);
      totalLogicalPayloadBytes += 180 + task.length;

      // ~40% of invocations exercise retry lineage (2-4 flights per invocation).
      const attempts = rng.chance(0.4) ? rng.int(2, 4) : 1;
      if (attempts > 1) {
        multiFlightInvocations += 1;
      }
      for (let gen = 1; gen <= attempts; gen += 1) {
        const flightId = `flt-${String(i).padStart(6, "0")}-g${gen}`;
        const isLast = gen === attempts;
        const state = isLast ? FLIGHT_STATES[i % FLIGHT_STATES.length]! : "failed";
        const startedAt = createdAt + gen * 2_000;
        const updatedAt = startedAt + rng.int(500, 30_000);
        const completedAt = state === "completed" || state === "failed" ? updatedAt : null;
        const updates = isLast ? rng.int(2, 4) : 2;
        const resolution = JSON.stringify({ attempt: gen, harness: HARNESS_NAMES[i % HARNESS_NAMES.length] });
        insFlight.run(
          flightId,
          invId,
          gen,
          "actor-operator",
          targetActorId,
          state,
          state === "waiting" ? "actor-operator" : targetActorId,
          `Flight ${flightId} state=${state}`,
          resolution,
          startedAt,
          updatedAt,
          completedAt,
          updates,
        );
        insLog.run(updatedAt, "flight", flightId, updates, "upsert", null);
        flightCount += 1;
        totalLogicalPayloadBytes += 180 + resolution.length;
        if (sampleFlightIds.length < 256) {
          sampleFlightIds.push(flightId);
        }
      }

      if (sampleInvocationIds.length < 256) {
        sampleInvocationIds.push(invId);
      }
    }

    for (let i = 0; i < preset.deliveries; i += 1) {
      const delId = `del-${String(i).padStart(6, "0")}`;
      const targetIdx = 1 + (i % Math.max(1, preset.actors - 1));
      const targetActorId = `actor-${String(targetIdx).padStart(5, "0")}`;
      const state = i % 4 === 0 ? "pending" : i % 4 === 1 ? "leased" : "delivered";
      const createdAt = recent24hStartMs + rng.int(0, DAY_MS - 1_000);
      const leaseUntil = state === "pending" ? createdAt - 1_000 : BENCH_ANCHOR_NOW_MS + 60_000;
      insDelivery.run(
        delId,
        targetActorId,
        sampleMessageIds[i % Math.max(1, sampleMessageIds.length)] ?? null,
        sampleInvocationIds[i % Math.max(1, sampleInvocationIds.length)] ?? null,
        TRANSPORTS[i % TRANSPORTS.length]!,
        state,
        state === "leased" ? nodeIds[0]! : null,
        1 + (i % 3),
        leaseUntil,
        1 + (i % 3),
        createdAt,
        createdAt + 500,
      );
      insLog.run(createdAt + 500, "delivery", delId, 1, "upsert", null);
      totalLogicalPayloadBytes += 140;
    }

    for (let i = 0; i < preset.decisions; i += 1) {
      const decId = `dec-${String(i).padStart(5, "0")}`;
      const status = DECISION_STATUSES[i % DECISION_STATUSES.length]!;
      const createdAt = recent24hStartMs + rng.int(0, DAY_MS - 1_000);
      const optionsJson = JSON.stringify(["allow_once", "allow_scope", "deny"]);
      insDecision.run(
        decId,
        sampleFlightIds[i % Math.max(1, sampleFlightIds.length)] ?? null,
        "actor-operator",
        DECISION_KINDS[i % DECISION_KINDS.length]!,
        `Decision prompt ${i}`,
        optionsJson,
        "deny",
        status,
        status === "decided" ? "actor-operator" : null,
        status === "decided" ? "allow_once" : null,
        status === "decided" ? createdAt + 4_000 : null,
        createdAt,
      );
      insLog.run(createdAt, "decision", decId, 1, "upsert", null);
      totalLogicalPayloadBytes += 140 + optionsJson.length;
    }

    for (let i = 0; i < preset.grants; i += 1) {
      const grantId = `grt-${String(i).padStart(5, "0")}`;
      const subjectId = `actor-${String(1 + (i % Math.max(1, preset.actors - 1))).padStart(5, "0")}`;
      const createdAt = historyStartMs + rng.int(0, HISTORY_SPAN_MS - 1_000);
      const scopeJson = JSON.stringify({ tool: "shell", scope: `repo-${i % 10}` });
      const revokedAt = i % 5 === 0 ? createdAt + 3_600_000 : null;
      const expiresAt = i % 3 === 0 ? BENCH_ANCHOR_NOW_MS + 7 * DAY_MS : null;
      insGrant.run(grantId, subjectId, "permission_rule", scopeJson, "actor-operator", createdAt, expiresAt, revokedAt);
      insLog.run(createdAt, "grant", grantId, 1, "upsert", null);
      totalLogicalPayloadBytes += 120 + scopeJson.length;
    }
  });

  // 4. Verify idempotent duplicate command replay adds zero rows and returns original seq.
  const queries = new SpineBenchQueries(db, { blobDir });
  const logCountBefore = (db.query<{ c: number }>("SELECT COUNT(*) AS c FROM log").get()?.c) ?? 0;
  let duplicateReplaysChecked = 0;
  for (let i = 0; i < sampleReceipts.length; i += 1) {
    const sample = sampleReceipts[i]!;
    const res = queries.appendMessageImmediate({
      requesterId: sample.requesterId,
      requestId: sample.requestId,
      conversationId: hotConversationId,
      messageId: `dup-ignored-${i}`,
      actorId: sample.requesterId,
      originNodeId: nodeIds[0]!,
      messageClass: "agent",
      body: "duplicate retry payload",
      createdAt: BENCH_ANCHOR_NOW_MS,
      commitTs: BENCH_ANCHOR_NOW_MS,
    });
    if (!res.deduplicated || res.seq !== sample.expectedSeq) {
      throw new Error(
        `Idempotency violation for ${sample.requestId}: expected deduplicated seq=${sample.expectedSeq}, got seq=${res.seq} deduplicated=${res.deduplicated}`,
      );
    }
    duplicateReplaysChecked += 1;
  }
  const logCountAfter = (db.query<{ c: number }>("SELECT COUNT(*) AS c FROM log").get()?.c) ?? 0;
  const duplicateRowsAdded = logCountAfter - logCountBefore;

  const finalSeq = queries.readHead().seq;
  digest.update(
    `finalSeq:${finalSeq}:hot:${hotAssigned}:24h:${recent24hBodyBytes}:skew:${clockSkewInversions}:flights:${flightCount}\n`,
  );

  // Checkpoint WAL so on-disk DB size accurately reflects committed pages.
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");

  return {
    scale,
    seed,
    anchorNowMs: BENCH_ANCHOR_NOW_MS,
    seedDurationMs: Math.round((performance.now() - startMs) * 1000) / 1000,
    hotConversationId,
    counts: {
      nodes: preset.nodes,
      actors: preset.actors,
      endpoints: preset.endpoints,
      expiredEndpoints,
      activeEndpoints,
      conversations: preset.conversations,
      members: memberCount,
      messages: preset.messages,
      hotThreadMessages: hotAssigned,
      recent24hMessages,
      oversizedMessages,
      invocations: preset.invocations,
      multiFlightInvocations,
      flights: flightCount,
      deliveries: preset.deliveries,
      decisions: preset.decisions,
      grants: preset.grants,
      logRows: logCountAfter,
      receipts: receiptCount,
      duplicateReplaysChecked,
      duplicateRowsAdded,
    },
    tortureShapes: {
      recent24hBodyBytes,
      recent24hMinTargetBytes: preset.recent24hMinBytes,
      totalMessageBodyBytes,
      totalLogicalPayloadBytes,
      oversizedMinBytes: oversizedMessages > 0 ? oversizedMinBytes : 0,
      oversizedMaxBytes,
      oversizedTotalBytes,
      clockSkewedMessages,
      clockSkewInversions,
      expiredEndpointRatio: preset.endpoints > 0 ? expiredEndpoints / preset.endpoints : 0,
    },
    samples: {
      conversationIds: sampleConversationIds,
      messageIds: sampleMessageIds,
      oversizedMessageIds,
      actorIds: sampleActorIds,
      activeEndpointActorIds: [...activeEndpointActorSet],
      flightIds: sampleFlightIds,
      invocationIds: sampleInvocationIds,
      receipts: sampleReceipts,
    },
    finalSeq,
    digestSha256: digest.digest("hex"),
  };
}

export interface LegacySmokeFixture {
  runtime: InMemoryControlRuntime;
  hydrateDurationMs: number;
  hotConversationId: string;
  sampleMessageIds: string[];
  recent24hCutoffMs: number;
  messageCount: number;
}

/**
 * Populate the legacy `InMemoryControlRuntime` with the deterministic `smoke`
 * fixture so `gate:spine` can print side-by-side Legacy vs Spine numbers.
 */
export function buildLegacySmokeRuntime(seed = DEFAULT_BENCH_SEED): LegacySmokeFixture {
  const preset = SPINE_BENCH_PRESETS.smoke;
  const rng = new SeededPrng(seed);
  const recent24hStartMs = BENCH_ANCHOR_NOW_MS - DAY_MS;
  const historyStartMs = BENCH_ANCHOR_NOW_MS - HISTORY_SPAN_MS;
  const hotConversationId = "conv-hot-0000";

  const nodes: Record<string, NodeDefinition> = {};
  const actors: Record<string, ActorIdentity> = {};
  const agents: Record<string, AgentDefinition> = {};
  const endpoints: Record<string, AgentEndpoint> = {};
  const conversations: Record<string, ConversationDefinition> = {};
  const messages: Record<string, MessageRecord> = {};
  const invocations: Record<string, InvocationRequest> = {};
  const flights: Record<string, FlightRecord> = {};

  for (let i = 0; i < preset.nodes; i += 1) {
    const id = `node-${String(i).padStart(3, "0")}`;
    nodes[id] = {
      id,
      meshId: "mesh-bench",
      name: `bench-node-${i}`,
      advertiseScope: "mesh",
      registeredAt: historyStartMs + i * 1_000,
    };
  }

  for (let i = 0; i < preset.actors; i += 1) {
    const id = i === 0 ? "actor-operator" : `actor-${String(i).padStart(5, "0")}`;
    const nodeId = `node-${String(i % preset.nodes).padStart(3, "0")}`;
    if (i === 0) {
      actors[id] = { id, kind: "person", displayName: "Operator", handle: "operator" };
    } else {
      const agent: AgentDefinition = {
        id,
        kind: "agent",
        definitionId: id,
        displayName: `Agent ${i}`,
        handle: `agent-${i}`,
        agentClass: "builder",
        capabilities: ["chat", "invoke", "execute"],
        wakePolicy: "on_demand",
        homeNodeId: nodeId,
        authorityNodeId: nodeId,
        advertiseScope: "local",
      };
      actors[id] = agent;
      agents[id] = agent;
    }
  }

  const expiredTarget = Math.round(preset.endpoints * preset.expiredEndpointRatio);
  for (let i = 0; i < preset.endpoints; i += 1) {
    const id = `ep-${String(i).padStart(5, "0")}`;
    const agentId = `actor-${String(1 + (i % Math.max(1, preset.actors - 1))).padStart(5, "0")}`;
    const nodeId = `node-${String(i % preset.nodes).padStart(3, "0")}`;
    const isExpired = i < expiredTarget;
    endpoints[id] = {
      id,
      agentId,
      nodeId,
      harness: AGENT_HARNESSES[0],
      transport: "local_socket",
      state: isExpired ? "offline" : "idle",
      metadata: {
        lastSeenAt: isExpired ? BENCH_ANCHOR_NOW_MS - 3 * DAY_MS : BENCH_ANCHOR_NOW_MS - 10_000,
      },
    };
  }

  for (let i = 0; i < preset.conversations; i += 1) {
    const id = i === 0 ? hotConversationId : `conv-${String(i).padStart(5, "0")}`;
    const memberActor = `actor-${String(1 + (i % Math.max(1, preset.actors - 1))).padStart(5, "0")}`;
    conversations[id] = {
      id,
      kind: i === 0 ? "channel" : "direct",
      title: i === 0 ? "Hot Mega-Thread" : `Conversation ${i}`,
      visibility: "workspace",
      shareMode: "local",
      authorityNodeId: "node-000",
      participantIds: ["actor-operator", memberActor],
      createdAt: historyStartMs + i * 1_000,
    };
  }

  const recent24hCount = Math.round(preset.messages * preset.recent24hMessageRatio);
  const olderCount = preset.messages - recent24hCount;
  const oversizedCount = preset.oversizedSizesBytes.length;
  const oversizedMap = new Map<number, number>();
  for (let i = 0; i < preset.oversizedIn24hCount; i += 1) {
    const idx = olderCount + Math.floor(((i + 1) * recent24hCount) / (preset.oversizedIn24hCount + 1));
    // Cap individual inline legacy smoke strings at 512 KiB so smoke completes quickly while
    // still demonstrating the multi-megabyte 24h snapshot explosion.
    oversizedMap.set(idx, Math.min(preset.oversizedSizesBytes[i]!, 512 * KIB));
  }
  const olderOversized = oversizedCount - preset.oversizedIn24hCount;
  for (let i = 0; i < olderOversized; i += 1) {
    const idx = Math.floor(((i + 1) * olderCount) / (olderOversized + 1));
    oversizedMap.set(idx, Math.min(preset.oversizedSizesBytes[oversizedCount - 1 - i]!, 256 * KIB));
  }

  const sampleMessageIds: string[] = [];
  for (let i = 0; i < preset.messages; i += 1) {
    const inRecent24h = i >= olderCount;
    const convIdx = i < preset.hotThreadMessages
      ? 0
      : 1 + rng.zipfIndex(Math.max(1, preset.conversations - 1), 1.35);
    const convId = convIdx === 0 ? hotConversationId : `conv-${String(convIdx).padStart(5, "0")}`;
    const msgId = `msg-${String(i).padStart(7, "0")}`;
    const actorIdx = rng.zipfIndex(preset.actors, 1.5);
    const actorId = actorIdx === 0 ? "actor-operator" : `actor-${String(actorIdx).padStart(5, "0")}`;
    const createdAt = inRecent24h
      ? recent24hStartMs + Math.floor(((i - olderCount) / Math.max(1, recent24hCount)) * (DAY_MS - 1_000))
      : historyStartMs + Math.floor((i / Math.max(1, olderCount)) * (HISTORY_SPAN_MS - DAY_MS - 1_000));
    const targetBytes = oversizedMap.get(i) ?? rng.logNormalInt(inRecent24h ? 1_050 : 780, 0.55, 96, 8_000);
    messages[msgId] = {
      id: msgId,
      conversationId: convId,
      actorId,
      originNodeId: "node-000",
      class: "agent",
      body: buildDeterministicBody(msgId, targetBytes),
      visibility: "workspace",
      policy: "durable",
      createdAt,
    };
    if (i % 50 === 0) {
      sampleMessageIds.push(msgId);
    }
  }

  for (let i = 0; i < preset.invocations; i += 1) {
    const invId = `inv-${String(i).padStart(6, "0")}`;
    const targetAgentId = `actor-${String(1 + (i % Math.max(1, preset.actors - 1))).padStart(5, "0")}`;
    const createdAt = recent24hStartMs + rng.int(0, DAY_MS - 1_000);
    invocations[invId] = {
      origin: { source: "verified" },
      id: invId,
      requesterId: "actor-operator",
      requesterNodeId: "node-000",
      targetAgentId,
      conversationId: hotConversationId,
      action: "execute",
      task: `Task ${i}`,
      ensureAwake: true,
      stream: false,
      createdAt,
    };
    const fltId = `flt-${String(i).padStart(6, "0")}-g1`;
    flights[fltId] = {
      id: fltId,
      invocationId: invId,
      requesterId: "actor-operator",
      targetAgentId,
      state: i % 3 === 0 ? "running" : "completed",
      startedAt: createdAt,
      completedAt: i % 3 === 0 ? undefined : createdAt + 5_000,
    };
  }

  const startMs = performance.now();
  const runtime = new InMemoryControlRuntime(
    {
      nodes,
      actors,
      agents,
      endpoints,
      conversations,
      messages,
      invocations,
      flights,
    },
    { localNodeId: "node-000" },
  );
  const hydrateDurationMs = Math.round((performance.now() - startMs) * 1000) / 1000;

  return {
    runtime,
    hydrateDurationMs,
    hotConversationId,
    sampleMessageIds,
    recent24hCutoffMs: recent24hStartMs,
    messageCount: preset.messages,
  };
}
