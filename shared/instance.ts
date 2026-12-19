import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const instanceSchema = z.enum(["current", "local"]);
export type WandbInstance = z.infer<typeof instanceSchema>;
export const instanceField = { source: instanceSchema.optional() };

export const localConnectionRpc = defineRpc({
  name: "wandb.local-connection",
  input: z.object({}),
  output: z.object({
    url: z.string().nullable(),
    authenticated: z.boolean(),
    error: z.string().nullable(),
  }),
});
