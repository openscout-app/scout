import { mobileCoordinationKind } from "../../core/mobile/coordination.ts";
import type { WebFleetActivity, WebFleetAsk, WebFleetState } from "../../shared/api/web.ts";
import { liveFleetRuns, queryFleet } from "../fleet.ts";
import { db, spineDb } from "../internal/db.ts";
import { metadataString, parseJson } from "../internal/parse.ts";
import { sqlPlaceholders } from "../internal/sql-helpers.ts";

type Message = {
  id: string;
  actor: string;
  conversation: string;
  metadata: string | null;
  room: string | null;
  excerpt: string;
};
type Metadata = Record<string, unknown>;
const activityKinds = new Set(["message_posted", "status_message", "invocation_recorded", "ask_opened", "agent_message"]);
const states = new Map([
  ["completed", "Completed"], ["failed", "Failed"], ["canceled", "Canceled"],
  ["blocked", "Waiting for a decision"], ["unblocked", "Answer received"],
]);

// Older lead deliveries have a scoped request id and Board room, but no
// structured events. Read the first task line only after verifying the source.
function legacyEvent(excerpt: string) {
  const match = /^- Task \S+ "([^"\r\n]{1,240})"( completed| failed| was canceled| waits on the operator|: the operator answered)/mu.exec(excerpt);
  if (!match) return [];
  const kind = match[2] === " was canceled" ? "canceled" : match[2] === " waits on the operator" ? "blocked"
    : match[2] === ": the operator answered" ? "unblocked" : match[2]!.trim();
  return [{ title: match[1], kind }];
}

function boardChannel(meta: Metadata, room: Metadata) {
  return metadataString(meta, "vercelBoardChannel") ?? metadataString(room, "vercelBoardChannel");
}

function boardActivity(kind: "board_task" | "board_update", message: Pick<Message, "excerpt">, meta: Metadata, room: Metadata) {
  const channel = boardChannel(meta, room);
  const label = (what: string) => channel ? `${channel} · ${what}` : what;
  if (kind === "board_task") {
    const task = metadataString(meta, "vercelBoardTaskTitle") ?? /^>[ \t]+([^\r\n]+)/mu.exec(message.excerpt)?.[1];
    return { kind, title: label("Task assigned"), summary: task?.slice(0, 200) ?? null };
  }
  const events = Array.isArray(meta.vercelBoardEvents) ? meta.vercelBoardEvents.slice(0, 3) : legacyEvent(message.excerpt);
  const updates = events.flatMap(event => {
    const status = states.get(event?.kind);
    const task = metadataString(event, "title")?.replace(/\s+/gu, " ").slice(0, 160);
    return status && task ? [{ status, task }] : [];
  });
  const count = typeof meta.vercelBoardEventCount === "number" ? meta.vercelBoardEventCount : updates.length;
  const title = count > 1 ? `${count} task updates` : updates[0]?.status ?? "Plan update";
  const summary = updates.map(u => count > 1 ? `${u.status} · ${u.task}` : u.task).join("\n");
  return { kind, title: label(title), summary: summary || null };
}

/** The requester authorized delivery. Only human-authored messages should
 * appear as their chat. Keep the raw activity history and routing untouched. */
export function mobileCoordinationActivity(activity: WebFleetActivity[]): WebFleetActivity[] {
  const ids = [...new Set(activity.flatMap(item => item.messageId && activityKinds.has(item.kind) ? [item.messageId] : []))];
  if (!ids.length) return activity;
  // One primary-key lookup per message in this bounded page, on the read
  // worker. Never join the whole activity history or ship raw messages.
  const spine = spineDb();
  const rows = (spine
    ? spine.prepare(`
        SELECT m.id, m.actor_id AS actor, m.conversation_id AS conversation,
               json_extract(m.data_json, '$.metadata') AS metadata,
               json_extract(c.data_json, '$.metadata') AS room,
               substr(COALESCE(m.body, ''), 1, 4096) AS excerpt
          FROM message m LEFT JOIN conversation c ON c.id = m.conversation_id
         WHERE m.id IN (${sqlPlaceholders(ids.length)})`).all(...ids)
    : db().prepare(`
        SELECT m.id, m.actor_id AS actor, m.conversation_id AS conversation,
               m.metadata_json AS metadata, c.metadata_json AS room, substr(m.body, 1, 4096) AS excerpt
          FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
         WHERE m.id IN (${sqlPlaceholders(ids.length)})`).all(...ids)
  ) as Message[];
  const messages = new Map(rows.map(row => [row.id, row]));
  const shown = new Set<string>();
  return activity.flatMap(item => {
    const message = item.messageId && messages.get(item.messageId);
    if (!message || !activityKinds.has(item.kind) || item.actorId !== message.actor || item.conversationId !== message.conversation) return [item];
    const meta = parseJson<Metadata>(message.metadata, {});
    if (!meta) return [item];
    const room = parseJson<Metadata>(message.room, {});
    const kind = mobileCoordinationKind(meta, room);
    if (!kind) return [item];
    const pointer = kind === "broker_notice" ? meta.channelPointer as Metadata | undefined : undefined;
    if (pointer) {
      const canonical = messages.get(metadataString(pointer, "messageId") ?? "");
      if (canonical && canonical.actor === message.actor && canonical.conversation === pointer.conversationId) return [];
    }
    if (shown.has(message.id)) return [];
    shown.add(message.id);
    const notice = kind !== "broker_notice" ? boardActivity(kind, message, meta, room) : {
      kind, title: pointer?.intent === "consult" ? "Routed a work request" : "Routed a message",
      summary: "The runtime notified the agent about a message in a channel.",
    };
    return [{
      ...item, ...notice, actorName: kind === "broker_notice" ? "Runtime" : "Board", actorId: null,
      actorHarness: null, actorModel: null, workspaceRoot: null, conversationId: null,
    }];
  });
}

