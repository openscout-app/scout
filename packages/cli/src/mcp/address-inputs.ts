import { z } from "zod";
import { A2A_GRANT_ACTIONS } from "@openscout/protocol";

export const addressListQueryInputSchema = z.object({}).strict().optional();

export const addressPreviewSetQueryInputSchema = z.object({
  agent: z.string().trim().min(1),
  scope: z.enum(["machine", "owner", "team", "global"]).optional(),
  team: z.string().trim().min(1).optional(),
  owner: z.string().trim().min(1).optional(),
  node: z.string().trim().min(1).optional(),
  slug: z.string().trim().min(1).optional(),
  posture: z.enum(["read-only", "sandboxed", "approve-on-effect", "auto"]).optional(),
  card: z.enum(["private", "members", "public"]).optional(),
  offlineQueue: z.enum(["hub", "reject"]).optional(),
  issuers: z.array(z.string().trim().min(1)).optional(),
  subjects: z.array(z.string().trim().min(1)).optional(),
  maxTtlSeconds: z.number().int().positive().optional(),
  localOnly: z.boolean().optional(),
}).strict();

export const addressPreviewUnlistQueryInputSchema = z.object({
  target: z.string().trim().min(1),
  localOnly: z.boolean().optional(),
}).strict();

export const addressPreviewGrantQueryInputSchema = z.object({
  target: z.string().trim().min(1),
  principal: z.string().trim().min(1),
  actions: z.array(z.enum(A2A_GRANT_ACTIONS)).min(1),
  expiresAt: z.string().trim().min(1).optional(),
}).strict();

export const addressPreviewUngrantQueryInputSchema = z.object({
  target: z.string().trim().min(1),
  principal: z.string().trim().min(1),
}).strict();
