import type { PrincipalPolicy, ScoutPrincipalSelector } from "./access-evaluator.js";
import type { ComputerPolicyChange } from "./computer-policy.js";
export type HubNotificationPrefs = {
  quietHours: { start: string; end: string } | null;
  pushLevel: "off" | "mentions" | "all";
  mutedChannels: string[];
  mutedDevices: string[];
  desktopBanners: boolean;
};

export type HubChange =
  | { kind: "principal-policy"; selector: ScoutPrincipalSelector; rules: PrincipalPolicy["rules"] | null }
  | ({ kind: "computer-policy" } & ComputerPolicyChange)
  | { kind: "notifications"; patch: Partial<HubNotificationPrefs> }
  | { kind: "hook-repair"; harness: "claude" | "antigravity" }
  | { kind: "access-rule"; list: "allow" | "ask" | "deny"; rule: string; replace?: string | null }
  | { kind: "host-enroll"; enrollmentId: string; tier: "observe" | "control" }
  | { kind: "host-revoke"; keyId: string }
  | { kind: "guest-revoke"; grantId?: string; requestId?: string };

export type HubProposal = {
  id: string;
  rationale: string;
  proposedBy?: import("./mcp-events.js").ScoutPrincipal;
  decidedBy?: { kind: "local_operator" };
  change: HubChange;
  preview: unknown;
  state: "pending" | "applying" | "approved" | "declined" | "failed";
};
