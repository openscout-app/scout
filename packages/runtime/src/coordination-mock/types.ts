export const schema = "scout.coordination/v1" as const;
export const COORDINATION_MOCK_SCENARIOS = ["multi-host-fleet", "scale-1000x"] as const;
export type Scenario = (typeof COORDINATION_MOCK_SCENARIOS)[number];
export type Ref = string;
export type Reach = "this_host" | "my_hosts" | "outside";
export type Authority = "owner" | "control" | "observe" | "scoped" | "external";
export type Source = "scout" | "vercel" | "slack" | "linear" | "a2a" | "hosted";
export type Lens = "list" | "map" | "flights";
export interface Base {
  ref: Ref;
  source: Source;
  authorityNodeId: string;
  reach: Reach;
  authority: Authority;
  executionMode: "work" | "workload" | null;
  version: number;
  updatedAt: number;
  actions: string[];
  stale: boolean;
}
export interface Head {
  nodeId: string;
  storeId: string;
  storeEpoch: number;
  seq: number;
  minSeq: number;
  mirrorSeq: number;
  auxSeq: number;
  viewEpoch: number;
  volatileSeq: number;
}
export interface Page<T> {
  schema: typeof schema;
  head: Head;
  resume: string;
  items: T[];
  next: string | null;
  asOf: number;
  sources: Source[];
}
export type Group = "yours" | "working" | "blocked" | "done";
export interface Mission {
  childCounts: Record<Group, number>;
  activeFlights: number;
  openDecisions: number;
}
export interface Item extends Base {
  kind: "mission" | "work";
  title: string;
  group: Group;
  parentRef?: Ref;
  rollup?: Mission;
  needs: Ref[];
  feedsBackTo: Ref[];
  workloadId?: string;
  budget?: { compartment: string; used: number; limit: number };
  proof?: string;
}
export interface MapNode extends Item {
  unmetNeeds: Ref[];
  loopTargets: Ref[];
  edges: { from: Ref; to: Ref; kind: "needs" | "feedsBackTo"; loop: boolean }[];
}
export interface Decision extends Base {
  title: string;
  workRef?: Ref;
  policyKey: string;
  clusterKey: string;
  clusterCount: number;
  state: string;
}
export type Inbox = Page<Decision> & { total: number };
export interface Flight extends Base {
  workRef?: Ref;
  invocationId?: string;
  state: string;
  summary: string;
}
export interface Chat extends Base {
  title: string;
}
export interface Turn extends Base {
  chatRef: Ref;
  actorId: string;
  body: string;
  createdAt: number;
}
export interface Audit extends Base {
  withoutOperator: boolean;
  kind: string;
  actorId: string;
  summary: string;
  createdAt: number;
}
export interface WorkEvent {
  ref: Ref;
  workRef: Ref;
  kind: string;
  actorId: string;
  summary?: string;
  createdAt: number;
}
