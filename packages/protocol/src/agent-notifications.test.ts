import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import {
  agentNotificationActions,
  clampAgentNotification,
  collapseAgentNotification,
  nativeActorName,
  notificationPlainLine,
  notificationSenderLabel,
  sealedAgentNotification,
  type AgentNotification,
} from "./agent-notifications.js";

const base = {
  v: 1 as const,
  itemId: "item-1",
  sender: { name: "machiavelli", agentId: "agent.machiavelli" },
  project: "openscout",
  host: "studio",
  level: "active" as const,
  createdAt: 1,
};

describe("agent notifications", () => {
  test("collapses command approvals with action, target, intent, structured watch formatting, and word-boundary truncation", () => {
    const release: AgentNotification = {
      ...base,
      view: "turn.approve.command",
      command: "bash apps/ios/scripts/release.sh",
      why: "Ship the iOS build",
      risk: "high",
      canAlwaysAllow: true,
    };
    expect(collapseAgentNotification(release)).toEqual({
      title: "Run release.sh",
      subtitle: "machiavelli · openscout",
      body: "Ship the iOS build\nbash apps/ios/scripts/release.sh",
      headline: "Wants to run a command",
      category: "scout.approval",
      threadId: "scout.agent.agent.machiavelli",
      level: "active",
    });
    expect(sealedAgentNotification(release)).toMatchObject({ canAlwaysAllow: true });
    expect(agentNotificationActions(release)).toEqual(["approve", "deny"]);

    const collapse = (command: string, why?: string) =>
      collapseAgentNotification({ ...base, view: "turn.approve.command", command, ...(why ? { why } : {}) });

    const commandCases: Array<[string, string | undefined, Record<string, unknown>]> = [
      ["git push origin main", undefined, { title: "Push · main", headline: "Wants to push", body: "git push origin main" }],
      ["cd ~/dev/scout && git push -u origin fix/x", undefined, { title: "Push · fix/x", body: "git push -u origin fix/x", headline: "Wants to push" }],
      ["git -C /Users/demo/dev/scout push --force-with-lease origin feat/x", undefined, { title: "Force push · feat/x", body: "git push --force-with-lease origin feat/x", headline: "Wants to push" }],
      [`gh pr create --repo owner/scout --title "Add always-allow" --head feat/mobile-always --base main --body-file /tmp/pr-body.md`, "Open PR for review", { title: "Open PR · owner/scout", body: "Add always-allow\nfeat/mobile-always → main", headline: "Wants to open a pull request" }],
      ["gh pr create --draft --title 'Fix'", undefined, { title: "Draft PR · openscout", body: "Fix", headline: "Wants to open a pull request" }],
      ["gh pr merge 12 --squash --delete-branch", undefined, { title: "Merge PR #12 · openscout", body: "squash · delete branch", headline: "Wants to merge a pull request" }],
      ["GIT_TRACE=1 git commit -m 'Ship watch cards'", undefined, { title: "Commit · openscout", body: "Ship watch cards", headline: "Wants to commit" }],
      ["bun test", undefined, { title: "Run bun test", body: "bun test", headline: "Wants to run a command" }],
    ];
    for (const [command, why, expected] of commandCases) {
      expect(collapse(command, why)).toMatchObject(expected);
    }

    const longBody = collapse(`git push origin ${"feature/branch-name ".repeat(20)}`).body;
    expect(longBody.length).toBeLessThanOrEqual(160);
    expect(longBody.endsWith("…")).toBe(true);
    expect(longBody.startsWith("git push origin feature/branch-name")).toBe(true);
    expect(collapse("rm -rf *_tmp_*").body).toBe("rm -rf *_tmp_*");
    expect(collapse("git add .\ngit push").body).toBe("git add .; git push");
  });

  test("formats short sender labels, native harness actors, and missing host/project cleanly", () => {
    expect(notificationSenderLabel({ name: "pike.main.studio", code: "005" })).toBe("pike 005");
    expect(notificationSenderLabel({ name: "pike.main.studio" })).toBe("pike");
    expect(notificationSenderLabel({ name: "session-mwfxl324-wqoium.feat-canvas.studio", harness: "codex", code: "012" })).toBe("Codex 012");
    expect(notificationSenderLabel({ name: "session-mw00fkgt-qbus4s.studio", harness: "claude-code" })).toBe("Claude us4s");
    expect(notificationSenderLabel({ name: "session-mw00fkgt-qbus4s.studio" })).toBe("Agent us4s");
    expect(notificationSenderLabel({ name: "Release captain", code: "007" })).toBe("Release captain 007");
    expect(notificationSenderLabel({ name: "codex" })).toBe("Codex");
    expect(notificationSenderLabel({ name: "a-very-long-agent-handle-that-goes-on-and-on.main.host" }).length).toBeLessThanOrEqual(24);
    expect(nativeActorName("native:codex:abc")).toBe("Codex");
    expect(nativeActorName("agent.machiavelli")).toBeNull();

    expect(collapseAgentNotification({
      ...base,
      sender: { name: "native:claude:d158a9ca-2f1e-4c1a-9b7e-0c4b1f2a3d4e", agentId: "native:claude:d158a9ca-2f1e-4c1a-9b7e-0c4b1f2a3d4e" },
      view: "turn.approve.command",
      command: "rm -rf dist",
    })).toMatchObject({ title: "Delete files · openscout", subtitle: "Claude 3d4e · openscout", body: "rm -rf dist" });

    expect(collapseAgentNotification({
      ...base,
      sender: { name: "session-mwfxl324-wqoium.feat-canvas.studio", harness: "codex", code: "012" },
      project: "webshop",
      host: "studio",
      view: "turn.approve.command",
      command: "git status",
      why: "Show working tree status",
    })).toMatchObject({ title: "Run git status", subtitle: "Codex 012 · webshop", body: "Show working tree status\ngit status" });

    const ls: AgentNotification = { ...base, view: "turn.approve.command", command: "ls" };
    expect(collapseAgentNotification({ ...ls, host: undefined })).toMatchObject({ title: "Run ls", subtitle: "machiavelli · openscout", body: "ls" });
    expect(collapseAgentNotification({ ...ls, project: undefined }).subtitle).toBe("machiavelli · studio");
    expect(collapseAgentNotification({ ...ls, host: "  ", project: "  " })).toMatchObject({ subtitle: "machiavelli", body: "ls" });
  });

  test("collapses edit and tool approvals with reason before summary/files", () => {
    expect(collapseAgentNotification({ ...base, view: "turn.approve.edit", files: [{ path: "src/a.ts", added: 3, removed: 1 }] })).toMatchObject({
      title: "Edit a.ts",
      subtitle: "machiavelli · openscout",
      headline: "Wants to edit a.ts",
      body: "src/a.ts (+3 -1)",
    });
    expect(collapseAgentNotification({
      ...base,
      view: "turn.approve.edit",
      summary: "Rename the client",
      files: [{ path: "a.ts", added: 3, removed: 1 }, { path: "b.ts", added: 2, removed: 0 }],
    })).toMatchObject({ title: "Edit 2 files", body: "Rename the client\na.ts (+3 -1), b.ts (+2 -0)" });

    const tool: AgentNotification = { ...base, sender: { name: "Claude" }, view: "turn.approve.tool", tool: "EnterWorktree", summary: "target", why: "Creating an isolated workspace." };
    expect(sealedAgentNotification(tool).lockScreen).toMatchObject({
      title: "Allow EnterWorktree",
      subtitle: "Claude · openscout",
      body: "Creating an isolated workspace.\ntarget",
    });
    expect(collapseAgentNotification({ ...tool, why: undefined }).body).toBe("target");
    expect(required((clampAgentNotification({ ...tool, why: "x".repeat(1000) }) as typeof tool).why).length).toBeLessThanOrEqual(240);
  });

  test("collapses questions, asks, failures, work.done, and text updates with accurate actions", () => {
    const choice: AgentNotification = { ...base, view: "turn.question.choice", question: "Which client?", context: "Both support streaming.", options: ["In-process", "XPC"] };
    expect(collapseAgentNotification(choice)).toMatchObject({ body: "machiavelli · openscout\nWhich client?\nBoth support streaming.", category: "scout.question" });
    expect(agentNotificationActions(choice)).toEqual(["reply"]);

    expect(collapseAgentNotification({ ...base, level: "time-sensitive", view: "ask", note: "Ship to staging or prod?", reply: "required" }))
      .toMatchObject({ category: "scout.question", body: "machiavelli · openscout\nReply needed\nShip to staging or prod?" });

    expect(collapseAgentNotification({ ...base, view: "ask", note: "Write to /etc/hosts?", reply: "required", permission: true }).body)
      .toBe("machiavelli · openscout\nPermission requested\nWrite to /etc/hosts?");

    const markdownNote = [
      "## Fix how pushes read",
      "",
      "The operator raised this from the **lock screen**. Reuse the open issue,",
      "or file a new one with the observed evidence.",
      "",
      "## Setup",
      "- run `bun test`",
    ].join("\n");
    expect(collapseAgentNotification({ ...base, view: "ask", note: markdownNote, reply: "optional" }).body)
      .toBe("machiavelli · openscout\nInput welcome\nFix how pushes read");

    expect(collapseAgentNotification({ ...base, sender: { name: "pike" }, project: undefined, level: "passive", view: "turn.failed", error: "the operation timed out" }))
      .toMatchObject({ title: "Scout on studio", subtitle: "", threadId: "scout.agent.pike", body: "pike\nRun failed\nthe operation timed out" });

    const withLink: AgentNotification = { ...base, view: "work.done", summary: "Trimmed cache", artifacts: [{ kind: "pr", label: "PR", url: "https://x" }] };
    const withoutLink: AgentNotification = { ...base, view: "work.done", summary: "Trimmed cache" };
    expect(agentNotificationActions(withLink)).toEqual(["open_link", "open_chat"]);
    expect(agentNotificationActions(withoutLink)).toEqual(["open_chat"]);
    expect(collapseAgentNotification(withoutLink)).toMatchObject({ body: "machiavelli · openscout\nWork complete\nTrimmed cache" });

    expect(collapseAgentNotification({ ...base, level: "passive", view: "text", title: "Shared an update", body: "Done with the **pass**." }))
      .toMatchObject({ title: "Scout on studio", body: "machiavelli · openscout\nShared an update\nDone with the pass." });
  });

  test("sealing marks only time-sensitive notifications urgent and clamp bounds long fields and lists", () => {
    expect(sealedAgentNotification({ ...base, level: "time-sensitive", view: "ask", note: "Deploy?" }))
      .toMatchObject({ urgent: true, lockScreen: { level: "time-sensitive" } });
    expect(sealedAgentNotification({ ...base, view: "turn.approve.tool", tool: "Read" }))
      .toMatchObject({ urgent: false, lockScreen: { level: "active", title: "Allow Read", subtitle: "machiavelli · openscout", body: "" } });

    const clamped = clampAgentNotification({
      ...base,
      view: "turn.question.choice",
      question: "q".repeat(2000),
      options: Array.from({ length: 10 }, (_, i) => `option ${i}`),
    });
    if (clamped.view !== "turn.question.choice") throw new Error("view changed");
    expect(clamped.question.length).toBe(400);
    expect(clamped.question.endsWith("…")).toBe(true);
    expect(clamped.options).toHaveLength(6);
  });

  test("notificationPlainLine strips markdown, skips fences/rules, and truncates cleanly", () => {
    expect(notificationPlainLine("# **Ship** the [build](https://x.test) with `bun run ship`")).toBe("Ship the build with bun run ship");
    expect(notificationPlainLine("> - [ ] _review_ the diff")).toBe("review the diff");
    expect(notificationPlainLine("keep snake_case_names intact")).toBe("keep snake_case_names intact");
    expect(notificationPlainLine("\n---\n```sh\nrm -rf build\n```\nClean the build folder")).toBe("Clean the build folder");
    expect(notificationPlainLine("```sh\nrm -rf build\n```")).toBe("rm -rf build");

    const sentence = `Check the deploy before I go further. ${"More context follows here. ".repeat(10)}`;
    expect(notificationPlainLine(sentence, 60)).toBe("Check the deploy before I go further.");
    const cut = notificationPlainLine("word ".repeat(40), 30);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(30);
  });
});
