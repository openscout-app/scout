import type { TrustedPeerRecord } from '@openscout/protocol';
import type { EnrollmentSessionSummary } from '@openscout/runtime/mesh/client-wire';
import type { MeshEnrollmentHandshake } from './trust-service.ts';

export const renderMeshPeers = (peers: TrustedPeerRecord[]) => peers.map(p=>`${p.keyId}  ${p.label ?? ''}  ${p.tier}${p.hold ? `  on hold (scout mesh revoke ${p.fingerprint} | scout mesh restore ${p.fingerprint})` : ''}`).join('\n') || 'No trusted peers';
export const renderMeshPeerRestored = (key:string) => `Restored: ${key}`;
export const renderMeshPeerGrant = (p: TrustedPeerRecord,prefix='Granted') => `${prefix}: ${p.label ?? p.nodeId ?? p.keyId} (${p.keyId}, ${p.tier})`;
export const renderMeshPeerRevoked = (key:string) => `Revoked: ${key}`;
export const renderMeshEnrollmentSessions = (items: (EnrollmentSessionSummary & { words?: string[]; enrollmentId?: string })[]) => items.map(v=>`${v.id ?? v.enrollmentId} ${v.state ?? ''} ${(v.sasWords ?? v.words ?? []).join(' ')}`).join('\n') || 'No enrollment sessions';
export const renderMeshEnrollmentWords = (value: MeshEnrollmentHandshake & { localFingerprint?: string; peerFingerprint?: string }) => `Compare these words on both machines before confirming:\n${(value.words ?? []).join(' ')}\nLocal: ${value.local?.fingerprint ?? value.localFingerprint ?? ''}\nPeer: ${value.remote?.fingerprint ?? value.peerFingerprint ?? ''}\nscout mesh enroll --confirm-sas "${(value.words ?? []).join(' ')}"`;
