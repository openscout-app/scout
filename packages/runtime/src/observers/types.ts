import type { VercelBoardCredentialReference, VercelBoardFollowMode } from "@openscout/protocol";

export type KnownObserverKind = "hosted-board" | "vercel-board" | "slack" | "linear";
export type ObserverKind = KnownObserverKind | (string & {});

export type ObserverState =
  | "starting"
  | "observing"
  | "degraded"
  | "paused"
  | "stopped"
  | "unsupported"
  | "error";

export interface ObserverSpecBase {
  /** Stable identifier unique across all observers declared on this host. */
  readonly id: string;
  /** Adapter kind (e.g. `hosted-board`, `vercel-board`, `slack`, `linear`). */
  readonly kind: ObserverKind;
  /** Whether this observer should be active. Defaults to `true`. */
  readonly enabled?: boolean;
  /** Optional human-readable label for status output and UI. */
  readonly label?: string;
}

export interface HostedBoardObserverSpec extends ObserverSpecBase {
  readonly kind: "hosted-board";
  /** Hosted board tenant URL (e.g. `https://board.openscout.app/t/<spaceId>`). */
  readonly url: string;
  /** Credential reference (`secret_cli:<entry>`, `env:<NAME>`, or `file:<path>`). Never a raw token. */
  readonly credential: VercelBoardCredentialReference;
  /** Default: `"board"` (single long-poll across every channel in the tenant). */
  readonly followMode?: VercelBoardFollowMode;
  /** Channels to mirror locally (defaults to `["general"]`). */
  readonly channels?: readonly string[];
  readonly mirror?: readonly string[];
  readonly probeChannel?: string;
  /** Defaults to `false` for fast, side-effect-free declarative reconciliation. */
  readonly probe?: boolean;
  readonly roles?: readonly string[];
  readonly selfServe?: readonly string[];
  readonly syncChannels?: readonly string[];
  readonly ownerAllowlist?: readonly string[];
}

export interface VercelBoardObserverSpec extends ObserverSpecBase {
  readonly kind: "vercel-board";
  readonly team?: string;
  readonly board?: string;
  readonly url?: string;
  /** Credential reference (`secret_cli:<entry>`, `env:<NAME>`, or `file:<path>`). Never a raw token. */
  readonly credential: VercelBoardCredentialReference;
  readonly followMode?: VercelBoardFollowMode;
  readonly channels?: readonly string[];
  readonly mirror?: readonly string[];
  readonly probeChannel?: string;
  /** Defaults to `false` for fast, side-effect-free declarative reconciliation. */
  readonly probe?: boolean;
  readonly roles?: readonly string[];
  readonly selfServe?: readonly string[];
  readonly syncChannels?: readonly string[];
  readonly ownerAllowlist?: readonly string[];
}

export interface GenericObserverSpec extends ObserverSpecBase {
  readonly kind: string;
  readonly [key: string]: unknown;
}

export type ObserverSpec = HostedBoardObserverSpec | VercelBoardObserverSpec | GenericObserverSpec;

export interface DeclaredObserverEntry {
  readonly spec: ObserverSpec;
  readonly source: string;
  readonly fingerprint: string;
}

export interface ObserverConfigProblem {
  readonly source: string;
  readonly index?: number;
  readonly id?: string;
  readonly message: string;
}

export interface LoadedObserverConfig {
  readonly entries: readonly DeclaredObserverEntry[];
  readonly problems: readonly ObserverConfigProblem[];
}

export interface ObserverStatus {
  readonly id: string;
  readonly kind: string;
  readonly label?: string;
  readonly enabled: boolean;
  readonly state: ObserverState;
  readonly source?: string;
  readonly lastReconciledAt?: number;
  readonly lastGoodAt?: number;
  readonly detail?: string;
  readonly fix?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ObserverAdapter<TSpec extends ObserverSpec = ObserverSpec> {
  readonly kind: string;
  /** Bring the runtime into sync with `spec` (connect or update in place). */
  reconcile(spec: TSpec): Promise<ObserverStatus>;
  /** Stop observing `id` when disabled or removed from declarative config. */
  stop(id: string): Promise<void>;
  /** Read current live status for a managed observer, if known. */
  status(id: string): Promise<ObserverStatus | null>;
}

export interface ObserverSupervisorSnapshot {
  readonly observers: readonly ObserverStatus[];
  readonly problems: readonly ObserverConfigProblem[];
  readonly adapters: readonly string[];
  readonly lastReconciledAt: number | null;
}
