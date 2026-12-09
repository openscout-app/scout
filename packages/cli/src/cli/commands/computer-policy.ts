import {
  COMPUTER_POLICY_CAPABILITIES,
  normalizeComputerPolicyAgent,
  parseComputerPolicyCapability,
  type ComputerPolicy,
  type ComputerPolicyCapability,
  type ComputerPolicyChange,
  type ComputerPolicyEvaluation,
  type HubProposal,
} from "@openscout/protocol";
import { requestScoutBrokerJson, resolveBrokerControlUrl, ScoutBrokerHttpError } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const POLICY_HELP = `scout computer policy — inspect, test, propose, or update Scout Computer agent policy

Usage:
  scout computer policy [show] [--json]
  scout computer policy check --agent <id> --capability <cap> [--unverified] [--remote] [--json]
  scout computer policy allow --agent <id|*> --capability <cap[,cap...]> [--propose --rationale <text>] [--dry-run] [--json]
  scout computer policy deny  --agent <id|*> --capability <cap[,cap...]> [--propose --rationale <text>] [--dry-run] [--json]
  scout computer policy remove --agent <id|*> [--propose --rationale <text>] [--dry-run] [--json]
  scout computer policy reset [--propose --rationale <text>] [--dry-run] [--json]

Capabilities:
  agent_screen  Off-screen Agent Screen (drive leases with screen=agent; includes on-demand start & status)
  live_desktop  Operator's live desktop (drive leases with screen=live)

Default posture:
  Local agents allow agent_screen (still gated by Scout Computer's per-lease consent prompt)
  and deny live_desktop unless explicitly allowed. Exact-agent allow rules require a
  broker-verified session; unverified local terminals use "*" and localDefaults only.
  Remote, guest, mesh-peer, and forwarded callers are always denied.

Agents can read and dry-run freely (\`show\`, \`check\`, \`--dry-run\`) and submit structured
Hub proposals (\`--propose --rationale "..."\`) for operator approval. Direct writes require
local operator attribution.`;

export type ComputerPolicyHttpClient = {
  getPolicy(): Promise<ComputerPolicy>;
  evaluate(body: { agent: string; capability: ComputerPolicyCapability; local?: boolean; identityVerified?: boolean }): Promise<ComputerPolicyEvaluation & { dryRun: true }>;
  patchPolicy(change: ComputerPolicyChange): Promise<ComputerPolicy>;
  proposeChange(body: { change: { kind: "computer-policy" } & ComputerPolicyChange; rationale: string; dryRun?: boolean }): Promise<HubProposal | { change: unknown; preview: unknown }>;
};

function defaultHttpClient(env: Record<string, string | undefined>): ComputerPolicyHttpClient {
  const baseUrl = env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined;
  const req = <T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown) =>
    requestScoutBrokerJson<T>(baseUrl, path, {
      method,
      ...(body !== undefined ? { body } : {}),
      socketPath,
      signal: AbortSignal.timeout(8_000),
    });
  return {
    getPolicy: () => req<ComputerPolicy>("GET", "/v1/hub/computer-policy"),
    evaluate: (body) => req<ComputerPolicyEvaluation & { dryRun: true }>("POST", "/v1/hub/computer-policy/evaluate", body),
    patchPolicy: (change) => req<ComputerPolicy>("PATCH", "/v1/hub/computer-policy", change),
    proposeChange: (body) => req<HubProposal | { change: unknown; preview: unknown }>("POST", "/v1/hub/proposals", body),
  };
}

function formatBrokerError(error: unknown): ScoutCliError {
  if (error instanceof ScoutBrokerHttpError) {
    let parsed: { error?: string; detail?: string } | null = null;
    try { parsed = JSON.parse(error.body) as { error?: string; detail?: string }; } catch { parsed = null; }
    const code = parsed?.error ?? `http_${error.status}`;
    const detail = parsed?.detail ? `${parsed.detail} (${code})` : `Runtime rejected policy request (${code}).`;
    if (code === "operator_attribution_required") {
      return new ScoutCliError(`${detail}\nAgents cannot mutate policy directly; re-run with --propose --rationale "<reason>" to submit a Hub proposal for operator approval.`);
    }
    return new ScoutCliError(detail);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new ScoutCliError(`Could not reach the local Scout runtime for computer policy: ${message}`);
}

function renderPolicy(policy: ComputerPolicy): string {
  const lines = [
    "Scout Computer policy",
    `  Local defaults: ${policy.localDefaults.length > 0 ? policy.localDefaults.join(", ") : "(none)"}`,
    "  Remote / guest: deny (local only)",
  ];
  if (policy.rules.length === 0) {
    lines.push("  Overrides:      (none)");
  } else {
    lines.push("  Overrides:");
    for (const rule of policy.rules) {
      lines.push(`    ${rule.agent}  ${rule.effect}  ${rule.capabilities.join(", ")}`);
    }
  }
  return lines.join("\n");
}

function parseCapabilitiesFlag(raw: string | undefined): ComputerPolicyCapability[] {
  if (!raw?.trim()) {
    throw new ScoutCliError(`--capability is required (${COMPUTER_POLICY_CAPABILITIES.join(", ")})`);
  }
  const tokens = raw.split(",").map((part) => part.trim()).filter(Boolean);
  if (tokens.includes("all")) return [...COMPUTER_POLICY_CAPABILITIES];
  const seen = new Set<ComputerPolicyCapability>();
  for (const token of tokens) {
    try {
      seen.add(parseComputerPolicyCapability(token));
    } catch (error) {
      throw new ScoutCliError(error instanceof Error ? error.message : String(error));
    }
  }
  return COMPUTER_POLICY_CAPABILITIES.filter((cap) => seen.has(cap));
}

function parsePolicyFlags(args: string[]) {
  const flags: Record<string, string | boolean> = {};
  let help = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") { help = true; continue; }
    if (arg === "--json") continue;
    if (arg === "--propose" || arg === "--dry-run" || arg === "--remote" || arg === "--unverified") {
      flags[arg.slice(2)] = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = args[++i];
        if (!next || next.startsWith("--")) throw new ScoutCliError(`${arg} needs a value`);
        flags[arg.slice(2)] = next;
      }
      continue;
    }
    throw new ScoutCliError(`Unexpected argument for scout computer policy: ${arg}\n${POLICY_HELP}`);
  }
  return { flags, help };
}

