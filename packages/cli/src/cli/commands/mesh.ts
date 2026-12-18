import type { ScoutCommandContext } from "../context.ts";
import {
  loadMeshStatus,
  loadMeshDoctorReport,
  runMeshDiscover,
  runMeshJoin,
  runMeshLeave,
  runMeshPing,
  loadMeshNodes,
} from "../../lib/core/mesh/service.ts";
import {
  renderMeshStatus,
  renderMeshDoctor,
  renderMeshDiscover,
  renderMeshJoin,
  renderMeshPing,
  renderMeshNodes,
} from "../../lib/ui/terminal/mesh.ts";
import {
  runMeshCardCommand,
  runMeshEnrollCommand,
  runMeshGrantCommand,
  runMeshPeersCommand,
  runMeshRestoreCommand,
  runMeshRevokeCommand,
  runMeshTrustCommand,
} from "./mesh-trust.ts";

import { resolveScoutBrokerUrl } from "../../lib/core/broker/service.ts";
import { runMeshGuestsCommand } from "./mesh-guests.ts";

const MESH_HELP = `scout mesh — Mesh status and diagnostics

Subcommands:
  scout mesh              Show mesh status (default)
  scout mesh doctor       Full mesh diagnostics
  scout mesh nodes        List known mesh nodes
  scout mesh discover     Probe for remote mesh nodes
  scout mesh ping <node>  Ping a specific node by ID, name, or URL

  Hosts unseen for 7 days are dormant: hidden from status, doctor and nodes.
  Add --all to include them. A dormant host still answers to its name.

Join / leave:
  scout mesh join         Announce, discover peers, and sync their agents
  scout mesh leave        Withdraw mesh announcement (stay local-only)
  scout mesh announce     Alias for join

Presence (docs/proposals/mesh-trust-cone.md §11.5):
  scout mesh bind mesh    Same as join
  scout mesh bind local   Same as leave

MCP gateway (docs/eng/sco-095-remote-mcp-gateway.md):
  scout mesh bridge       Hold the outbound MCP relay connection (spike harness)

Scoped identity and resource access:
  scout mesh access       Person/service keys, policy, grants, and signed calls

Approvals across machines:
  scout mesh approvals    Share this Mac's permission requests with a peer, or watch theirs

Direct guest access:
  scout mesh guests       List, grant, or revoke key-bound guest access (--help)

Legacy machine trust (docs/proposals/mesh-trust-cone.md):
  scout mesh peers        List trusted peers
  scout mesh grant        Adjust a peer's tier
  scout mesh revoke       Revoke a trusted peer or a key on hold
  scout mesh restore      Put a key on hold back in use
  scout mesh card         Print this node's signed node card (--json)
  scout mesh enroll       SAS enrollment, or ssh://… for SSH bootstrap (§3c)
  scout mesh trust        install-grant (machine-local SSH half)
`;

const HELP_FLAGS = new Set(["--help", "-h"]);

const MESH_SUBCOMMAND_HELP: Record<string, string> = {
  status: `scout mesh status — Show mesh status

Usage:
  scout mesh [status] [--all] [--json]

Options:
  --all   Include dormant hosts unseen for 7 days
  --json  Emit structured JSON output
`,
  doctor: `scout mesh doctor — Full mesh diagnostics

Usage:
  scout mesh doctor [--all] [--json]

Options:
  --all   Include dormant hosts unseen for 7 days
  --json  Emit structured JSON output
`,
  nodes: `scout mesh nodes — List known mesh nodes

Usage:
  scout mesh nodes [--all] [--json]

Options:
  --all   Include dormant hosts unseen for 7 days
  --json  Emit structured JSON output
`,
  discover: `scout mesh discover — Probe for remote mesh nodes

Usage:
  scout mesh discover [--json]
`,
  ping: `scout mesh ping — Ping a specific node by ID, name, or URL

Usage:
  scout mesh ping <node-id|name|url> [--json]
`,
  join: `scout mesh join — Announce this broker on the mesh, discover peers, and sync agents

Usage:
  scout mesh join [--json]

Notes:
  Changes advertise scope to mesh, wakes Tailscale if stopped on macOS,
  runs peer discovery, and syncs remote agents.
`,
  leave: `scout mesh leave — Withdraw mesh announcement and return to local-only mode

Usage:
  scout mesh leave [--json]
`,
  announce: `scout mesh announce — Alias for \`scout mesh join\`

Usage:
  scout mesh announce [--json]
`,
  bind: `scout mesh bind — Switch mesh presence between mesh and local-only

Usage:
  scout mesh bind <mesh|local> [--json]
`,
};

