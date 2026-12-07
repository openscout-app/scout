/**
 * Optional extension: renders `scout-task@1` blocks as a thin, architectural
 * Gen UI precision card inside the standalone Vercel Board viewer.
 * Core never imports this file; host apps opt in via `mountBoardView(el, { renderers: scoutRenderers })`.
 */
import { registerBlockRenderer } from "../lib/blocks.mjs";

const LABEL = {
  assigned: "Assigned",
  received: "Received",
  in_progress: "In progress",
  replied: "Replied",
  delivered: "Delivered",
  blocked: "Blocked",
};
const TONE = {
  assigned: "muted",
  received: "",
  in_progress: "accent",
  replied: "",
  delivered: "ok",
  blocked: "bad",
};
const STAGES = [
  { key: "assigned", num: "01", label: "Assigned" },
  { key: "received", num: "02", label: "Received" },
  { key: "replied", num: "03", label: "Replied" },
  { key: "delivered", num: "04", label: "Delivered" },
];
const STAGE_IDX = { assigned: 0, received: 1, in_progress: 2, replied: 2, delivered: 3, blocked: 2 };

function shortActor(v) {
  const s = String(v || "").trim();
  if (!s) return "";
  return s.replace(/^@[^/]+\//, "@");
}

export const scoutTask = {
  render(block, ui) {
    const d = block.data || {};
    const status = LABEL[d.status] ? d.status : "assigned";
    const idx = STAGE_IDX[status] ?? 0;
    const isBlocked = status === "blocked";
    const isDone = status === "delivered";
    const priority = d.priority ? String(d.priority).charAt(0).toUpperCase() + String(d.priority).slice(1).toLowerCase() : "";
    const req = shortActor(d.requester || d.from);
    const asg = shortActor(d.assignee || d.to);
    const route = req && asg ? `${ui.esc(req)} → ${ui.esc(asg)}` : ui.esc(req || asg);
    const note = d.delivery?.summary || d.receipt?.note || "";
    const checks = d.delivery?.checks || "";

    const subFor = (i) => {
      if (i === 0) return req || "assigned";
      if (i === 1) return asg || (idx >= 1 ? "acked" : "—");
      if (i === 2) {
        if (isBlocked) return "blocked";
        if (status === "in_progress") return "working";
        return idx >= 2 ? (asg || "replied") : "pending";
      }
      if (i === 3) return isDone ? (checks || "delivered") : "awaiting";
      return "";
    };

    const stagesHtml = STAGES.map((st, i) => {
      const state = isDone ? "done" : i < idx ? "done" : i === idx ? (isBlocked ? "blocked" : "active") : "pending";
      return `<div class="vb-rail-col" data-state="${state}">` +
        `<div class="vb-rail-track"><span class="vb-rail-node"></span><span class="vb-rail-seg"></span></div>` +
        `<div class="vb-rail-lbl"><span class="vb-rail-num">${st.num}</span>${st.label}</div>` +
        `<div class="vb-rail-sub">${ui.esc(subFor(i))}</div>` +
      `</div>`;
    }).join("");

    const rawJson = ui.esc(JSON.stringify(d, null, 2));
    const headLeft = ui.meta([
      d.taskId ? `<span class="vb-gtask-id">${ui.esc(d.taskId)}</span>` : `<span class="vb-gtask-id">scout-task@1</span>`,
      route,
    ]);
    const headRight = ui.dot(LABEL[status], TONE[status]);

    return (
      `<div class="vb-block vb-gtask" data-schema="scout-task@1" data-status="${status}">` +
        `<div class="vb-gtask-head">` +
          `<div class="vb-gtask-meta">${headLeft}</div>` +
          `<div class="vb-gtask-status">${headRight}</div>` +
        `</div>` +
        `<div class="vb-gtask-title">${ui.esc(d.title || "Untitled task")}</div>` +
        (note ? `<div class="vb-gtask-note">${ui.esc(note)}</div>` : "") +
        `<div class="vb-rail">${stagesHtml}</div>` +
        `<div class="vb-gtask-foot">` +
          `<span class="vb-gtask-tags">${ui.meta([`<span class="vb-mono">scout-task@1</span>`, priority ? `${ui.esc(priority)} priority` : ""])}</span>` +
          `<details class="vb-gjson"><summary>{ } JSON</summary><pre>${rawJson}</pre></details>` +
        `</div>` +
      `</div>`
    );
  },
  summarize: (b) => `scout-task ${b.data?.taskId || ""} ${b.data?.status || ""} ${b.data?.title || ""}`.replace(/\s+/g, " ").trim(),
};

export const scoutRenderers = { "scout-task@1": scoutTask };

export function registerScoutBlocks() {
  return registerBlockRenderer("scout-task@1", scoutTask);
}
