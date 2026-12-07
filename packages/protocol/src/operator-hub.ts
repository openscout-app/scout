export type HubNotificationPrefs = {
  quietHours: { start: string; end: string } | null;
  pushLevel: "off" | "mentions" | "all";
  mutedChannels: string[];
  mutedDevices: string[];
  desktopBanners: boolean;
};

export type HubChange =
  | { kind: "notifications"; patch: Partial<HubNotificationPrefs> }
  | { kind: "hook-repair"; harness: "claude" | "antigravity" }
  | { kind: "access-rule"; list: "allow" | "ask" | "deny"; rule: string; replace?: string | null }
  | { kind: "host-enroll"; enrollmentId: string; tier: "observe" | "control" }
  | { kind: "host-revoke"; keyId: string };

export type HubProposal = {
  id: string;
  rationale: string;
  change: HubChange;
  preview: unknown;
  state: "pending" | "applying" | "approved" | "declined" | "failed";
};
