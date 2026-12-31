import { required } from "../../lib/shared/errors.ts";
import { afterEach, expect, test } from "bun:test";
import type { WorkHandoffOfferView, WorkHandoffView } from "@openscout/protocol";

import type { HandoffRead } from "../handoff-text.ts";
import { openCardPage, type CardPageHost } from "./test-helpers/card-page.ts";

const candidate = (id: string, over: object = {}) => ({ id, name: id[0].toUpperCase() + id.slice(1), label: `@${id}`, harness: "codex", model: null, project: "parser", state: "idle", ...over });

const view = (over: Partial<WorkHandoffView> = {}): WorkHandoffView => ({
  workId: "work-1", title: "Ship the <parser>", state: "working", lead: { id: "fabric", name: "Fabric", harness: "claude" }, claim: null, passes: 0,
  viewer: { id: "fabric", role: "lead", may: ["offer"] },
  context: [
    { id: "task", kind: "task", label: "The task", detail: "Ship the parser", required: true },
    { id: "progress:cp-1", kind: "progress", label: "Where it stands", detail: "Lexer done", required: true },
    { id: "verification:cp-1", kind: "verification", label: "Checks", detail: "2 of 2 checks passed at aaaaaaa." },
  ],
  contextHash: "hash-1", offer: null, candidates: [candidate("harper"), candidate("quill")], moreCandidates: false, ...over,
});
const offer = (over: Partial<WorkHandoffOfferView> = {}): WorkHandoffOfferView => ({
  id: "handoff-1", status: "pending", from: { id: "fabric", name: "Fabric", harness: "claude" }, to: { id: "harper", name: "Harper", harness: "codex" },
  offeredById: "fabric", offeredAt: Date.now() - 120_000, items: view().context.slice(0, 2),
  left: [{ id: "verification:cp-1", kind: "verification", label: "Checks" }], delivery: { state: "sent", flightId: "flt-1" }, flightState: "running", ...over,
});
const pending = (over: Partial<WorkHandoffOfferView> = {}) => view({ offer: offer(over), viewer: { id: "fabric", role: "lead", may: ["withdraw"] } });
const accepted = () => view({
  lead: { id: "harper", name: "Harper", harness: "codex" }, passes: 1, offer: offer({ status: "accepted", settledAt: Date.now() }),
  viewer: { id: "fabric", role: "other", may: [], cannotOffer: "Only Harper, who has the lead, can hand this on." },
});
const read = (handoff: WorkHandoffView | null, over: Partial<HandoffRead> = {}): HandoffRead => ({ senderId: "fabric", work: null, more: false, handoff, next: [], ...over });
const answer = (handoff: WorkHandoffView | null, over: Partial<HandoffRead> = {}) => ({ content: [{ type: "text", text: "Handoff" }], structuredContent: read(handoff, over) });

const open: Array<{ close(): void }> = [];
afterEach(() => { for (const page of open.splice(0)) page.close(); });
async function show(first: object, host: CardPageHost = {}) {
  const page = await openCardPage("handoff.html", { callTool: () => first, ...host });
  open.push(page);
  await page.result(first);
  return page;
}
const acts = (page: Awaited<ReturnType<typeof show>>) => page.calls.filter((call) => call.name === "scout_handoff_act").map((call) => call.arguments);

test("opening the card only reads, and picks nobody for the user", async () => {
  const page = await show(answer(view()));
  expect(page.calls.map((call) => call.name)).toEqual(["scout_handoff_snapshot"]);
  expect(page.messages).toEqual([]);
  expect(page.text()).toContain("Fabric has the lead In progress");
  expect(page.text()).toContain("Harper Idle · parser");
  expect(page.html()).toContain("Ship the &lt;parser&gt;");
  expect(page.html()).not.toContain(" checked data-h=\"to:");
  // Hand over does nothing until an agent is chosen.
  await page.press("hand");
  expect(acts(page)).toEqual([]);
});

