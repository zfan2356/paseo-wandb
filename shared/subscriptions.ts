import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const subscriptionSettings = defineSettings({
  id: "subscriptions",
  scope: "host",
  version: 1,
  schema: z.object({ projects: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/)).default([]) }),
});

export const projectKey = ({ entity, project }: { entity: string; project: string }) => `${entity}/${project}`;

export function reporterRank(name: string): number | null {
  const match = /(?:^|[-_])rank[-_](\d+)$/i.exec(name.trim());
  return match ? Number(match[1]) : null;
}
