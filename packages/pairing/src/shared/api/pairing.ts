import { z } from "zod";

export const pairingControlBody = z.object({
  action: z.enum(["start", "stop", "restart"]),
});