function hasHelpFlag(args: string[]): boolean {
  return args.some((arg) => HELP_FLAGS.has(arg));
}

export async function runMeshCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const subcommand = args[0] ?? "";
  const rest = args.slice(1);

  if (subcommand in MESH_SUBCOMMAND_HELP && hasHelpFlag(rest)) {
    context.output.writeText(MESH_SUBCOMMAND_HELP[subcommand]!);
    return;
  }

  switch (subcommand) {
    case "":
    case "status": {
      const report = await loadMeshStatus({ all: rest.includes("--all") });
      context.output.writeValue(report, renderMeshStatus);
      return;
    }

    case "doctor": {
      const report = await loadMeshDoctorReport({ all: rest.includes("--all") });
      context.output.writeValue(report, renderMeshDoctor);
      return;
    }

    case "nodes": {
      const result = await loadMeshNodes({ all: rest.includes("--all") });
      context.output.writeValue(result, renderMeshNodes);
      return;
    }

    case "discover": {
      const report = await runMeshDiscover();
      context.output.writeValue(report, renderMeshDiscover);
      return;
    }

    case "ping": {
      const target = rest[0]?.trim();
      if (!target) {
        context.stderr("Usage: scout mesh ping <node-id|name|url>");
        return;
      }
      const report = await runMeshPing(target);
      context.output.writeValue(report, renderMeshPing);
      return;
    }

    case "join": {
      const report = await runMeshJoin();
      context.output.writeValue(report, renderMeshJoin);
      return;
    }

    case "leave": {
      const report = await runMeshLeave();
      context.output.writeValue(report, renderMeshStatus);
      return;
    }

    case "announce": {
      const report = await runMeshJoin();
      context.output.writeValue(report, renderMeshJoin);
      return;
    }

    case "bind": {
      const scope = rest[0]?.trim().toLowerCase();
      if (scope === "mesh") {
        const report = await runMeshJoin();
        context.output.writeValue(report, renderMeshJoin);
        return;
      }
      if (scope === "local") {
        const report = await runMeshLeave();
        context.output.writeValue(report, renderMeshStatus);
        return;
      }
      context.stderr("Usage: scout mesh bind <mesh|local>");
      return;
    }

    case "bridge": {
      const { runMeshBridgeCommand } = await import("./mesh-bridge.ts");
      await runMeshBridgeCommand(context, rest);
      return;
    }

    case "access": {
      const { runMeshAccessCommand } = await import("./mesh-access.ts");
      await runMeshAccessCommand(context, rest);
      return;
    }

    case "approvals": {
      const { runMeshApprovalsCommand } = await import("./mesh-approvals.ts");
      await runMeshApprovalsCommand(context, rest);
      return;
    }

    case "guests":
      await runMeshGuestsCommand(context, rest, { brokerUrl: resolveScoutBrokerUrl() });
      return;

    case "peers":
      await runMeshPeersCommand(context, rest);
      return;

    case "grant":
      await runMeshGrantCommand(context, rest);
      return;

    case "revoke":
      await runMeshRevokeCommand(context, rest);
      return;

    case "restore":
      await runMeshRestoreCommand(context, rest);
      return;

    case "card":
      await runMeshCardCommand(context, rest);
      return;

    case "enroll":
      await runMeshEnrollCommand(context, rest);
      return;

    case "trust":
      await runMeshTrustCommand(context, rest);
      return;

    case "help": {
      const topic = rest[0]?.trim().toLowerCase();
      if (topic && topic in MESH_SUBCOMMAND_HELP) {
        context.output.writeText(MESH_SUBCOMMAND_HELP[topic]!);
        return;
      }
      context.output.writeText(MESH_HELP);
      return;
    }

    case "--help":
    case "-h": {
      context.output.writeText(MESH_HELP);
      return;
    }

    default: {
      context.stderr(`Unknown mesh subcommand: ${subcommand}`);
      context.output.writeText(MESH_HELP);
    }
  }
}
