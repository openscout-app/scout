import { resolveCodexExecutableInventoryAsync } from "@openscout/agent-sessions/codex-executable";
import { CodexPolicyMismatch, CODEX_RUN_NO_MCP, inspectRestrictedCodexLaunch, normalizeCodexAppServerLaunchArgs } from "@openscout/agent-sessions/local";
import { scoutbotCodexLaunchArgs, scoutbotMcpConfig } from "@openscout/runtime/scoutbot-role";
import { GUIDE_CODEX_LOCKDOWN } from "./guide-agent.ts";

export async function codexCapabilityReport(currentDirectory: string, env: NodeJS.ProcessEnv) {
  const inventory = await resolveCodexExecutableInventoryAsync(env);
  const probe = { currentDirectory, env, codexExecutable: inventory.selectedPath };
  const roles = [
    { role: "Scoutbot", launchArgs: scoutbotCodexLaunchArgs(), profile: scoutbotMcpConfig() },
    { role: "Guide", ...GUIDE_CODEX_LOCKDOWN },
    { role: "Local run (no MCP)", ...CODEX_RUN_NO_MCP },
  ];
  const checks = await Promise.all(roles.map(async (policy) => {
    const { role, profile, launchArgs } = policy;
    const expected = {
      servers: profile ? ["scout_role"] : [],
      allowedTools: [...(profile?.enabledTools ?? [])].sort(),
      subagents: false,
      ...(profile ? { shell: false } : {}),
    };
    try {
      if (!profile && !policy.noMcp) {
        return { role, expected, observed: null, state: "impaired", findings: ["MCP isolation is missing"] };
      }
      const observed = await inspectRestrictedCodexLaunch(probe, normalizeCodexAppServerLaunchArgs([...launchArgs]), profile);
      const findings = [];
      if (observed.tools.some(t => /^(collaboration\.|multi_agent\.)|(^|\.)(spawn_agent|send_input|wait_agent|close_agent|resume_agent|list_agent_models)$/.test(t))) {
        findings.push("Native subagent tools present");
      }
      if (profile && observed.tools.some(t => /(^|\.)(exec_command|shell|shell_command|local_shell|write_stdin)$/.test(t))) {
        findings.push("Shell tools present");
      }
      if (JSON.stringify(expected.servers) !== JSON.stringify(observed.servers)) findings.push("Unexpected MCP servers");
      if (JSON.stringify(expected.allowedTools) !== JSON.stringify(observed.allowedTools)) findings.push("MCP allowlist differs");
      return { role, expected, observed, findings, state: findings.length ? "impaired" : "ready" };
    } catch (error) {
      // Never pass through CLI output or paths supplied by a third-party executable.
      const blocked = error instanceof CodexPolicyMismatch;
      return { role, expected, observed: null, state: blocked ? "impaired" : "inconclusive",
        findings: [blocked ? error.message : "Could not verify this launch. Check Codex version, MCP configuration and structured debug support."] };
    }
  }));
  const exitCode = checks.some(c => c.state === "impaired") ? 1 : checks.some(c => c.state === "inconclusive") ? 2 : 0;
  return { schema: "scout.doctor.capabilities/v1", harness: "codex", version: inventory.selected?.version ?? null,
    source: inventory.selected?.source ?? null, scope: "Launch preview in the selected directory. No model turn or MCP tool calls.", checks, exitCode };
}

export function renderCodexCapabilityReport(report: Awaited<ReturnType<typeof codexCapabilityReport>>) {
  const lines = [`Codex ${report.version ?? "(version unavailable)"} · ${report.source ?? "unresolved"}`, report.scope];
  for (const check of report.checks) {
    const mark = check.state === "ready" ? "OK" : check.state === "impaired" ? "FAIL" : "?";
    const observed = check.observed;
    const detail = check.findings.length ? check.findings.join(". ")
      : `no native subagents · ${observed?.servers.length ? "no shell · scout_role (" + observed.allowedTools.length + " allowed tools)" : "no MCP servers"}`;
    lines.push(`${mark}  ${check.role}  ${detail}`);
  }
  return lines.join("\n");
}
