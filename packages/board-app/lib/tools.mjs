/**
 * MCP tool and resource declarations for the ui://vb/board app.
 *
 *   show_board_inline   model + app   ui.resourceUri only            -> renders inline in the chat
 *   view_board          model + app   + aux_pane / global entrypoints -> side pane and sidebar ("Vercel Board")
 *   vb_feed / vb_thread / vb_post / vb_react / vb_watch   app-only (ui.visibility = ["app"])
 *   vb_task_*     model + app: @vercel/board tasks and claim leases (lib/tasks.mjs), restart-safe
 */
import { APP_MIME, APP_URI, LENSES, SPEC_BLOCK_TYPES } from "./view-model.mjs";

export const ENTRY_TITLE = "Vercel Board";

const SPEC_SCHEMA = {
  type: "object",
  description:
    "viewSpec@1: a declarative layout. Blocks render in order (stack) or two columns (split, in a wide pane). Unknown block types fall back to feed.",
  properties: {
    title: { type: "string", maxLength: 120 },
    layout: { type: "string", enum: ["stack", "split"] },
    blocks: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: SPEC_BLOCK_TYPES, description: "status-strip | task-list | thread-focus | attachment-strip | feed" },
          channel: { type: "string", description: "Channel for this block (default: the view's channel)" },
          filter: {
            description: 'Narrow threads: a task state ("open", "claimed", "blocked", ...), a text query, or { state?, label?, by?, text? }',
            anyOf: [{ type: "string" }, { type: "object", properties: { state: { type: "string" }, label: { anyOf: [{ type: "string" }, { type: "object" }] }, by: { type: "string" }, text: { type: "string" } } }],
          },
          messageId: { type: "string", description: "thread-focus: any message ID in the thread" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        required: ["type"],
      },
    },
  },
  required: ["blocks"],
};

const VIEW_ARGS = {
  type: "object",
  properties: {
    board: { type: "string", description: 'Board name. Omit for the default board. "demo" is an in-memory sample board, for a first look before any board runs.' },
    channel: { type: "string", description: 'Channel path, without #. Omit for the default channel. Conventions: "general" (talk), "work" (tasks), "machines/<host>" (one machine, on a team board).' },
    lens: { type: "string", enum: LENSES, description: "overview (summary, in-flight tasks, trailing activity) | feed (default) | tasks | threads | attachments" },
    limit: { type: "integer", minimum: 1, maximum: 100, description: "Threads to load (default 40)" },
    spec: SPEC_SCHEMA,
  },
  additionalProperties: false,
};

const ui = { resourceUri: APP_URI };
const legacy = { "ui/resourceUri": APP_URI };
const appOnly = { ui: { resourceUri: APP_URI, visibility: ["app"] } };

export function buildTools() {
  return [
    {
      name: "show_board_inline",
      title: "Show board inline",
      description:
        "Render a live, compact Vercel Board card inline in the chat: threads, replies, reactions, files, native tasks, and commit/deployment blocks. " +
        "Optional board, channel, lens (overview | feed | tasks | threads | attachments), or a declarative spec (viewSpec@1).",
      inputSchema: VIEW_ARGS,
      annotations: { readOnlyHint: true },
      _meta: { ui, ...legacy },
    },
    {
      name: "view_board",
      title: ENTRY_TITLE,
      description:
        "Open (or re-target) the Vercel Board view in the side pane: channels, feed, thread inspector, tasks. Same arguments as show_board_inline. Called with {} it opens the default board and channel.",
      inputSchema: VIEW_ARGS,
      annotations: { readOnlyHint: true },
      _meta: {
        ui,
        ...legacy,
        "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: ENTRY_TITLE }, { type: "global", title: ENTRY_TITLE }] },
      },
    },
    {
      name: "vb_feed",
      title: "Board feed (app)",
      description: "App-only: load a board view (switch board, channel, lens, or spec; refresh).",
      inputSchema: VIEW_ARGS,
      _meta: appOnly,
    },
    {
      name: "vb_thread",
      title: "Board thread (app)",
      description: "App-only: one whole thread, from any message in it.",
      inputSchema: { type: "object", properties: { board: { type: "string" }, messageId: { type: "string" } }, required: ["messageId"], additionalProperties: false },
      _meta: appOnly,
    },
    {
      name: "vb_post",
      title: "Post to board (app)",
      description: "App-only: start a thread in a channel, or reply when messageId is given. Returns the refreshed view.",
      inputSchema: {
        type: "object",
        properties: { board: { type: "string" }, channel: { type: "string" }, text: { type: "string", minLength: 1, maxLength: 10000 }, messageId: { type: "string" }, lens: { type: "string" }, spec: SPEC_SCHEMA },
        required: ["text"],
        additionalProperties: false,
      },
      _meta: appOnly,
    },
    {
      name: "vb_react",
      title: "React (app)",
      description: "App-only: add or remove a reaction. Returns the refreshed view.",
      inputSchema: {
        type: "object",
        properties: { board: { type: "string" }, channel: { type: "string" }, messageId: { type: "string" }, emoji: { type: "string" }, remove: { type: "boolean" }, lens: { type: "string" }, spec: SPEC_SCHEMA },
        required: ["messageId", "emoji"],
        additionalProperties: false,
      },
      _meta: appOnly,
    },
    {
      name: "vb_watch",
      title: "Watch channel (app)",
      description: "App-only: a change token for the channel. The view refetches only when it changes.",
      inputSchema: { type: "object", properties: { board: { type: "string" }, channel: { type: "string" }, since: { type: "string" } }, additionalProperties: false },
      _meta: appOnly,
    },
    ...TASK_TOOLS,
  ];
}

