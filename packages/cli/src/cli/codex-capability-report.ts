import { resolveCodexExecutableInventoryAsync } from "@openscout/agent-sessions/codex-executable";
import { CodexPolicyMismatch, CODEX_RUN_NO_MCP, inspectRestrictedCodexLaunch, normalizeCodexAppServerLaunchArgs } from "@openscout/agent-sessions/local";
import { inspectCodexHooksTrust } from "@openscout/runtime/harnesses";
import { scoutbotCodexLaunchArgs, scoutbotMcpConfig } from "@openscout/runtime/scoutbot-role";
import { GUIDE_CODEX_LOCKDOWN } from "./guide/guide-agent.ts";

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
      hooks: false,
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
  const hooksTrust = inspectCodexHooksTrust(env.CODEX_HOME?.trim() || undefined);
  const exitCode = checks.some(c => c.state === "impaired") ? 1 : checks.some(c => c.state === "inconclusive") ? 2 : 0;
  return { schema: "scout.doctor.capabilities/v1", harness: "codex", version: inventory.selected?.version ?? null,
    source: inventory.selected?.source ?? null, scope: "Selected directory · resolved settings and native tool declarations only. No live thread, tool execution or model turn.",
    evidence: { configuration: "codex mcp list/get and features list", nativeTools: "codex debug prompt-input with MCP disabled",
      runtimeVerified: false }, hooksTrust, checks, exitCode };
}

export function renderCodexCapabilityReport(report: Awaited<ReturnType<typeof codexCapabilityReport>>) {
  const lines = [`Codex ${report.version ?? "(version unavailable)"} · ${report.source ?? "unresolved"}`, report.scope];
  const inventories = report.checks.flatMap(check => check.observed ? [check.observed.tools] : []);
  const shared = (inventories[0] ?? []).filter(tool => inventories.every(list => list.includes(tool)));
  const compact = (names: string[]) => names.map(name => name.replace(/^functions\.(exec\.)?/, "")).join(", ");
  for (const check of report.checks) {
    const mark = check.state === "ready" ? "OK" : check.state === "impaired" ? "FAIL" : "?";
    const observed = check.observed;
    if (check.findings.length || !observed) {
      lines.push(`${mark}  ${check.role}  ${check.findings.join(". ")}`);
      continue;
    }
    const mcp = observed.servers.length ? `scout_role (${observed.allowedTools.length} allowed tools)` : "no enabled MCP servers";
    const shell = "shell" in check.expected ? " or shell commands" : "";
    lines.push(`${mark}  ${check.role}  hooks off · ${mcp} · no native subagents${shell} declared`);
    const additional = observed.tools.filter(tool => !shared.includes(tool));
    if (additional.length) lines.push(`    Also declared · ${compact(additional)}`);
  }
  if (shared.length) {
    lines.push("Declared with MCP off in all inspected roles", "    " + compact(shared));
    lines.push("Tool declarations alone do not establish permission to write or run commands.");
  }
  if (report.hooksTrust?.hooksPresent) {
    lines.push(
      `Codex hooks: ${report.hooksTrust.entries.length} hook(s) in ${report.hooksTrust.hooksPath}`,
      ...report.hooksTrust.warnings.map((w) => `  ! ${w}`),
    );
  }
  return lines.join("\n");
}
