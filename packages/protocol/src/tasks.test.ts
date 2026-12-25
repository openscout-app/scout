import { expect, test } from "bun:test";
import { parseTaskSubject, taskNotificationPolicy, taskSubjectOf, validateTaskAsk, validateTaskReply, type ScoutTaskAsk } from "./tasks.js";

const ITEM = "a".repeat(64);
const SHOW = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
test("a show subject names one render of one page, on operator asks only", () => {
  const subject = { kind: "show" as const, itemId: ITEM, showId: SHOW };
  expect(parseTaskSubject(`show:${ITEM}:${SHOW}`)).toEqual(subject);
  for (const bad of ["", `show:${ITEM}`, `page:${ITEM}:${SHOW}`, `show:${ITEM}:${SHOW}:x`, `show:${SHOW}:${ITEM}`, `show:${ITEM.toUpperCase()}:${SHOW}`]) {
    expect(() => parseTaskSubject(bad)).toThrow("--subject takes show:<itemId>:<showId>");
  }
  expect(taskSubjectOf({ ...subject, extra: 1 })).toEqual(subject);
  expect(taskSubjectOf("show")).toBeUndefined();
  expect(taskSubjectOf({ kind: "show", itemId: ITEM })).toBeUndefined();
  expect(() => validateTaskAsk(task({ operator: true, subject }), {})).not.toThrow();
  expect(() => validateTaskAsk(task({ operator: true, options: ["ship", "cut"], subject }), {})).not.toThrow();
  expect(() => validateTaskAsk(task({ subject }), { to: "worker" })).toThrow("--subject requires --operator");
  expect(() => validateTaskAsk(task({ operator: true, subject: { ...subject, showId: "x" } }), {})).toThrow("--subject takes");
});

