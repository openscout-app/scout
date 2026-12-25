/**
 * Answer of `GET /v1/mesh/peer-read`: one read of a peer that the local
 * runtime made through its own signed and pinned mesh client.
 */
export type MeshPeerReadAnswer = { kind: "mesh-peer-read" } & (
  /** The peer answered. `status` and `body` are its own, unchanged. */
  | { outcome: "answered"; status: number; body: string }
  /** The peer did not prove an identity this machine trusts, so it was sent no signed request. */
  | { outcome: "refused"; message: string }
  /** The peer did not answer in time. */
  | { outcome: "timeout"; message: string }
  /** The peer could not be reached. */
  | { outcome: "failed"; message: string }
);