export async function runComputerPolicyCommand(
  context: ScoutCommandContext,
  args: string[],
  httpClient?: ComputerPolicyHttpClient,
): Promise<void> {
  const action = args[0] && !args[0].startsWith("-") ? args[0] : "show";
  const rest = args[0] && !args[0].startsWith("-") ? args.slice(1) : args;
  if (action === "help" || action === "--help" || action === "-h") {
    context.output.writeText(POLICY_HELP);
    return;
  }
  const { flags, help } = parsePolicyFlags(rest);
  if (help) {
    context.output.writeText(POLICY_HELP);
    return;
  }

  const client = httpClient ?? defaultHttpClient(context.env);
  const str = (key: string) => (typeof flags[key] === "string" ? flags[key] : undefined);

  try {
    if (action === "show") {
      const policy = await client.getPolicy();
      context.output.writeValue(policy, renderPolicy);
      return;
    }

    if (action === "check") {
      const rawAgent = str("agent") ?? context.env.OPENSCOUT_AGENT?.trim() ?? "scout";
      let agent: string;
      try { agent = normalizeComputerPolicyAgent(rawAgent); }
      catch (error) { throw new ScoutCliError(error instanceof Error ? error.message : String(error)); }
      const caps = parseCapabilitiesFlag(str("capability"));
      const capability = caps[0]!;
      const result = await client.evaluate({
        agent,
        capability,
        local: flags.remote !== true,
        identityVerified: flags.unverified !== true,
      });
      context.output.writeValue(result, () =>
        `${result.effect.toUpperCase()}  agent=${result.agent}  capability=${result.capability}  reason=${result.reason}`,
      );
      if (result.effect !== "allow") process.exitCode = 1;
      return;
    }

    let change: ComputerPolicyChange;
    if (action === "allow" || action === "deny") {
      const rawAgent = str("agent");
      if (!rawAgent) throw new ScoutCliError(`scout computer policy ${action} requires --agent <id|*>`);
      let agent: string;
      try { agent = normalizeComputerPolicyAgent(rawAgent); }
      catch (error) { throw new ScoutCliError(error instanceof Error ? error.message : String(error)); }
      const capabilities = parseCapabilitiesFlag(str("capability"));
      change = { upsertRule: { agent, effect: action, capabilities } };
    } else if (action === "remove") {
      const rawAgent = str("agent");
      if (!rawAgent) throw new ScoutCliError("scout computer policy remove requires --agent <id|*>");
      let agent: string;
      try { agent = normalizeComputerPolicyAgent(rawAgent); }
      catch (error) { throw new ScoutCliError(error instanceof Error ? error.message : String(error)); }
      change = { removeAgent: agent };
    } else if (action === "reset") {
      change = { reset: true };
    } else {
      throw new ScoutCliError(`Unknown scout computer policy action: ${action}\n${POLICY_HELP}`);
    }

    if (flags["dry-run"] === true || flags.propose === true) {
      const rationale = str("rationale")?.trim() || (flags["dry-run"] ? "Dry-run computer policy preview" : "");
      if (flags.propose === true && !rationale) {
        throw new ScoutCliError("--propose requires --rationale <text>");
      }
      const response = await client.proposeChange({
        change: { kind: "computer-policy", ...change },
        rationale,
        ...(flags["dry-run"] === true ? { dryRun: true } : {}),
      });
      context.output.writeValue(response, () => {
        if ("id" in response) {
          return `Proposed computer policy change (${response.id}, state: ${response.state}). Approve in Scout Hub to apply.`;
        }
        const preview = response.preview as { after?: ComputerPolicy } | undefined;
        return preview?.after ? `[dry-run]\n${renderPolicy(preview.after)}` : "[dry-run] preview ready.";
      });
      return;
    }

    const updated = await client.patchPolicy(change);
    context.output.writeValue(updated, renderPolicy);
  } catch (error) {
    if (error instanceof ScoutCliError) throw error;
    throw formatBrokerError(error);
  }
}