test("the user picks an agent and the context, and the card offers exactly that once", async () => {
  let answers = 0;
  const page = await show(answer(view()), { callTool: (call) => {
    if (call.name === "scout_handoff_snapshot") return answer(view());
    if (++answers === 1) throw new Error("The host lost the answer");
    return answer(pending());
  } });
  await page.set("to:harper", {});
  expect(page.text()).toContain("What goes to Harper");
  expect(page.text()).toContain("Fabric keeps the lead until Harper accepts.");
  await page.set("item:verification:cp-1", { checked: false });
  await page.set("note", { value: "Mind the \"lexer\"" }, "input");
  // Required items have no control to leave them out.
  expect(page.html()).not.toContain('data-h="item:task"');

  await page.press("hand");
  expect(page.text()).toContain("it will not be sent twice");
  await page.press("hand");
  const [first, second] = acts(page);
  expect(first).toMatchObject({ action: "offer", workId: "work-1", to: "harper", leaveOut: ["verification:cp-1"], note: "Mind the \"lexer\"", contextHash: "hash-1" });
  expect(second).toEqual(first);
  expect(page.text()).toContain("Sent to Harper");
  expect(page.text()).toContain("Checks Not sent");
});

test("a refused offer shows the reason with what stands now, and a new click is a new request", async () => {
  const changed = view({ contextHash: "hash-2", context: [...view().context.slice(0, 2), { id: "verification:cp-2", kind: "verification", label: "Checks", detail: "1 of 2 checks passed at bbbbbbb." }] });
  const page = await show(answer(view()), { callTool: (call) => call.name === "scout_handoff_snapshot" ? answer(view())
    : { ...answer(changed), isError: true, content: [{ type: "text", text: "The work changed since you looked, so nothing was sent." }] } });
  await page.set("to:harper", {});
  await page.set("item:verification:cp-1", { checked: false });
  await page.press("hand");
  expect(page.text()).toContain("nothing was sent");
  expect(page.text()).toContain("1 of 2 checks passed at bbbbbbb.");
  await page.press("hand");
  const [first, second] = acts(page);
  expect(second).toMatchObject({ to: "harper", contextHash: "hash-2", leaveOut: ["verification:cp-2"] });
  expect(required(second, "second").requestId).not.toBe(required(first, "first").requestId);
});

test("a pending offer keeps the lead in place, says how far it got, and can be taken back", async () => {
  const page = await show(answer(pending()));
  expect(page.text()).toMatch(/Fabric has the lead Offered to Harper 2m ago/u);
  expect(page.text()).toContain("Harper Working");
  expect(page.text()).not.toMatch(/accepted|took/iu);
  await page.press("back");
  expect(acts(page)).toEqual([{ action: "withdraw", workId: "work-1", handoffId: "handoff-1" }]);

  for (const [over, says] of [
    [{ flightState: "queued" }, "Queued"], [{ flightState: "completed" }, "Awaiting a decision"], [{ flightState: "failed" }, "Stopped, no answer"],
    [{ delivery: { state: "sending" } }, "Sending"], [{ checkpointsSince: 2 }, "2 checkpoints since the offer, not sent."],
  ] as Array<[Partial<WorkHandoffOfferView>, string]>) expect((await show(answer(pending(over)))).text()).toContain(says);
  const uncertain = await show(answer(pending({ delivery: { state: "unknown" } })));
  expect(uncertain.text()).toContain("Delivery unconfirmed");
  expect(uncertain.text()).not.toMatch(/Not reached|Sent to Harper|Sending/);
  const lost = await show(answer(pending({ delivery: { state: "failed", reason: "Harper is offline." } })));
  expect(lost.text()).toContain("The offer did not reach Harper. Harper is offline.");
  expect(lost.text()).toContain("What the offer holds");
  expect(lost.text()).not.toContain("Sent to Harper");
});

test("the lead moves on the card only when the runtime reports the acceptance", async () => {
  let now = pending();
  const page = await show(answer(pending()), { callTool: () => answer(now) });
  expect(page.html()).not.toContain("h-took");
  // A poll that brings nothing new leaves the page alone.
  const before = { redraws: page.redraws(), calls: page.calls.length };
  await page.wake();
  expect(page.calls.length).toBeGreaterThan(before.calls);
  expect(page.redraws()).toBe(before.redraws);
  now = accepted();
  page.document.hidden = false;
  await page.wake();
  expect(page.text()).toContain("Harper has the lead Took over from Fabric just now");
  expect(page.text()).toContain("Only Harper, who has the lead, can hand this on.");
  expect(page.html()).toContain("h-took");
  // Settled: the card stops asking.
  const asked = page.calls.length;
  await page.wake();
  expect(page.calls).toHaveLength(asked);
  // Reopened later, the same offer has nothing left to animate.
  expect((await show(answer(accepted()))).html()).not.toContain("h-took");
});

