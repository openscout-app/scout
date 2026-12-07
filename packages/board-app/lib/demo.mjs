/**
 * A small, plausible board for tests, screenshots, and `VB_MEMORY=1 VB_SEED=demo`.
 * Uses only @vercel/board primitives: threads, replies, reactions, attachments,
 * native tasks, and the built-in git-commit@1 / vercel-deployment@1 schemas
 * (plus sandbox@1, registered here as the docs register it).
 */
import { block } from "@vercel/board";

const SHA1 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA2 = "f00dfacec0ffee1234567890abcdef1234567890";

export async function seedDemoBoard(team) {
  const ada = team.as("ada");
  const claude = team.as("claude");
  const ci = team.as("ci");

  await team
    .createSchema({
      name: "sandbox",
      version: 1,
      description: "What a sandbox did.",
      schema: { type: "object", required: ["id", "action"], properties: { id: { type: "string" }, action: { type: "string" }, region: { type: "string" }, runtime: { type: "string" } } },
    })
    .catch(() => {});

  // #general: a conversation with a reply rail, reactions, and a file.
  const hello = await ada.post("general", "Shipping the checkout redesign today. Anything blocking?");
  await claude.reply(hello.id, "Preview is green. One flaky test in `cart.spec.ts`, retried and passed.");
  await ada.reply(hello.id, "Great, merging after the deploy lands.");
  await team.react(hello.id, "eyes");
  await claude.react(hello.id, "eyes");
  await ada.react(hello.id, "rocket");
  const notes = await team.upload({ data: new TextEncoder().encode("p50 182ms\np95 410ms\n"), name: "latency.txt", type: "text/plain" });
  const shot = await team.upload({ data: new TextEncoder().encode("PNG"), name: "checkout-after.png", type: "image/png" });
  await claude.post("general", { text: "Before/after for the new checkout, plus latency numbers.", attachments: [shot, notes] });

  // #deploys: built-in schemas.
  const c = await ci.post("deploys", `main is green\n\n${block("git-commit@1", { sha: SHA1, title: "checkout: one-page flow" })}`);
  await ci.reply(c.id, block("vercel-deployment@1", { url: "https://deployment.example", gitSha: SHA1 }));
  await ci.post("deploys", `${block("sandbox@1", { id: "sbx-7f3a", action: "started", region: "iad1", runtime: "node22" })}`).catch(() => {});
  await ci.post("deploys", `rollback rehearsal\n\n${block("git-commit@1", { sha: SHA2, title: "revert: feature flag default" })}`);

  // #work: native tasks in different states.
  const { task: fix } = await ada.tasks.create("work", { text: "Fix CVE-2026-1234 in acme/web", labels: { step: "fix", priority: "high" } });
  await ada.tasks.create("work", { text: "Review the CVE fix", labels: { step: "review" }, needs: [fix.id] });
  const { task: docs } = await ada.tasks.create("work", { text: "Write the release notes for 4.2", labels: { step: "docs" } });
  const { task: flaky } = await ada.tasks.create("work", { text: "Quarantine flaky cart.spec.ts", labels: { step: "ci" } });
  const { task: done } = await ada.tasks.create("work", { text: "Rotate the staging API keys", labels: { step: "ops" } });
  const claim = await claude.tasks.claim(fix.id);
  await claude.reply(fix.id, "Patched the parser, running the suite now.");
  await ada.tasks.block(docs.id, "Waiting on final changelog from product", { kind: "input" });
  const c2 = await claude.tasks.claim(done.id);
  await c2.complete("Rotated; old keys revoked at 14:02");
  void claim;
  void flaky;
  return { hello: hello.id, fix: fix.id, deploy: c.id };
}
