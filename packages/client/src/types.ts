export type SpineCollection =
  | "node" | "nodes" | "actor" | "endpoint" | "conversation" | "member" | "message"
  | "invocation" | "flight" | "delivery" | "decision" | "grant" | "show"
  | "work" | "work_event" | "quota_observation" | (string & {});

export interface SpineMeta { seq: number | null; store: string | null; }
export interface SpineHead { nodeId: string; storeId: string; storeEpoch: string; seq: number; minSeq: number; schema: number | string; }
export interface SpineHeadResponse { head: SpineHead; meta: SpineMeta; }

export type SpineFilterValue = string | number | boolean | null | undefined;
export interface SpineListParams { before?: string | number; limit?: number; filter?: Record<string, SpineFilterValue>; }
export interface SpineListResponse<T = unknown> { items: T[]; nextBefore?: string; hasMore: boolean; meta: SpineMeta; }
export interface SpineGetResponse<T = unknown> { record: T; meta: SpineMeta; }

export type SpineChangeOp = "upsert" | "delete" | "invalidate";
export interface SpineChangeEvent<T = unknown> {
  seq: number;
  storeEpoch: string;
  eventId: string;
  collection: SpineCollection;
  id: string;
  rev: number;
  op: SpineChangeOp;
  ts?: number;
  idem?: string;
  refOnly: boolean;
  record?: T;
}

export interface SpineChangesParams { after: number; limit?: number; storeEpoch?: string; }
export interface SpineChangesResponse<T = unknown> { changes: SpineChangeEvent<T>[]; nextAfter?: number; hasMore: boolean; meta: SpineMeta; }

export interface SpineStreamReconnectInfo { attempt: number; delayMs: number; after: number; storeEpoch?: string; error?: Error; }
export interface SpineStreamChangesParams {
  after: number;
  storeEpoch?: string;
  signal?: AbortSignal;
  reconnect?: boolean;
  initialRetryMs?: number;
  maxRetryMs?: number;
  maxReconnectAttempts?: number;
  jitterRatio?: number;
  onReconnect?: (info: SpineStreamReconnectInfo) => void;
}

export interface SpineCommandInput<TPayload = unknown> { operation: string; payload: TPayload; idem: string; requesterId?: string; }
export interface SpineCommandResponse<TResult = unknown> { seq: number; record: TResult; deduplicated?: boolean; meta: SpineMeta; }
export interface SpineRequestOptions { signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string>; }
export interface SpineGetOptions extends SpineRequestOptions { hydrate?: boolean; }
export interface SpineCommandRetryOptions { maxAttempts?: number; initialDelayMs?: number; maxDelayMs?: number; backoffFactor?: number; }
export interface SpineCommandOptions extends SpineRequestOptions { retry?: SpineCommandRetryOptions; }

export type SpineFetchInit = RequestInit & { unix?: string };
export type SpineFetchLike = (input: string, init?: SpineFetchInit) => Promise<Response>;

export interface SpineTransportConfig {
  socketPath?: string;
  baseUrl?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetch?: SpineFetchLike;
}

export interface SpineClientConfig extends SpineTransportConfig {
  commandRetry?: SpineCommandRetryOptions;
}
