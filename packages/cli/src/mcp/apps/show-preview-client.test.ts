import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Run the shipped card and its bridge with a synthetic parent frame, not a browser.
async function previewCard() {
  const html = readFileSync(new URL("./html/show-preview.html", import.meta.url), "utf8");
  const script = html.match(/<script type="module">([\s\S]+?)<\/script>/u)?.[1];
  if (!script) throw new Error("Missing Show card script");
  const posted: Array<{ id?: number; method: string }> = [];
  const parent = { postMessage: (message: (typeof posted)[number]) => posted.push(message) };
  const root = { innerHTML: "", addEventListener() {} };
  let receive: (event: { source: unknown; data: unknown }) => void = () => { throw new Error("No card listener"); };
  runInNewContext(script, {
    window: { parent, addEventListener: (_: string, listener: typeof receive) => { receive = listener; } },
    document: { documentElement: { style: {}, setAttribute() {} }, getElementById: () => root, addEventListener() {} },
    URL, queueMicrotask, setTimeout, clearTimeout, requestAnimationFrame: () => 0, ResizeObserver: class { observe() {} },
  });
  async function send(message: object) {
    receive({ source: parent, data: { jsonrpc: "2.0", ...message } });
    await new Promise<void>(resolve => setImmediate(resolve));
    return root.innerHTML;
  }
  expect(posted[0].method).toBe("ui/initialize");
  await send({ id: posted[0].id, result: { hostCapabilities: { message: {}, openLinks: {} } } });
  expect(posted[1].method).toBe("ui/notifications/initialized");
  return {
    input: (args: object) => send({ method: "ui/notifications/tool-input", params: { arguments: args } }),
    result: (params: object) => send({ method: "ui/notifications/tool-result", params }),
    posted,
  };
}

const id = "cccccccc-1111-4222-8333-abcdef123456";
const receipt = { id, removed: true, changed: true, dryRun: false, count: 2 };

function expectNoReview(html: string) {
  expect(html).not.toMatch(/Preview|Looks good|Open page|data-feedback|<button|<img|c-code/u);
}

test("Show removal and restoration distinguish dry runs, changes and no-ops without offering review", async () => {
  const card = await previewCard();
  for (const [removed, dryRun, changed, outcome] of [
    [true, false, true, "Removed from Artifacts"],
    [false, false, true, "Restored to Artifacts"],
    [true, true, true, "Would remove from Artifacts"],
    [false, true, true, "Would restore to Artifacts"],
    [true, false, false, "Already removed"],
    [false, false, false, "Already visible"],
    [true, true, false, "Already removed"],
    [false, true, false, "Already visible"],
  ] as const) {
    // Replay the first two without input, as a host restoring the card might.
    if (dryRun || !changed) expectNoReview(await card.input({ [removed ? "remove" : "restore"]: id, dryRun }));
    const html = await card.result({ structuredContent: { ...receipt, removed, dryRun, changed } });
    expectNoReview(html);
    expect(html).toContain(outcome);
    expect(html).toContain(id);
    expect(html).toContain("2 items");
    expect(html.includes("Dry run")).toBe(dryRun);
    expect(html.includes("Applied")).toBe(changed && !dryRun);
    expect(html.includes("Unchanged")).toBe(!changed && !dryRun);
  }
  expect(card.posted).toHaveLength(2);
});

test("Show never treats a missing, mismatched or failed receipt as a publication or a success", async () => {
  const card = await previewCard();
  const missing = await card.result({});
  expectNoReview(missing);
  expect(missing).toContain("unavailable");
  for (const data of [
    {}, { ...receipt, changed: undefined }, { ...receipt, count: 0 }, { ...receipt, id: "other" },
    { ...receipt, dryRun: true }, { ...receipt, removed: false },
  ]) {
    await card.input({ remove: id });
    const html = await card.result({ structuredContent: data });
    expectNoReview(html);
    expect(html).toContain("not confirm");
  }
  await card.input({ remove: id });
  const failed = await card.result({ isError: true, content: [{ type: "text", text: "Not allowed" }], structuredContent: receipt });
  expectNoReview(failed);
  expect(failed).toContain("Not allowed");
  expect(failed).not.toContain("Removed");
});

test("the Show ID and review actions belong to the right result across publication, removal and Canvas", async () => {
  const card = await previewCard();
  await card.input({ path: "draft.txt", title: "Draft", questions: ["Ready?"] });
  const publication = { id, url: "https://example.test/show", initialPreview: { kind: "text", content: "Sample" } };
  const published = await card.result({ structuredContent: publication });
  for (const text of ["Draft", id, "Ready?", "Sample", "Looks good", "Open page"]) expect(published).toContain(text);
  expectNoReview(await card.input({ remove: id }));
  // Even if the host also supplies preview fields, this is a receipt.
  const removed = await card.result({ structuredContent: { ...publication, ...receipt, count: 1 } });
  expectNoReview(removed);
  expect(removed).toContain("Removed from Artifacts");
  expect(removed).toContain("1 item");
  expect(removed).not.toMatch(/Draft|Sample|Ready\?/u);
  const canvas = await card.result({ structuredContent: { title: "Canvas", audience: "Canvas", questions: ["Feedback?"] } });
  expect(canvas).toContain("Send to chat");
  expect(canvas).not.toContain(id);
  const legacy = await card.result({ structuredContent: { title: "Old report", id: "show" } });
  expect(legacy).toContain("Looks good");
  expect(legacy).not.toMatch(/Show ID|Open page|data-feedback/u);
  expect(card.posted).toHaveLength(2);
});

test("Show says who work was shared with, or why it was not", async () => {
  const card = await previewCard();
  const shown = { id, title: "Release", paths: ["a.png"], url: "http://127.0.0.1/show" };
  const shared = await card.result({ structuredContent: { ...shown, shared: { link: "https://openscout.app/shared/x/y", with: "everyone in <Design>", expires: null } } });
  expect(shared).toContain("Shared with everyone in &lt;Design&gt;"); expect(shared).toContain("Open shared link");
  const refused = await card.result({ structuredContent: { ...shown, shareError: "Nobody by that name is in this space." } });
  expect(refused).toContain("Not shared. Nobody by that name"); expect(refused).not.toContain("Open shared link");
});
