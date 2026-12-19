import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const subscriptionSettings = defineSettings({
  id: "subscriptions",
  scope: "host",
  version: 1,
  schema: z.object({ projects: z.array(z.string().regex(/^[^/\s]+\/[^/\s]+$/)).default([]) }),
});

export const projectKey = ({ entity, project }: { entity: string; project: string }) => `${entity}/${project}`;

const NONZERO_RANK = "[Rr][Aa][Nn][Kk][-_]0*[1-9][0-9]*$";
export const NONZERO_RANK_NAME = `^${NONZERO_RANK}`;
export const NONZERO_RANK_SUFFIX = `(^|[-_])${NONZERO_RANK}`;

export function reporterRank(name: string): number | null {
  const match = /(?:^|[-_])rank[-_](\d+)$/i.exec(name.trim());
  return match ? Number(match[1]) : null;
}