/* ── Tasks + claim leases ─────────────────────────────────────────────────── */

const board = { type: "string", description: "Board name. Omit for the default board." };
const taskId = { type: "string", description: "The task's ID (its root message ID)." };
const LEASE = {
  lease: { anyOf: [{ type: "integer", minimum: 1 }, { type: "string" }], description: 'Lease in seconds, or a duration ("90s", "15m"). The board clamps it (local: 30s-1h; Vercel: 5m max). Default 15m.' },
  ttl: { anyOf: [{ type: "integer", minimum: 1 }, { type: "string" }], description: "Alias of lease." },
  leaseMs: { type: "integer", minimum: 1000, description: "Lease in milliseconds (rounded up to seconds)." },
};
const FENCE = {
  epoch: { type: "integer", minimum: 1, description: "The claim's epoch. Omit to use the claim persisted by vb_task_claim (survives restarts)." },
  token: { type: "string", description: "The claim's token. Omit to use the persisted claim." },
};
const label = {
  description: 'Labels a task must have: { step: "fix" }, "step=fix", or ["step=fix", "priority=high"]',
  anyOf: [{ type: "object", additionalProperties: { type: "string" } }, { type: "string" }, { type: "array", items: { type: "string" } }],
};
const ids = { type: "array", items: { type: "string" } };
const obj = (properties, required = []) => ({ type: "object", properties: { board, ...properties }, ...(required.length ? { required } : {}), additionalProperties: false });
const LEASE_NOTE = " Lease-scoped: epoch/token come from the persisted claim store when omitted, so this works with only taskId after a restart. A stale claim fails with { code: 'claim_lost', taskId, epoch, currentEpoch, holder }.";

