// Live Wave 1 Spine Hard Kernel target for perf:soak.
// Side-effect free on import; only the isolated child calls start().
import { join } from "node:path";
import { openSpineKernel } from "../spine/index.js";
import type { KernelTarget, Kind, Row } from "./target.js";

const spineTarget: KernelTarget = {
  collection(kind) { return kind === "deliveries" ? "delivery" : kind.slice(0, -1); },
  start({ root, port }) {
    const kernel = openSpineKernel({
      dbPath: join(root, "spine.sqlite"),
      nodeId: "perf",
      synchronous: "NORMAL",
      heartbeatMs: 15_000,
      maxPendingFrames: 32,
    });
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: kernel.httpHandler,
    });
  },

  async setup(request) {
    await request("", "/v1/commands", {
      op: "actor.put",
      idem: "perf-setup-operator",
      record: { id: "operator", kind: "person", displayName: "Operator" },
    });
    await request("", "/v1/commands", {
      op: "actor.put",
      idem: "perf-setup-worker",
      record: {
        id: "worker",
        kind: "agent",
        definitionId: "worker",
        displayName: "Worker",
        handle: "worker",
        agentClass: "general",
        homeNodeId: "perf",
        authorityNodeId: "perf",
      },
    });
    await request("", "/v1/commands", {
      op: "conversation.put",
      idem: "perf-setup-room",
      record: {
        id: "room",
        kind: "channel",
        title: "room",
        visibility: "workspace",
        shareMode: "local",
        authorityNodeId: "perf",
        participantIds: ["operator", "worker"],
      },
    });
  },

  command(kind: Kind, row: Row, idem: string) {
    switch (kind) {
      case "messages":
        return { op: "message.post", idem, record: row };
      case "deliveries":
        return {
          op: "delivery.put",
          idem,
          record: { ...row, transport: typeof row.transport === "string" && row.transport ? row.transport : "structured" },
        };
      case "flights":
        return {
          op: "flight.put",
          idem,
          record: {
            ...row,
            targetActorId: typeof row.targetActorId === "string" && row.targetActorId
              ? row.targetActorId
              : typeof row.targetAgentId === "string" && row.targetAgentId
                ? row.targetAgentId
                : "worker",
          },
        };
      case "decisions":
        return {
          op: "decision.put",
          idem,
          record: {
            ...row,
            status: typeof row.status === "string" && row.status
              ? row.status
              : typeof row.state === "string" && row.state
                ? row.state
                : "open",
          },
        };
    }
  },
};

export default spineTarget;
