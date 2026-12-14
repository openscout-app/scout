import { z } from "zod";

export const announcementInput = z.strictObject({
  text: z.string().trim().min(1).max(400),
  cue: z.enum(["chime", "done", "attention", "warn", "none"]).optional(),
  priority: z.enum(["normal", "urgent"]).optional(),
  source: z.string().trim().min(1).max(80).optional(),
  voiceId: z.string().trim().min(1).optional(),
});

export const announcementResult = z.object({
  ok: z.boolean(),
  status: z.enum(["spoken", "queued", "muted", "busy", "unavailable"]),
  id: z.string().optional(),
  coalesced: z.number().int().nonnegative().optional(),
  detail: z.string().optional(),
});

export type AnnouncementInput = z.infer<typeof announcementInput>;
export type AnnouncementResult = z.infer<typeof announcementResult>;
