import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { advisePermissions, type ContinuationPolicyFile } from "./continuation.js";

function withAuditFixture(
  entries: Array<Record<string, unknown>>,
  policy: ContinuationPolicyFile,
  run: (auditPath: string, policy: ContinuationPolicyFile) => void,
): void {
  const dir = mkdtempSync(join(tmpdir(), "openscout-advisor-"));
  const auditPath = join(dir, "continuation-audit.jsonl");
  try {
    writeFileSync(auditPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    run(auditPath, policy);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("advisePermissions", () => {
  const now = 1_800_000_000_000;
  const basePolicy: ContinuationPolicyFile = {
    version: 1,
    grants: [
      {
        scope: "project",
        path: "/work/app",
        level: "workspace",
        permissions: {
          allow: ["Bash(unused-tool:*)"],
        },
      },
    ],
  };

  test("clusters repeated built-in asks and workspace unknowns with two-prong recommendations", () => {
    const entries: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 4; i++) {
      const reqId = `ask-merge-${i}`;
      entries.push({
        at: now - 10_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `gh pr merge ${100 + i} --squash`,
        rule: "Bash(gh pr merge:*)",
        list: "ask",
        reason: "ask rule Bash(gh pr merge:*)",
      });
      entries.push({
        at: now - 9_000 + i * 100,
        decision: "answered",
        outcome: "answered",
        answer: "once",
        via: "ios",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `gh pr merge ${100 + i} --squash`,
        rule: "Bash(gh pr merge:*)",
        list: "ask",
        reason: "operator approved",
      });
    }
    for (let i = 0; i < 3; i++) {
      const reqId = `ask-gh-view-${i}`;
      entries.push({
        at: now - 8_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:claude",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `gh api repos/org/app/pulls/${i}`,
        rule: "mode:auto",
        list: "mode",
        reason: "workspace does not auto-continue unknown",
      });
      entries.push({
        at: now - 7_000 + i * 100,
        decision: "answered",
        outcome: "answered",
        answer: "once",
        via: "companion",
        requestId: reqId,
        backend: "native:claude",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `gh api repos/org/app/pulls/${i}`,
        rule: "mode:auto",
        list: "mode",
        reason: "operator approved",
      });
    }
    // Add an auto-approved entry to verify deflection rate calculation.
    entries.push({
      at: now - 5_000,
      decision: "approved",
      outcome: "approved",
      backend: "native:antigravity",
      projectRoot: "/work/app",
      tool: "Bash",
      command: "bun test",
      rule: "Bash(bun test:*)",
      list: "allow",
      reason: "allow rule Bash(bun test:*)",
    });

    withAuditFixture(entries, basePolicy, (auditPath, policy) => {
      const report = advisePermissions({ minAsks: 3 }, policy, auditPath, now);
      expect(report.summary.asked).toBe(7);
      expect(report.summary.answered).toBe(7);
      expect(report.summary.autoApproved).toBe(1);
      expect(report.summary.operatorApprovalRate).toBe(1);
      expect(report.summary.deflectionRate).toBe(0.125);
      expect(report.recommendations.length).toBe(2);

      const mergeRec = report.recommendations.find((r) => r.shape === "Bash(gh pr merge:*)");
      expect(mergeRec).toBeDefined();
      expect(mergeRec?.category).toBe("builtin-ask");
      expect(mergeRec?.safetyTier).toBe("workflow_publish");
      expect(mergeRec?.prongB.action).toBe("lift-ask-and-allow");
      expect(mergeRec?.prongB.removeFromAsk).toBe("Bash(gh pr merge:*)");
      expect(mergeRec?.prongB.rule).toBe("Bash(gh pr merge:*)");
      expect(mergeRec?.prongB.wouldPrevent).toBe(4);
      expect(mergeRec?.prongA.antigravity).toBeDefined();
      expect(mergeRec?.prongA.claudeCode).toContain("Bash(gh pr merge:*)");

      const ghApiRec = report.recommendations.find((r) => r.shape === "Bash(gh api)");
      expect(ghApiRec).toBeDefined();
      expect(ghApiRec?.category).toBe("workspace-unknown");
      expect(ghApiRec?.prongB.action).toBe("allow");
      expect(ghApiRec?.prongB.rule).toBe("Bash(gh api:*)");
      expect(ghApiRec?.prongB.wouldPrevent).toBe(3);

      // Stale explicit allow rule detection.
      expect(report.staleAllowRules).toEqual([
        { scope: "project:/work/app", list: "allow", rule: "Bash(unused-tool:*)" },
      ]);
    });
  });

  test("hard-excludes denied clusters, unanswered clusters, built-in denies, and secret touches", () => {
    const entries: Array<Record<string, unknown>> = [];
    // 1. Cluster with 1 denial among approvals -> excluded.
    for (let i = 0; i < 4; i++) {
      const reqId = `denied-cluster-${i}`;
      entries.push({
        at: now - 10_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `deploy-tool push --env staging-${i}`,
        rule: "mode:auto",
        list: "mode",
        reason: "workspace does not auto-continue unknown",
      });
      entries.push({
        at: now - 9_000 + i * 100,
        decision: "answered",
        outcome: "answered",
        answer: i === 3 ? "deny" : "once",
        via: "ios",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `deploy-tool push --env staging-${i}`,
        rule: "mode:auto",
        list: "mode",
        reason: i === 3 ? "operator denied" : "operator approved",
      });
    }
    // 2. Unanswered cluster -> excluded (no positive operator approval signal).
    for (let i = 0; i < 4; i++) {
      entries.push({
        at: now - 8_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: `unanswered-${i}`,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `some-unanswered-tool run ${i}`,
        rule: "mode:auto",
        list: "mode",
        reason: "workspace does not auto-continue unknown",
      });
    }
    // 3. Built-in deny family (rm -rf) even if somehow answered -> excluded.
    for (let i = 0; i < 3; i++) {
      const reqId = `rm-rf-${i}`;
      entries.push({
        at: now - 6_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `rm -rf /tmp/scratch-${i}`,
        rule: "mode:auto",
        list: "mode",
        reason: "workspace does not auto-continue unknown",
      });
      entries.push({
        at: now - 5_000 + i * 100,
        decision: "answered",
        outcome: "answered",
        answer: "once",
        via: "web",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `rm -rf /tmp/scratch-${i}`,
        rule: "mode:auto",
        list: "mode",
        reason: "operator approved",
      });
    }
    // 4. Secret file read (.env) -> excluded.
    for (let i = 0; i < 3; i++) {
      const reqId = `env-read-${i}`;
      entries.push({
        at: now - 4_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Read",
        command: "/work/app/.env",
        rule: "mode:auto",
        list: "mode",
        reason: "secret file",
      });
      entries.push({
        at: now - 3_000 + i * 100,
        decision: "answered",
        outcome: "answered",
        answer: "once",
        via: "web",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Read",
        command: "/work/app/.env",
        rule: "mode:auto",
        list: "mode",
        reason: "operator approved",
      });
    }

    // 5. Generic shell interpreter (bash) -> never blanket-allow.
    for (let i = 0; i < 3; i++) {
      const reqId = `bash-shell-${i}`;
      entries.push({
        at: now - 2_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `bash scripts/step-${i}.sh`,
        rule: "mode:auto",
        list: "mode",
        reason: "workspace does not auto-continue unknown",
      });
      entries.push({
        at: now - 1_000 + i * 100,
        decision: "answered",
        outcome: "answered",
        answer: "once",
        via: "web",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `bash scripts/step-${i}.sh`,
        rule: "mode:auto",
        list: "mode",
        reason: "operator approved",
      });
    }

    withAuditFixture(entries, basePolicy, (auditPath, policy) => {
      const report = advisePermissions({ minAsks: 3 }, policy, auditPath, now);
      expect(report.recommendations).toEqual([]);
    });
  });

  test("clusters outside-grant file operations into a grant-project recommendation and calibrates signals", () => {
    const entries: Array<Record<string, unknown>> = [];
    const paths = [
      "/var/data/shared-artifacts/deck-a/index.html",
      "/var/data/shared-artifacts/deck-b/style.css",
      "/var/data/shared-artifacts/deck-c/app.js",
    ];
    for (let i = 0; i < paths.length; i++) {
      const reqId = `outside-${i}`;
      entries.push({
        at: now - 10_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Edit",
        command: paths[i],
        rule: "mode:auto",
        list: "mode",
        reason: "no project continuation grant",
      });
      entries.push({
        at: now - 9_000 + i * 100,
        decision: "answered",
        outcome: "answered",
        answer: "once",
        via: "companion",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool: "Edit",
        command: paths[i],
        rule: "mode:auto",
        list: "mode",
        reason: "operator approved",
      });
    }
    // 5 high-noise signal holds all approved -> flags high-noise candidate.
    for (let i = 0; i < 5; i++) {
      const reqId = `sig-${i}`;
      entries.push({
        at: now - 5_000 + i * 100,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:codex",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `gh issue list --limit ${i + 1}`,
        rule: "mode:auto",
        list: "mode",
        signal: "trifecta",
        held: true,
        reason: "held by signal trifecta",
      });
      entries.push({
        at: now - 4_000 + i * 100,
        decision: "answered",
        outcome: "answered",
        answer: "once",
        via: "web",
        requestId: reqId,
        backend: "native:codex",
        projectRoot: "/work/app",
        tool: "Bash",
        command: `gh issue list --limit ${i + 1}`,
        rule: "mode:auto",
        list: "mode",
        signal: "trifecta",
        held: true,
        reason: "operator approved",
      });
    }

    withAuditFixture(entries, basePolicy, (auditPath, policy) => {
      const report = advisePermissions({ minAsks: 3 }, policy, auditPath, now);
      const grantRec = report.recommendations.find((r) => r.category === "outside-grant");
      expect(grantRec).toBeDefined();
      expect(grantRec?.prongB.action).toBe("grant-project");
      expect(grantRec?.prongB.project).toBe("/var/data/shared-artifacts");
      expect(grantRec?.prongB.wouldPrevent).toBe(3);

      const sigRec = report.recommendations.find((r) => r.category === "signal");
      expect(sigRec?.prongA.codex).toContain("prefix_rule");

      const trifecta = report.signals.find((s) => s.signal === "trifecta");
      expect(trifecta).toBeDefined();
      expect(trifecta?.yes).toBe(5);
      expect(trifecta?.no).toBe(0);
      expect(trifecta?.note).toContain("High-noise candidate");
    });
  });

  test("refuses secret/home outside-grants, blanket interpreters, operator-written asks, and chained command inflation", () => {
    const home = homedir();
    const entries: Array<Record<string, unknown>> = [];
    const pushApprovedAsk = (reqId: string, tool: string, command: string, extra: Record<string, unknown> = {}) => {
      entries.push({
        at: now - 5_000 + entries.length * 10,
        decision: "asked",
        outcome: "asked",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool,
        command,
        rule: "mode:auto",
        list: "mode",
        reason: "workspace does not auto-continue unknown",
        ...extra,
      });
      entries.push({
        at: now - 4_000 + entries.length * 10,
        decision: "answered",
        outcome: "answered",
        answer: "once",
        via: "ios",
        requestId: reqId,
        backend: "native:antigravity",
        projectRoot: "/work/app",
        tool,
        command,
        rule: "mode:auto",
        list: "mode",
        reason: "operator approved",
        ...extra,
      });
    };

    // 1. Secret outside-grant paths (~/.ssh/config, ~/.aws/credentials) -> MUST be excluded.
    for (let i = 0; i < 3; i++) {
      pushApprovedAsk(`ssh-${i}`, "Edit", join(home, ".ssh", "config"), { reason: "no project continuation grant" });
      pushApprovedAsk(`aws-${i}`, "Edit", join(home, ".aws", "credentials"), { reason: "no project continuation grant" });
      // Direct $HOME file -> MUST NOT grant $HOME itself.
      pushApprovedAsk(`home-${i}`, "Edit", join(home, `note-${i}.txt`), { reason: "no project continuation grant" });
    }
    // 2. General-purpose interpreters and bare `bun` -> MUST be excluded.
    for (let i = 0; i < 3; i++) {
      pushApprovedAsk(`py-${i}`, "Bash", `python3 -c "print(${i})"`);
      pushApprovedAsk(`node-${i}`, "Bash", `node -e "console.log(${i})"`);
      pushApprovedAsk(`bun-eval-${i}`, "Bash", `bun -e "console.log(${i})"`);
      pushApprovedAsk(`npx-${i}`, "Bash", `npx demo-cli ${i}`);
      pushApprovedAsk(`find-${i}`, "Bash", `find . -name '*.ts'`);
    }
    // 3. Operator-written ask rule -> MUST NOT suggest lifting it.
    for (let i = 0; i < 3; i++) {
      pushApprovedAsk(`op-ask-${i}`, "Bash", `custom-deploy push ${i}`, {
        rule: "Bash(custom-deploy:*)",
        list: "ask",
        reason: "ask rule Bash(custom-deploy:*)",
      });
    }
    // 4. Chained commands -> MUST NOT inflate single-command Bash(git status).
    for (let i = 0; i < 3; i++) {
      pushApprovedAsk(`chain-${i}`, "Bash", `git status && git push origin feat-${i}`);
    }
    // 5. Built-in ask with 2 single commands + 1 compound command -> wouldPrevent MUST be 2 (not 3).
    pushApprovedAsk("merge-single-1", "Bash", "gh pr merge 1 --squash", {
      rule: "Bash(gh pr merge:*)",
      list: "ask",
      reason: "ask rule Bash(gh pr merge:*)",
    });
    pushApprovedAsk("merge-single-2", "Bash", "gh pr merge 2 --squash", {
      rule: "Bash(gh pr merge:*)",
      list: "ask",
      reason: "ask rule Bash(gh pr merge:*)",
    });
    pushApprovedAsk("merge-compound-3", "Bash", "gh pr merge 3 --squash && echo done", {
      rule: "Bash(gh pr merge:*)",
      list: "ask",
      reason: "ask rule Bash(gh pr merge:*)",
    });
    // 6. Specific subcommand `bun install` -> STILL recommended.
    for (let i = 0; i < 3; i++) {
      pushApprovedAsk(`bun-install-${i}`, "Bash", `bun install --frozen-lockfile`);
    }

    const customPolicy: ContinuationPolicyFile = {
      version: 1,
      grants: [{ scope: "project", path: "/work/app", level: "workspace" }],
      permissions: {
        ask: ["Bash(custom-deploy:*)", "Bash(gh pr merge:*)"],
      },
    };

    withAuditFixture(entries, customPolicy, (auditPath, policy) => {
      const report = advisePermissions({ minAsks: 3 }, policy, auditPath, now, "/custom/policy.json");
      const shapes = report.recommendations.map((r) => r.shape);
      expect(shapes).toContain("Bash(gh pr merge:*)");
      expect(shapes).toContain("Bash(bun install)");
      expect(shapes).not.toContain("Bash(python3)");
      expect(shapes).not.toContain("Bash(node)");
      expect(shapes).not.toContain("Bash(bun)");
      expect(shapes).not.toContain("Bash(npx)");
      expect(shapes).not.toContain("Bash(find)");
      expect(shapes).not.toContain("Bash(custom-deploy:*)");
      expect(shapes).not.toContain("Bash(git status)");
      expect(report.recommendations.some((r) => r.category === "outside-grant")).toBe(false);

      const mergeRec = report.recommendations.find((r) => r.shape === "Bash(gh pr merge:*)");
      expect(mergeRec?.askedCount).toBe(3);
      expect(mergeRec?.prongB.wouldPrevent).toBe(2);
    });
  });
});
