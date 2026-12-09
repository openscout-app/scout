import { z } from 'zod';
/**
 * Wire principal for legacy bridge core tools, pinned from the relay envelope.
 * `workload_grant` is intentionally excluded until local broker tool routes
 * authenticate and enforce delegated workload principals rather than running
 * under the bridge's local transport authority.
 */
export const principalSchema = z.object({
  kind: z.enum(['oauth', 'agent_token']), id: z.string().min(1).max(256), userId: z.string().min(1).max(256).optional(),
  ownerKey: z.string().min(1).max(256), node: z.string().min(1).max(256), agentId: z.string().min(1).max(512),
}).strict();