const task = (patch: Partial<ScoutTaskAsk> = {}): ScoutTaskAsk => ({ version: 1, ...patch });
const CALLBACK = "export default ({ result, scout }) => scout.open(result.files[0]);";
test.each([
  [{}, {}, "exactly one"],
  [{ operator: true }, { to: "worker" }, "exactly one"],
  [{ options: ["yes"] }, { to: "worker" }, "--option"],
  [{ operator: true, fyi: true, options: ["yes"] }, {}, "--option"],
  [{ permission: true }, { to: "worker" }, "--permission requires --operator"],
  [{ permission: true, because: "needs a deploy" }, { capability: true }, "--permission requires --operator"],
  [{ skill: "../secret" }, { to: "worker" }, "--skill takes a registered skill folder name"],
  [{ operator: true, skill: "review" }, {}, "--skill requires a new agent ask"],
  [{ because: "  " }, { to: "worker" }, "--because cannot be empty"],
  [{ fyi: true, ref: "task" }, {}, "--fyi"],
  [{ fyi: true, continue: "task" }, {}, "--fyi"],
  [{ fyi: true }, { capability: true }, "--fyi"],
  [{ cancel: true }, { to: "worker" }, "--cancel"],
  [{ defaultAction: "yes" }, { to: "worker" }, "--default-action"],
  [{ operator: true, fyi: true, defaultAction: "yes" }, {}, "--default-action"],
  [{}, { channel: "shared" }, "--channel"],
  [{ operator: true, defaultAction: "yes", options: ["no"] }, {}, "one of the options"],
  [{ operator: true, defaultAction: "yes", permission: true }, {}, "permission requests block"],
  [{ ref: "task" }, { execution: true }, "execution flags"],
  [{ fyi: true }, { to: "worker", execution: true }, "execution flags"],
  [{ continue: "task" }, { relation: true }, "--continue-for"],
  [{ operator: true, window: 10 }, {}, "--default-action"],
  [{ operator: true, window: 0 }, {}, "--window"],
  [{ operator: true, window: NaN }, {}, "--window"],
  [{ callback: { code: "  " } }, { to: "worker" }, "--callback takes a JavaScript module file"],
  [{ callback: "open" as never }, { to: "worker" }, "--callback takes a JavaScript module file"],
  [{ callback: { code: "x".repeat(16_001) } }, { to: "worker" }, "up to 16000 characters"],
  [{ callback: { code: CALLBACK }, fyi: true }, { to: "worker" }, "--callback belongs"],
  [{ callback: { code: CALLBACK }, ref: "task" }, {}, "--callback belongs"],
  [{ callback: { code: CALLBACK }, ref: "task", cancel: true }, {}, "--callback belongs"],
  [{ callback: { code: CALLBACK }, operator: true }, {}, "--callback belongs"],
  [{ callback: { code: CALLBACK }, fyi: true }, { channel: "shared" }, "--callback belongs"],
] as const)("invalid ask %# fails before effects", (patch, route, error) => {
  expect(() => validateTaskAsk(task(patch as Partial<ScoutTaskAsk>), route)).toThrow(error);
});
test.each([
  [{}, { to: "worker" }],
  [{}, { capability: true }],
  [{ ref: "task" }, {}],
  [{ ref: "task", cancel: true }, {}],
  [{ continue: "task" }, { execution: true }],
  [{ operator: true, notify: true }, {}],
  // A reason rides on any ask; --notify on an agent ask returns on acceptance.
  [{ because: "the release branch is red" }, { to: "worker" }],
  [{ because: "the release branch is red" }, { capability: true }],
  [{ because: "scope changed", ref: "task" }, {}],
  [{ because: "scope changed", continue: "task" }, {}],
  [{ because: "news", fyi: true }, { to: "worker" }],
  [{ operator: true, permission: true, because: "needs a deploy" }, {}],
  [{ notify: true }, { to: "worker" }],
  [{ notify: true }, { capability: true }],
  [{ operator: true, defaultAction: "yes", options: ["yes", "no"] }, {}],
  [{ operator: true, fyi: true, notify: true }, {}],
  [{ fyi: true }, { channel: "shared" }],
  [{ callback: { code: CALLBACK } }, { to: "worker" }],
  [{ callback: { code: CALLBACK } }, { capability: true }],
  [{ callback: { code: CALLBACK }, continue: "task" }, { execution: true }],
] as const)("valid ask %#", (patch, route) => {
  expect(() => validateTaskAsk(task(patch as Partial<ScoutTaskAsk>), route)).not.toThrow();
});
test.each([
  {},
  { ref: "task", to: "message" },
  { ref: "task", progress: true, failed: true },
  { ref: "task", progress: true, waitingOn: { kind: "question" as const, summary: "Which branch?" } },
  { ref: "task", failed: true, waitingOn: { kind: "question" as const, summary: "Which branch?" } },
  { to: "message", progress: true },
  { to: "message", failed: true },
  { to: "message", waitingOn: { kind: "question" as const, summary: "Which branch?" } },
  { ref: "task", waitingOn: { kind: "deploy" as never, summary: "Need deploy" } },
  { ref: "task", waitingOn: { kind: "question" as const, summary: "   " } },
  { ref: "task", waitingOn: { kind: "review" as const, summary: "x".repeat(501) } },
  { ref: "task", waitingOn: { kind: "permission" as const, summary: "Approve", requestRef: "" } },
])("invalid reply %#", reply => {
  expect(() => validateTaskReply(reply)).toThrow();
});
test.each([
  { ref: "task" },
  { to: "message" },
  { ref: "task", progress: true },
  { ref: "task", failed: true },
  { ref: "task", waitingOn: { kind: "question" as const, summary: "Which branch?", requestRef: "q-1" } },
  { ref: "task", waitingOn: { kind: "review" as const, summary: "Review the diff" } },
  { ref: "task", waitingOn: { kind: "permission" as const, summary: "Approve command", requestRef: "perm-1" } },
])("valid reply %#", reply => {
  expect(() => validateTaskReply(reply)).not.toThrow();
});
test("notification policy separates FYIs, interrupting questions and normal defaults", () => {
  expect(taskNotificationPolicy(task({ operator: true, fyi: true }))).toEqual({ requested: false, priority: "interrupting" });
  expect(taskNotificationPolicy(task({ operator: true, fyi: true, notify: true }))).toEqual({ requested: true, priority: "interrupting" });
  expect(taskNotificationPolicy(task({ operator: true }))).toEqual({ requested: true, priority: "interrupting" });
  expect(taskNotificationPolicy(task({ operator: true, defaultAction: "staging" }))).toEqual({ requested: true, priority: "normal" });
});
