import { NONZERO_RANK_NAME, NONZERO_RANK_SUFFIX, reporterRank } from "../shared/subscriptions";
import type { RawRun } from "./convert";

/** Exclude workers before W&B applies the page limit. Named suffixes require a group. */
export function statusFilters(since: string) {
  return JSON.stringify({
    $or: [{ state: "running" }, { state: "pending" }, { heartbeatAt: { $gt: since } }],
    $nor: [
      { display_name: { $regex: NONZERO_RANK_NAME } },
      { group: { $regex: ".+" }, display_name: { $regex: NONZERO_RANK_SUFFIX } },
    ],
  });
}

/** W&B returns newest first. Keep ordinary sweep members separate and prefer the lowest rank. */
export function representatives(rows: RawRun[]) {
  const selected = new Map<string, RawRun>();
  for (const row of rows) {
    const rank = reporterRank(row.displayName || row.name);
    if (rank === null || !row.group) {
      selected.set(`run:${row.name}`, row);
      continue;
    }
    const key = `group:${row.group}`;
    const current = selected.get(key);
    if (!current || rank < reporterRank(current.displayName || current.name)!) selected.set(key, row);
  }
  return [...selected.values()];
}