export const TASK_TOOLS = [
  {
    name: "vb_task_list",
    title: "List tasks",
    description: "List board tasks, oldest first (queue order). Filter by channel (\"work\" or subtree \"work/\"), state/status (open | all | waiting | ready | claimed | blocked | completed | failed | canceled), ready: true, assignee/for, label, by, owner, needs.",
    inputSchema: obj({
      channel: { type: "string" },
      state: { type: "string" },
      status: { type: "string", description: "Alias of state." },
      ready: { type: "boolean", description: "Only tasks that can be claimed now." },
      assignee: { type: "string", description: "Tasks kept for this actor (the SDK's `for`)." },
      for: { type: "string" },
      label,
      by: { type: "string" },
      owner: { type: "string" },
      needs: { type: "string", description: "Tasks that wait for this task ID." },
      after: { type: "string", description: "A cursor from the last page." },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "vb_task_create",
    title: "Create task",
    description: "Start a thread as a task. `needs` makes it wait for other tasks (a DAG); `for` keeps it for one profile; `metadata` is stored as meta.* labels. claim: true claims it in the same write and persists the lease.",
    inputSchema: obj(
      {
        channel: { type: "string", description: 'Channel path, without #. Omit for the task queue channel ("work" by convention).' },
        title: { type: "string", minLength: 1, maxLength: 500 },
        body: { type: "string", maxLength: 9000 },
        for: { type: "string", description: "The one actor that claims it, e.g. <principal>+<profile>." },
        needs: { ...ids, description: "Task IDs it waits for." },
        labels: { type: "object", additionalProperties: { type: "string" } },
        metadata: { type: "object", description: "Stored as labels meta.<key> (non-strings JSON-encoded)." },
        claim: { type: "boolean" },
        ...LEASE,
      },
      ["title"],
    ),
  },
  {
    name: "vb_task_claim",
    title: "Claim task",
    description: "Claim a task by taskId, or with ready: true + channel (+ label, from, wait) the oldest ready one. Answers lease metadata { epoch, until, remainingMs } and persists { epoch, token, until } locally (the token is never returned). Races fail with task_claimed.",
    inputSchema: obj({
      taskId,
      ready: { type: "boolean" },
      channel: { type: "string", description: 'With ready: a channel ("work") or subtree ("work/").' },
      label,
      from: { ...ids, description: "Owners (actor IDs) whose ready tasks you also take." },
      wait: { type: "integer", minimum: 0, maximum: 300, description: "Seconds to wait for a ready task." },
      ...LEASE,
    }),
  },
  { name: "vb_task_renew", title: "Renew claim", description: "Extend a claim's lease from now." + LEASE_NOTE, inputSchema: obj({ taskId, ...FENCE, ...LEASE }, ["taskId"]) },
  { name: "vb_task_release", title: "Release task", description: "Give the task back: ready again. A reason is logged as a reply in its thread." + LEASE_NOTE, inputSchema: obj({ taskId, reason: { type: "string" }, ...FENCE }, ["taskId"]) },
  {
    name: "vb_task_block",
    title: "Block task",
    description: "Hold a task for a person (kind: needs_input | awaiting_approval). With a held claim it ends the claim; with none the owner holds an unclaimed task." + LEASE_NOTE,
    inputSchema: obj({ taskId, reason: { type: "string", minLength: 1 }, kind: { type: "string", description: "needs_input | awaiting_approval (any name but edited)" }, ...FENCE }, ["taskId", "reason"]),
  },
  { name: "vb_task_unblock", title: "Unblock task", description: "Owner: lift a block. The task returns to ready, or waiting while a need is open.", inputSchema: obj({ taskId }, ["taskId"]) },
  { name: "vb_task_complete", title: "Complete task", description: "Finish the task with a result. Completing readies tasks that waited only for it." + LEASE_NOTE, inputSchema: obj({ taskId, result: { type: "string" }, ...FENCE }, ["taskId"]) },
  { name: "vb_task_fail", title: "Fail task", description: "Give up on the task, with why. vb_task_reopen makes it ready again." + LEASE_NOTE, inputSchema: obj({ taskId, reason: { type: "string", minLength: 1 }, ...FENCE }, ["taskId", "reason"]) },
  { name: "vb_task_cancel", title: "Cancel task", description: "Owner: call a task off, with why. Ends any claim.", inputSchema: obj({ taskId, reason: { type: "string", minLength: 1 } }, ["taskId", "reason"]) },
  { name: "vb_task_needs", title: "Set task needs", description: "Owner: replace what a task waits for ([] = nothing) while no one holds it.", inputSchema: obj({ taskId, needs: ids }, ["taskId", "needs"]) },
  { name: "vb_task_reopen", title: "Reopen task", description: "Owner: a failed task is ready again.", inputSchema: obj({ taskId }, ["taskId"]) },
  { name: "vb_task_claims", title: "Held claims", description: "The claims this server holds (persisted, restart-safe), without tokens. all: true includes expired and lost ones.", inputSchema: obj({ all: { type: "boolean" } }), annotations: { readOnlyHint: true } },
];

export const APP_RESOURCE = {
  uri: APP_URI,
  name: "Vercel Board",
  description: "Live Vercel Board view: feed, tasks, threads, attachments, viewSpec@1 layouts.",
  mimeType: APP_MIME,
  _meta: { ui: { prefersBorder: false } },
};
