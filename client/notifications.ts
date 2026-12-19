import { projectKey, reporterRank } from "../shared/subscriptions";
import { isActive, isLive, type WandbRun, type WandbStatus } from "../shared/wandb";

interface Change {
  message: string;
  variant: "info" | "warning" | "success";
}

function identity(run: WandbRun) {
  return run.group && reporterRank(run.name) !== null ? `group:${run.group}` : `run:${run.key}`;
}

export function displayRun(run: WandbRun) {
  return reporterRank(run.name) !== null && run.group ? { ...run, name: run.group, group: null } : run;
}

/** Compare logical jobs within one project, even if rank zero joined after the first poll. */
function projectChange(project: string, previous: WandbRun[], next: WandbRun[]): Change | null {
  const before = new Map(previous.map((run) => [identity(run), run]));
  const events = new Map<string, string[]>();
  let warning = false;
  for (const run of next) {
    const old = before.get(identity(run));
    const add = (event: string, danger = false) => {
      const names = events.get(event) ?? [];
      names.push(displayRun(run).name);
      events.set(event, names);
      warning ||= danger;
    };
    if (!old) {
      if (isLive(run)) add("started");
      continue;
    }
    // A relay frequently reopens a finished run. A final finish or failure still matters.
    const relay = (run.updating && run.state === "finished") || (old.updating && old.state === "finished" && isActive(run));
    if (!relay && run.state !== "unknown" && (old.state !== run.state || (old.updating && !run.updating && run.state === "finished"))) {
      add(run.state, !isActive(run) && run.state !== "finished");
    }
    if (isActive(run)) {
      if (run.nonFinite.some((key) => !old.nonFinite.includes(key))) add("logged NaN/Inf", true);
      if (run.stalledSeconds !== null && old.stalledSeconds === null) add("stalled", true);
    }
  }
  if (!events.size) return null;
  const parts = [...events].map(([event, names]) =>
    names.length === 1 && reporterRank(names[0]) === null ? `${names[0]} ${event}` : `${names.length} ${event}`,
  );
  return {
    message: `W&B · ${project}: ${parts.join(", ")}`,
    variant: warning ? "warning" : events.size === 1 && events.has("finished") ? "success" : "info",
  };
}

/** Keep the last good baseline per subscription, including successful empty results. */
export function projectChanges(baselines: Map<string, WandbRun[]>, status: WandbStatus): Change[] {
  const subscribed = new Set(status.subscriptions);
  for (const project of baselines.keys()) if (!subscribed.has(project)) baselines.delete(project);
  if (status.error || !status.fetchedAt) return [];
  const changes: Change[] = [];
  for (const project of subscribed) {
    if (status.unavailable?.includes(project)) continue;
    const previous = baselines.get(project);
    const next = status.runs.filter((run) => projectKey(run) === project);
    baselines.set(project, next);
    const change = previous && projectChange(project, previous, next);
    if (change) changes.push(change);
  }
  return changes;
}