test("a declined, withdrawn or lapsed offer says what happened and lets the lead choose again", async () => {
  for (const [over, says] of [
    [{ status: "declined", settledAt: Date.now(), reason: "On the release" }, "Harper declined just now: On the release"],
    [{ status: "withdrawn", settledAt: Date.now() }, "The offer to Harper was taken back just now."],
    [{ status: "lapsed", lapsedReason: "The work is in review." }, "The offer to Harper lapsed. The work is in review."],
  ] as Array<[Partial<WorkHandoffOfferView>, string]>) {
    const page = await show(answer(view({ offer: offer(over) })));
    expect(page.text()).toContain(says);
    expect(page.html()).toContain('data-h="to:quill"');
  }
});

test("an offer to this chat is answered by its own agent, not by the card", async () => {
  const mine = view({ offer: offer(), viewer: { id: "harper", role: "recipient", may: ["accept", "decline"], cannotOffer: "Only Fabric can." } });
  const page = await show(answer(mine, { currentDirectory: "/work" }));
  expect(page.text()).toContain("Offered to this chat 2m ago");
  await page.press("accept");
  expect(acts(page)).toEqual([]);
  expect(page.messages).toEqual(['Take the lead on Scout work item work-1. Call execute({"op":"handoff.accept","args":{"workId":"work-1","handoffId":"handoff-1"},"currentDirectory":"/work"})']);
  expect(page.text()).toContain("Fabric has the lead");
  await page.press("decline");
  expect(page.messages).toHaveLength(1);
});

test("a host without tool calls or messages gets the plain call", async () => {
  const chat = await show(answer(view()), { capabilities: { message: {} } });
  await chat.set("to:harper", {});
  await chat.press("hand");
  expect(chat.calls).toEqual([]);
  expect(chat.messages[0]).toContain('"op":"handoff.offer","args":{"workId":"work-1","to":"harper","contextHash":"hash-1"}');

  const bare = await show(answer(view()), { capabilities: {} });
  await bare.set("to:harper", {});
  expect(bare.html()).not.toContain('data-act="hand"');
  expect(bare.text()).toContain('execute({"op":"handoff.offer","args":{"workId":"work-1","to":"harper","contextHash":"hash-1"}})');
});

test("without one work item the card lists what this chat leads and is offered, and opens the one chosen", async () => {
  const work = [
    { workId: "work-2", title: "Review the lexer", state: "open", role: "recipient", updatedAt: Date.now(), offered: { id: "quill", name: "Quill" } },
    { workId: "work-1", title: "Ship the parser", state: "working", role: "lead", updatedAt: Date.now() },
  ] satisfies NonNullable<HandoffRead["work"]>;
  const page = await show(answer(null, { work }), { callTool: () => answer(view()) });
  expect(page.calls).toEqual([]);
  expect(page.text()).toMatch(/Offered to this chat 1 Review the lexer from Quill .* This chat leads 1 Ship the parser/u);
  await page.row("work-1");
  expect(page.calls).toEqual([{ name: "scout_handoff_snapshot", arguments: { workId: "work-1" } }]);
  expect(page.text()).toContain("Fabric has the lead");
  expect((await show(answer(null, { work: [] }))).text()).toContain("Nothing to hand on.");
});

test("more agents are one search away, and the chosen one stays in view", async () => {
  const many = Array.from({ length: 8 }, (_, index) => candidate(`agent${index}`));
  const page = await show(answer(view({ candidates: many, moreCandidates: true })), {
    callTool: (call) => answer(view(call.arguments?.query ? { candidates: [candidate("zed")] } : { candidates: many, moreCandidates: true })),
  });
  expect(page.html().match(/data-h="to:/gu)).toHaveLength(5);
  await page.set("to:agent1", {});
  await page.set("find", { value: "zed" }, "input");
  page.calls.length = 0;
  await page.enter("find");
  const found = page.html();
  expect(page.calls[0]).toEqual({ name: "scout_handoff_snapshot", arguments: { workId: "work-1", query: "zed" } });
  expect(found).toContain('data-h="to:zed"');
  expect(found).toContain('data-h="to:agent1"');
});

test("a failed read keeps the last state and says how old it is", async () => {
  const page = await show(answer(pending()), { callTool: () => { throw new Error("gone"); } });
  expect(page.text()).toMatch(/as of \d/u);
  expect(page.text()).toContain("Fabric has the lead");
  const down = await show({ isError: true, content: [{ type: "text", text: "fetch failed" }], _meta: { "openscout/runtime": "unavailable" } });
  expect(down.text()).toContain("Scout isn't running on this machine.");
});