// Work is paged independently from activity. Keep actual runs and their
// status, but never open the hidden delivery instructions as a conversation.
function mobileWork<T extends Pick<WebFleetAsk, "invocationId" | "task">>(asks: T[]) {
  if (!asks.length) return asks;
  const spine = spineDb();
  const rows = (spine
    ? spine.prepare(`
        SELECT i.id, json_extract(m.data_json, '$.metadata') AS metadata,
               json_extract(c.data_json, '$.metadata') AS room,
               substr(COALESCE(m.body, ''), 1, 4096) AS excerpt
          FROM invocation i JOIN message m ON m.id = i.message_id
            AND i.requester_id = m.actor_id AND i.conversation_id = m.conversation_id
          LEFT JOIN conversation c ON c.id = m.conversation_id
         WHERE i.id IN (${sqlPlaceholders(asks.length)})`).all(...asks.map(a => a.invocationId))
    : db().prepare(`
        SELECT i.id, m.metadata_json AS metadata, c.metadata_json AS room, substr(m.body, 1, 4096) AS excerpt
          FROM invocations i JOIN messages m ON m.id = i.message_id
            AND i.requester_id = m.actor_id AND i.conversation_id = m.conversation_id
          LEFT JOIN conversations c ON c.id = m.conversation_id
         WHERE i.id IN (${sqlPlaceholders(asks.length)})`).all(...asks.map(a => a.invocationId))
  ) as Omit<Message, "actor" | "conversation">[];
  const messages = new Map(rows.map(row => [row.id, row]));
  return asks.map(ask => {
    const message = messages.get(ask.invocationId);
    if (!message) return ask;
    const meta = parseJson<Metadata>(message.metadata, {});
    const room = parseJson<Metadata>(message.room, {});
    const kind = mobileCoordinationKind(meta, room);
    if (!kind) return ask;
    const task = kind === "broker_notice" ? "Runtime delivery"
      : [kind === "board_task" ? "Board" : "Board update", boardChannel(meta, room),
          boardActivity(kind, message, meta, room).summary].filter(Boolean).join(" · ");
    return { ...ask, task, conversationId: null };
  });
}

export function liveMobileRuns() {
  const runs = liveFleetRuns();
  const projects = new Map(runs.map(run => [run.agentId, run.workspaceRoot]));
  return { runs: mobileWork(runs), projects };
}

export function queryMobileFleet(options?: Parameters<typeof queryFleet>[0]): WebFleetState & { activityPageFull: boolean } {
  const activityLimit = options?.activityLimit ?? 80;
  const fleet = queryFleet({ ...options, activityLimit });
  // The phone shows a lower bound when the read stops inside its lookback
  // window. A full page of deliveries can shrink to just a few notices.
  const activityPageFull = activityLimit > 0 && fleet.activity.length >= activityLimit;
  const activity = mobileCoordinationActivity(fleet.activity);
  const split = fleet.activeAsks.length;
  const asks = mobileWork([...fleet.activeAsks, ...fleet.recentCompleted]);
  return { ...fleet, activeAsks: asks.slice(0, split), recentCompleted: asks.slice(split),
    activity, activityPageFull, totals: { ...fleet.totals, activity: activity.length } };
}
