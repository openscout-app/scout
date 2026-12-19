import { expect, test } from "bun:test";
import { workContext } from "./work-context.ts";

test("Work keeps task context through partial tail updates, never using a prompt as a label", () => {
  const receipt = { prompt: "Private instructions", flight: { metadata: {
    targetDisplayName: "Reviewer", harness: "claude", dispatchAck: { harness: "codex" },
  } } };
  const initial = workContext(receipt, null);
  expect(initial).toEqual({ title: null, targetDisplayName: "Reviewer", harness: "codex" });
  const lookup = workContext({ flight: { title: " Check routing ", metadata: { title: "Old" } } }, initial);
  expect(workContext({ title: " ", prompt: "Other" }, lookup)).toEqual({ ...initial, title: "Check routing" });
  expect(workContext({ flight: { metadata: { title: "From metadata" } } }, null).title).toBe("From metadata");
});
