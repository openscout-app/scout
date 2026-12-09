import { z } from 'zod';
/** Wire principal, pinned from the relay envelope, not from tool arguments. */
export const principalSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('oauth'), id: z.string().min(1).max(256), userId: z.string().min(1).max(256).optional(),
    ownerKey: z.string().min(1).max(256), node: z.string().min(1).max(256), agentId: z.string().min(1).max(512),
  }).strict(),
  z.object({
    kind: z.literal('agent_token'), id: z.string().min(1).max(256), userId: z.string().min(1).max(256).optional(),
    ownerKey: z.string().min(1).max(256), node: z.string().min(1).max(256), agentId: z.string().min(1).max(512),
  }).strict(),
  z.object({
    kind: z.literal('workload_grant'), id: z.string().min(1).max(256),
    issuer: z.string().min(1).max(2048), subject: z.string().min(1).max(256),
    nickname: z.string().min(1).max(256).optional(), userId: z.string().min(1).max(256).optional(),
    ownerKey: z.string().min(1).max(256), node: z.string().min(1).max(256), agentId: z.string().min(1).max(512),
  }).strict(),
]);
