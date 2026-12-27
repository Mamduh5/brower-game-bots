import { z } from "zod";

// Shared session bounds. A discrete press or chord counts as one action.
// Safety releases never consume the action allowance.
export const Limits = z.object({
  attempts: z.number().int().min(1).max(20).default(5),
  seconds: z.number().int().min(10).max(300).default(90),
  actions: z.number().int().min(1).max(500).default(120)
});
export type Limits = z.infer<typeof Limits>;
