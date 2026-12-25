/**
 * Scout Computer protocol contracts: status, agent screens, windows, screenshots,
 * focus, Accessibility UI inspection, and acts under a lease.
 */

export type ComputerActKind =
  | "click"
  | "type"
  | "key"
  | "scroll"
  | "drag"
  | "ax_press"
  | "ax_set"
  | "ocr";

/** Optional pointer.click overrides. Omission preserves a single left click. */
export type ComputerClickOptions = {
  clickCount?: 1 | 2 | 3;
  button?: "left" | "right" | "center";
};

/** The agent screen of a lease. What the host said, or why the call was refused, is under `handoff`. */
export type ComputerLayerStatus = {
  active: boolean;
  owner?: "detached";
  handoff?: Record<string, unknown>;
};

export type ComputerBuildInfo = {
  bundlePath?: string;
  binaryMtimeMs?: number;
  installedMtimeMs?: number;
  pid?: number;
  version?: string;
  mismatch?: boolean;
  detail?: string;
};

export type ComputerStatus = {
  source?: "scout-computer";
  /** True when the runtime reaches a Scout Computer that serves leases. */
  available: boolean;
  agentConnected: boolean;
  driveState?: string;
  activeLeaseId?: string | null;
  permissions?: {
    accessibility?: string;
    screenRecording?: string;
    missing?: Array<"accessibility" | "screen_recording">;
    setupUrl?: string;
    notes?: string[];
  };
  build?: ComputerBuildInfo;
  reason?: string;
};

export type ComputerReceipt = {
  source?: "scout-computer";
  ok: boolean;
  action: string;
  leaseId?: string;
  outputPath?: string;
  data?: unknown;
  error?: string;
  at: number;
};
