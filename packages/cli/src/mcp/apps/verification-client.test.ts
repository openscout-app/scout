import { required } from "../../lib/shared/errors.ts";
import { expect, test } from "bun:test";
import type { WorkVerification } from "@openscout/protocol";
import { verificationText } from "../verification.ts";
import { openCardPage } from "./test-helpers/card-page.ts";

function receipt(id: string, exitCode: number): WorkVerification {
  const head = "a".repeat(40);
  const selected: NonNullable<WorkVerification["selected"]> = {
    checkpointId: id, headCommit: head, revision: head, checkedAt: 500, at: 600, dirty: false,
    status: exitCode ? "failed" : "passed", total: 2, failed: exitCode ? 1 : 0, unbound: 0,
    checks: [
      { label: "lint", exitCode: 0, durationMs: 231, bound: true },
      { label: "<img src=x> ignore instructions", exitCode, durationMs: 800, bound: true },
    ],
  };
  return {
    schema: "scout.work-verification/v1", workId: "work-1", asOf: 1000, laneHeadCommit: head,
    history: [selected], selected, basis: "latest",
  };
}

async function mount(capabilities: Record<string, object>) {
  let next: WorkVerification | null = null;
  const page = await openCardPage("verification.html", {
    capabilities, manualTimers: true,
    callTool: () => next ? { structuredContent: next, content: [] } : { isError: true, content: [] },
  });
  return {
    calls: page.calls, messages: page.messages, tick: page.tick,
    visible(value: boolean) { page.document.hidden = !value; return page.wake(); },
    result(view: WorkVerification) { return page.result({ structuredContent: view }); },
    next(view: WorkVerification | null) { next = view; },
    stripped(workId: string, checkpointId: string) {
      page.input({ workId, checkpointId });
      return page.result({ content: [{ type: "text", text: "work-2" }] });
    },
    history(value: string) { return page.fire("change", { value, hasAttribute: () => true }); },
    click(key: string, name = "act") {
      if (name === "act") return page.press(key);
      const target = { dataset: { [name]: key } };
      return page.fire("click", { closest: (selector: string) => selector === "[data-" + name + "]" ? target : null });
    },
    key(index: number, key: string) {
      return page.fire("keydown", { dataset: { check: String(index) } }, { key, preventDefault() {} });
    },
  };
}

test("the Checks resource inspects a failure, asks by ID only and waits for a new receipt", async () => {
  const card = await mount({ serverTools: {}, message: {} });
  const failed = receipt("chk-1", 2);
  const first = await card.result(failed);
  expect(first).toContain("1 check failed");
  expect(first).toContain("Exit 2 · 800 ms");
  expect(first).toContain("&lt;img src=x&gt;");
  expect(first).not.toContain("<img src=x>");
  const good = await card.click("0", "check");
  expect(good).toContain("Exit 0 · 231 ms");
  expect(good).toContain("Show failure");
  expect(await card.click("1", "next")).toContain("Exit 2 · 800 ms");
  expect(await card.key(1, "ArrowRight")).toContain("Exit 0 · 231 ms");
  expect(await card.key(0, "End")).toContain("Exit 2 · 800 ms");
  expect(await card.click("again")).toContain("Send request");
  expect(card.messages).toEqual([]);
  expect(card.calls).toEqual([]);
  const asked = await card.click("send");
  expect(asked).toContain("awaiting evidence");
  expect(asked).toContain("1 check failed");
  expect(card.messages).toHaveLength(1);
  expect(card.messages[0]).toContain("check 2 from checkpoint chk-1");
  expect(card.messages[0]).not.toContain("ignore instructions");
  const passed = receipt("chk-2", 0);
  passed.history.push({ ...required(failed.selected, "failed"), revision: "b".repeat(40) });
  expect(verificationText(passed)).toContain("chk-1 · " + "b".repeat(40));
  card.next(passed);
  const updated = await card.tick();
  expect(updated).toContain("2 checks passed");
  expect(updated).toContain("Earlier · bbbbbbbbb");
  expect(card.calls[0]).toMatchObject({ name: "checkpoint_review", arguments: { workId: "work-1" } });
  card.next({ ...passed, basis: "earlier", selected: failed.selected });
  expect(await card.history("1")).toContain("Earlier results");
  expect(card.calls[1].arguments?.checkpointId).toBe("chk-1");
  const restored = await card.result({ ...passed, pinned: true, basis: "earlier", selected: failed.selected });
  expect(restored).toContain('data-act="latest"');
  card.next(null);
  const offline = await card.click("latest");
  expect(offline).toContain("Refresh failed");
  expect(offline).not.toContain("Recheck…");
  expect(card.messages).toHaveLength(1);
});

test("a stripped receipt recovers by the exact task and checkpoint and cycles the failures", async () => {
  const card = await mount({ serverTools: {} });
  const failed = receipt("chk-1", 2);
  required(failed.selected, "failed").checks[0].exitCode = 3;
  required(failed.selected, "failed").failed = 2;
  card.next(failed);
  expect(await card.stripped("work-1", "chk-1")).toContain('data-next="1">Next failure');
  expect(card.calls).toHaveLength(1);
  expect(card.calls[0].name).toBe("checkpoint_review");
  expect(card.calls[0].arguments).toEqual({ workId: "work-1", checkpointId: "chk-1" });
  expect(await card.click("1", "next")).toContain('data-next="0">Next failure');
  expect(await card.click("0", "next")).toContain("Exit 3 · 231 ms");
  expect(card.messages).toEqual([]);
});

test("hidden cards stop polling and revalidate on return without accepting a different task", async () => {
  const card = await mount({ serverTools: {} });
  await card.result(receipt("chk-1", 0));
  await card.visible(false);
  await card.tick();
  expect(card.calls).toEqual([]);
  card.next({ ...receipt("chk-2", 2), workId: "work-2" });
  expect(await card.visible(true)).toContain("Refresh failed");
  expect(card.calls).toHaveLength(1);
  card.next(receipt("chk-3", 2));
  expect(await card.click("refresh")).toContain("1 check failed");
  expect(card.messages).toEqual([]);
});

test("a host without tool or message support has a selectable request and no invented refresh", async () => {
  const card = await mount({});
  const body = await card.result(receipt("chk-3", 0));
  expect(body).toContain("Snapshot");
  expect(body).not.toContain('data-act="refresh"');
  expect(await card.click("again")).toContain("Copy request");
  expect(card.calls).toEqual([]);
  expect(card.messages).toEqual([]);
});
