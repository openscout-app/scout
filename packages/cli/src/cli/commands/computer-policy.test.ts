import { describe, expect, test } from "bun:test";
import { cloneDefaultComputerPolicy, evaluateComputerPolicy, applyComputerPolicyChange } from "@openscout/protocol";
import { createScoutOutput } from "../output.ts";
import type { ScoutCommandContext } from "../context.ts";
import { runComputerPolicyCommand, type ComputerPolicyHttpClient } from "./computer-policy.ts";

function makeContext(mode: "plain" | "json" = "plain") {
  const lines: string[] = [];
  const context: ScoutCommandContext = {
    env: {},
    cwd: process.cwd(),
    output: createScoutOutput(mode, (line) => { lines.push(line); }),
  } as unknown as ScoutCommandContext;
  return { context, lines };
}

describe("scout computer policy CLI", () => {
  test("show, check, allow, deny, propose, and reset talk to the Hub policy endpoints cleanly", async () => {
    let policy = cloneDefaultComputerPolicy();
    const proposals: Array<{ change: unknown; rationale: string; dryRun?: boolean }> = [];

    const client: ComputerPolicyHttpClient = {
      async getPolicy() { return policy; },
      async evaluate({ agent, capability, local, identityVerified }) {
        return { ...evaluateComputerPolicy(policy, { agent, local: local ?? true, identityVerified: identityVerified ?? true }, capability), dryRun: true };
      },
      async patchPolicy(change) {
        policy = applyComputerPolicyChange(policy, change);
        return policy;
      },
      async proposeChange(body) {
        proposals.push(body);
        if (body.dryRun) {
          const { kind: _, ...patch } = body.change;
          return { change: body.change, preview: { before: policy, after: applyComputerPolicyChange(policy, patch) } };
        }
        return {
          id: "prop-1",
          rationale: body.rationale,
          change: body.change,
          preview: {},
          state: "pending",
        };
      },
    };

    const show = makeContext("plain");
    await runComputerPolicyCommand(show.context, ["show"], client);
    expect(show.lines.join("\n")).toContain("Local defaults: agent_screen");

    // Check live_desktop default deny
    const prevExit = process.exitCode;
    const checkDeny = makeContext("json");
    await runComputerPolicyCommand(checkDeny.context, ["check", "--agent", "builder", "--capability", "live_desktop", "--json"], client);
    expect(JSON.parse(checkDeny.lines.join("\n"))).toMatchObject({ effect: "deny", capability: "live_desktop", agent: "builder" });
    expect(process.exitCode).toBe(1);
    process.exitCode = prevExit ?? 0;

    // Propose live_desktop allow
    const propose = makeContext("plain");
    await runComputerPolicyCommand(propose.context, [
      "allow", "--agent", "builder", "--capability", "live_desktop", "--propose", "--rationale", "Need live screen QA",
    ], client);
    expect(propose.lines.join("\n")).toContain("Proposed computer policy change (prop-1, state: pending)");
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.change).toMatchObject({
      kind: "computer-policy",
      upsertRule: { agent: "builder", effect: "allow", capabilities: ["live_desktop"] },
    });

    // Direct operator allow + check passes
    const allow = makeContext("plain");
    await runComputerPolicyCommand(allow.context, ["allow", "--agent", "builder", "--capability", "live_desktop"], client);
    expect(allow.lines.join("\n")).toContain("builder  allow  live_desktop");

    const checkAllow = makeContext("plain");
    await runComputerPolicyCommand(checkAllow.context, ["check", "--agent", "builder", "--capability", "live_desktop"], client);
    expect(checkAllow.lines.join("\n")).toContain("ALLOW  agent=builder  capability=live_desktop");

    // Reset restores defaults
    const reset = makeContext("plain");
    await runComputerPolicyCommand(reset.context, ["reset"], client);
    expect(reset.lines.join("\n")).toContain("Overrides:      (none)");
  });
});
