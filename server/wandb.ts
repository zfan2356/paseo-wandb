/// <reference types="node" />
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isActive,
  isLive,
  type Logger,
  runKey,
  type RunHistory,
  type Series,
  type WandbProject,
  type WandbRun,
  type WandbStatus,
  type runHistoryRpc,
  type wandbStatusRpc,
} from "../shared/wandb";
import type { WandbInstance } from "../shared/instance";
import { appUrl, batched, type Credentials, graphql, loadCredentials, loadLocalCredentials, WandbError } from "./api";
import { isChartKey, numberOrNull, parseTime, RUN_FIELDS, type RawRun, toRun } from "./convert";
import { representatives, statusFilters } from "./reporters";
import { RunLinker } from "./links";

// Every open surface polls; this keeps several windows and hosts to one round of W&B calls.
const STATUS_CACHE_MS = 15_000;
const HISTORY_CACHE_MS = 15_000;
const VIEWER_CACHE_MS = 10 * 60_000;
// Short, so a project an agent just created shows its runs within a minute.
const PROJECTS_CACHE_MS = 60_000;
/** Ended runs stay listed this long after their last heartbeat. */
const RECENT_MS = 6 * 3600_000;
const MAX_SPARKLINES = 60;
const SPARK_SAMPLES = 40;
const HISTORY_SAMPLES = 120;
const MAX_CHART_KEYS = 6;
const HISTORY_KEYS_TIMEOUT_MS = 4_000;
const HISTORY_DATA_TIMEOUT_MS = 9_000;
const PREFERRED_METRICS = [
  "train/loss", "loss", "lm loss", "train/lm_loss", "val/loss", "validation/loss", "eval/loss",
  "train/learning_rate", "learning_rate", "train/lr", "lr", "train/grad_norm",
  "train/timer/batch_elapse", "bits_per_byte",
];

interface Viewer {
  username: string;
  entities: string[];
}

const linker = new RunLinker();
let viewerCache: { at: number; baseUrl: string; viewer: Viewer } | null = null;
let projectsCache: { at: number; baseUrl: string; projects: WandbProject[] } | null = null;
let statusScope = "";
let statusCache: { at: number; status: WandbStatus } | null = null;
let inFlight: Promise<WandbStatus> | null = null;
const historyCache = new Map<string, { at: number; history: RunHistory }>();
const labelCache = new Map<string, { at: number; label: string | null }>();
let paseo: PluginHandlerContext["paseo"] | null = null;

export async function getViewer(credentials: Credentials): Promise<Viewer> {
  if (viewerCache && viewerCache.baseUrl === credentials.baseUrl && Date.now() - viewerCache.at < VIEWER_CACHE_MS) {
    return viewerCache.viewer;
  }
  const data = await graphql<{
    viewer: { username: string; entity: string; teams: { edges: { node: { name: string } }[] } | null } | null;
  }>(credentials, "{ viewer { username entity teams { edges { node { name } } } } }");
  if (!data.viewer) throw new WandbError("W&B did not return the account for this API key.");
  // The default entity can be a team, so the username's personal entity is listed too.
  const entities = [data.viewer.entity, data.viewer.username, ...(data.viewer.teams?.edges.map((edge) => edge.node.name) ?? [])];
  const viewer = { username: data.viewer.username, entities: [...new Set(entities.filter(Boolean))] };
  viewerCache = { at: Date.now(), baseUrl: credentials.baseUrl, viewer };
  return viewer;
}

/** Recent projects, or projects matching a name on W&B, most recently active first. */
export async function getProjects(credentials: Credentials, entities: string[], search = ""): Promise<WandbProject[]> {
  if (!search && projectsCache && projectsCache.baseUrl === credentials.baseUrl && Date.now() - projectsCache.at < PROJECTS_CACHE_MS) {
    return projectsCache.projects;
  }
  const results = await batched<string, { edges: { node: { name: string; runCount: number | null; lastActive: string | null } }[] }>(
    credentials,
    entities,
    10,
    (index) => `$e${index}: String!`,
    (index) => `projects(entityName: $e${index}, first: 100, order: "-lastActive"${search ? ", pattern: $search" : ""}) { edges { node { name runCount lastActive } } }`,
    (entity, index) => ({ [`e${index}`]: entity }),
    search ? { declarations: "$search: String!", variables: { search } } : undefined,
  );
  const projects = entities
    .flatMap((entity, index) =>
      (results[index]?.edges ?? []).map(({ node }) => ({
        entity,
        project: node.name,
        runCount: node.runCount ?? null,
        lastActive: node.lastActive && Number.isFinite(parseTime(node.lastActive)) ? new Date(parseTime(node.lastActive)).toISOString() : null,
      })),
    )
    .sort((a, b) => (b.lastActive ?? "").localeCompare(a.lastActive ?? ""));
  if (!search) projectsCache = { at: Date.now(), baseUrl: credentials.baseUrl, projects };
  return projects;
}

/** The daemon's credentials, or the error every handler reports without them. */
export async function requireCredentials(source?: WandbInstance): Promise<Credentials> {
  if (source === "local") return loadLocalCredentials();
  const credentials = await loadCredentials();
  if (!credentials) {
    throw new WandbError("No W&B API key. Run `wandb login` on the daemon machine or set WANDB_API_KEY for the daemon.");
  }
  return credentials;
}

/** Remembers the daemon session from any handler, for workspace lookups. */
export function useHandlerContext(context: PluginHandlerContext) {
  paseo = context.paseo;
}

/** `project › workspace` labels for the linked workspaces; null for ones the daemon no longer has. */
export async function workspaceLabels(ids: string[]): Promise<Map<string, string | null>> {
  const labels = new Map<string, string | null>();
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      const cached = labelCache.get(id);
      if (cached && Date.now() - cached.at < 60_000) return labels.set(id, cached.label);
      if (!paseo) return;
      try {
        const { entries } = await paseo.workspaces.list({ filter: { idPrefix: id, includeBackground: true } });
        const workspace = entries.find((entry) => entry.id === id);
        const label = workspace ? `${workspace.projectDisplayName} › ${workspace.title || workspace.name}` : null;
        labelCache.set(id, { at: Date.now(), label });
        labels.set(id, label);
      } catch (error) {
        console.error("Could not look up workspace", id, error);
      }
    }),
  );
  return labels;
}

/** Recent values of each run's headline metric, in one request. */
async function fetchRecent(credentials: Credentials, runs: WandbRun[]): Promise<void> {
  const wanted = runs.filter((run) => run.headline);
  if (wanted.length === 0) return;
  const results = await batched<WandbRun, { run: { sampledHistory: Record<string, unknown>[][] } | null }>(
    credentials,
    wanted,
    20,
    (index) => `$e${index}: String!, $p${index}: String!, $r${index}: String!, $s${index}: [JSONString!]!`,
    (index) => `project(name: $p${index}, entityName: $e${index}) { run(name: $r${index}) { sampledHistory(specs: $s${index}) } }`,
    (run, index) => ({
      [`e${index}`]: run.entity,
      [`p${index}`]: run.project,
      [`r${index}`]: run.id,
      [`s${index}`]: [JSON.stringify({ keys: ["_step", run.headline!.key], samples: SPARK_SAMPLES })],
    }),
  );
  wanted.forEach((run, index) => {
    const rows = results[index]?.run?.sampledHistory?.[0] ?? [];
    run.headline!.recent = rows
      .map((row) => [numberOrNull(row._step), numberOrNull(row[run.headline!.key])] as const)
      .filter((pair): pair is readonly [number, number] => pair[0] !== null && pair[1] !== null)
      .sort((a, b) => a[0] - b[0])
      .map(([, value]) => value);
  });
}

async function loadStatus(subscriptions: string[]): Promise<WandbStatus> {
  if (!subscriptions.length) {
    return { subscriptions, fetchedAt: new Date().toISOString(), user: null, appUrl: "https://wandb.ai", runs: [], loggers: [], error: null };
  }
  const credentials = await requireCredentials();
  const viewer = await getViewer(credentials);
  const app = appUrl(credentials.baseUrl);
  const filters = statusFilters(new Date(Date.now() - RECENT_MS).toISOString());
  const projects = subscriptions.map((key) => key.split("/"));
  const results = await batched<string[], { runs: { edges: { node: RawRun }[] } | null }>(
    credentials,
    projects,
    25,
    (index) => `$e${index}: String!, $p${index}: String!`,
    (index) =>
      `project(name: $p${index}, entityName: $e${index}) { runs(first: 50, order: "-created_at", filters: $f) { edges { node { ${RUN_FIELDS} } } } }`,
    ([entity, project], index) => ({ [`e${index}`]: entity, [`p${index}`]: project }),
    { declarations: "$f: JSONString", variables: { f: filters } },
  );
  const unavailable = subscriptions.filter((_, i) => !results[i]?.runs);
  const runs = projects.flatMap(([entity, project], i) => {
    const rows = results[i]?.runs?.edges.map(({ node }) => node) ?? [];
    return representatives(rows).map((raw) => toRun(entity, project, raw, app, false));
  });
  runs.sort(
    (a, b) =>
      Number(isActive(b)) - Number(isActive(a)) ||
      Number(b.updating) - Number(a.updating) ||
      (parseTime(b.heartbeatAt) || parseTime(b.createdAt)) - (parseTime(a.heartbeatAt) || parseTime(a.createdAt)),
  );

  const [{ links, loggers }] = await Promise.all([
    linker.resolve(runs.map((run) => ({ ...run, createdAt: parseTime(run.createdAt) }))),
    fetchRecent(credentials, runs.filter(isLive).slice(0, MAX_SPARKLINES)).catch((error) => console.error("Could not fetch recent values", error)),
  ]);
  const found = loggers.filter((logger) => runs.some((run) => logger.runIds.includes(run.id)));
  for (const run of runs) run.link = links.get(run.key) ?? null;
  // A run that a still-running local script created or reopened can still be added to, however
  // long the script waits between results, though W&B shows it finished. Scripts that finish exit.
  const fromLoggers = new Set(found.flatMap((logger) => logger.runIds));
  for (const run of runs) if (!isActive(run) && fromLoggers.has(run.id)) run.updating = true;
  // Paseo agents mark their processes with the agent, not the workspace; the agent knows both.
  const agents = await agentInfo([
    ...runs.flatMap((run) => (run.link?.agentId ? [run.link.agentId] : [])),
    ...found.flatMap((logger) => (logger.env.agentId ? [logger.env.agentId] : [])),
  ]);
  for (const run of runs) {
    const agent = run.link?.agentId ? agents.get(run.link.agentId) : undefined;
    if (run.link && agent) run.link = { ...run.link, workspaceId: run.link.workspaceId ?? agent.workspaceId, agentName: run.link.agentName ?? agent.title };
  }
  for (const logger of found) {
    const agent = logger.env.agentId ? agents.get(logger.env.agentId) : undefined;
    if (agent) {
      logger.env = { ...logger.env, workspaceId: logger.env.workspaceId ?? agent.workspaceId };
      logger.agentName ??= agent.title;
    }
  }
  runs.sort((a, b) => Number(isLive(b)) - Number(isLive(a)));
  await labelRuns(runs);
  const labels = await workspaceLabels(found.flatMap((logger) => (logger.env.workspaceId ? [logger.env.workspaceId] : [])));
  const subscribedLoggers: Logger[] = found.map((logger) => {
    const runKeys = runs.filter((run) => logger.runIds.includes(run.id)).map((run) => run.key);
    return {
      pid: logger.pid,
      command: logger.command,
      processCount: logger.processCount,
      workspaceId: logger.env.workspaceId,
      workspaceLabel: logger.env.workspaceId ? (labels.get(logger.env.workspaceId) ?? null) : null,
      agentName: logger.agentName,
      startedAt: new Date(logger.startedAt).toISOString(),
      lastLogAt: logger.lastLogAt ? new Date(logger.lastLogAt).toISOString() : null,
      runKeys,
      runCount: runKeys.length,
    };
  });

  return { subscriptions, unavailable, fetchedAt: new Date().toISOString(), user: viewer.username, appUrl: app, runs, loggers: subscribedLoggers, error: null };
}

const agentCache = new Map<string, { at: number; info: { workspaceId: string | null; title: string | null } | null }>();

/** Workspace and title of Paseo agents, for runs their processes started. */
async function agentInfo(ids: string[]): Promise<Map<string, { workspaceId: string | null; title: string | null }>> {
  const result = new Map<string, { workspaceId: string | null; title: string | null }>();
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      const cached = agentCache.get(id);
      if (cached && Date.now() - cached.at < 60_000) {
        if (cached.info) result.set(id, cached.info);
        return;
      }
      if (!paseo) return;
      try {
        const handle = paseo.agents.ref(id);
        await handle.refresh();
        const agent = handle.current();
        const info = agent ? { workspaceId: agent.workspaceId ?? null, title: agent.title ?? null } : null;
        agentCache.set(id, { at: Date.now(), info });
        if (info) result.set(id, info);
      } catch (error) {
        console.error("Could not look up agent", id, error);
        agentCache.set(id, { at: Date.now(), info: null });
      }
    }),
  );
  return result;
}

/** Makes the next status call refetch, after an action changed a run. */
export function forgetStatus() {
  statusCache = null;
}

/** Fills `workspaceLabel` for runs that have a linked workspace. */
export async function labelRuns(runs: WandbRun[]): Promise<void> {
  const labels = await workspaceLabels(runs.flatMap((run) => (run.link?.workspaceId ? [run.link.workspaceId] : [])));
  for (const run of runs) run.workspaceLabel = run.link?.workspaceId ? (labels.get(run.link.workspaceId) ?? null) : null;
}

/** Saved links for runs from queries, without scanning processes or transcripts. */
export async function savedLinks(runs: WandbRun[]): Promise<void> {
  const links = await linker.lookup(runs.map((run) => run.key));
  for (const run of runs) run.link = links.get(run.key) ?? null;
  await labelRuns(runs);
}

export async function getWandbStatus(
  { refresh }: RpcInput<typeof wandbStatusRpc>,
  context: PluginHandlerContext,
  subscriptions: string[],
): Promise<RpcOutput<typeof wandbStatusRpc>> {
  useHandlerContext(context);
  const scope = JSON.stringify(subscriptions);
  if (statusScope !== scope) {
    statusScope = scope;
    statusCache = null;
    inFlight = null;
  }
  if (!refresh && statusCache && Date.now() - statusCache.at < STATUS_CACHE_MS) return statusCache.status;
  if (inFlight) return inFlight;
  const request = loadStatus(subscriptions)
    .then((status) => {
      if (inFlight === request) statusCache = { at: Date.now(), status };
      return status;
    })
    .catch((error: unknown) => {
      if (!(error instanceof WandbError)) console.error("W&B status failed", error);
      const message = error instanceof Error ? error.message : String(error);
      const previous = inFlight === request ? statusCache?.status : undefined;
      // Keep showing the last good list; record the failure time so the next poll retries.
      const status: WandbStatus = {
        subscriptions,
        fetchedAt: previous?.fetchedAt ?? null,
        user: previous?.user ?? null,
        appUrl: previous?.appUrl ?? "https://wandb.ai",
        runs: previous?.runs ?? [],
        loggers: previous?.loggers ?? [],
        error: message,
      };
      if (inFlight === request) statusCache = { at: Date.now(), status };
      return status;
    })
    .finally(() => {
      if (inFlight === request) inFlight = null;
    });
  inFlight = request;
  return request;
}

type HistoryRow = Record<string, unknown>;

function toSeries(key: string, valueKey: string, rows: HistoryRow[], withStep: boolean): Series {
  const points = rows
    .map((row) => [withStep ? numberOrNull(row._step) : null, numberOrNull(row._runtime), numberOrNull(row._timestamp), numberOrNull(row[valueKey])] as const)
    .filter((point): point is readonly [number | null, number | null, number | null, number] => point[3] !== null && (point[0] ?? point[1] ?? point[2]) !== null)
    .map((point) => [...point] as [number | null, number | null, number | null, number])
    .sort((a, b) => (a[0] ?? a[1] ?? a[2] ?? 0) - (b[0] ?? b[1] ?? b[2] ?? 0));
  return { key, points };
}

/** GPU, CPU, and memory use from the run's system events. */
function systemSeries(events: string[]): Series[] {
  const rows = events
    .map((event) => {
      try {
        return JSON.parse(event) as HistoryRow;
      } catch {
        return null;
      }
    })
    .filter((row): row is HistoryRow => row !== null);
  const keys = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row)) keys.add(key);
  const wanted = [...keys]
    .filter((key) => /^system\.gpu\.\d+\.(gpu|memoryAllocated|powerWatts)$/.test(key) || key === "system.cpu" || key === "system.memory_percent")
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const label = (key: string) =>
    key
      .replace(/^system\.gpu\.(\d+)\.gpu$/, "GPU $1 utilization (%)")
      .replace(/^system\.gpu\.(\d+)\.memoryAllocated$/, "GPU $1 memory (%)")
      .replace(/^system\.gpu\.(\d+)\.powerWatts$/, "GPU $1 power (W)")
      .replace(/^system\.cpu$/, "CPU (%)")
      .replace(/^system\.memory_percent$/, "System memory (%)");
  return wanted.map((key) => toSeries(label(key), key, rows, false)).filter((series) => series.points.length > 0);
}

export async function getRunHistory({ entity, project, id, search, systemOnly, source }: RpcInput<typeof runHistoryRpc>): Promise<RpcOutput<typeof runHistoryRpc>> {
  const key = runKey(entity, project, id);
  const needle = search?.trim().toLowerCase() ?? "";
  const credentials = await requireCredentials(source);
  const cacheKey = JSON.stringify([source ?? "current", credentials.baseUrl, key, needle, !!systemOnly]);
  const cached = historyCache.get(cacheKey);
  if (cached && Date.now() - cached.at < HISTORY_CACHE_MS) return cached.history;
  for (const [cachedKey, entry] of historyCache) {
    if (Date.now() - entry.at > 10 * 60_000) historyCache.delete(cachedKey);
  }

  const location = { e: entity, p: project, r: id };
  if (systemOnly) {
    const data = await graphql<{ project: { run: { events?: string[] } | null } | null }>(
      credentials,
      `query($e: String!, $p: String!, $r: String!) { project(name: $p, entityName: $e) { run(name: $r) { events(samples: ${HISTORY_SAMPLES}) } } }`,
      location,
      HISTORY_DATA_TIMEOUT_MS,
    );
    if (!data.project?.run) throw new Error(`W&B has no run ${key}.`);
    const history = {
      fetchedAt: new Date().toISOString(),
      metrics: [],
      system: systemSeries(data.project.run.events ?? []).filter(({ key }) => key.toLowerCase().includes(needle)),
      omittedKeys: 0,
    };
    historyCache.set(cacheKey, { at: Date.now(), history });
    return history;
  }
  const keysData = await graphql<{ project: { run: { historyKeys: { keys?: Record<string, { typeCounts?: { type: string }[] }> } | null } | null } | null }>(
    credentials,
    "query($e: String!, $p: String!, $r: String!) { project(name: $p, entityName: $e) { run(name: $r) { historyKeys } } }",
    location,
    HISTORY_KEYS_TIMEOUT_MS,
  );
  const run = keysData.project?.run;
  if (!run) throw new Error(`W&B has no run ${key}.`);
  const numericKeys = Object.entries(run.historyKeys?.keys ?? {})
    .filter(([name, info]) => isChartKey(name) && info.typeCounts?.some((count) => count.type === "number"))
    .map(([name]) => name);
  const matchingKeys = numericKeys.filter((name) => name.toLowerCase().includes(needle));
  const priority = new Set(needle ? [needle, ...PREFERRED_METRICS] : PREFERRED_METRICS);
  const preferred = [...priority].flatMap((metric) => matchingKeys.filter((name) => name.toLowerCase() === metric));
  const remaining = matchingKeys.filter((name) => !preferred.includes(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const chartKeys = [...preferred, ...remaining].slice(0, MAX_CHART_KEYS);

  // Runtime and wall time ride along so the client can switch the x axis without refetching.
  const specs = chartKeys.map((name) => JSON.stringify({ keys: ["_step", "_runtime", "_timestamp", name], samples: HISTORY_SAMPLES }));
  const data = specs.length ? await graphql<{
    project: { run: { sampledHistory?: HistoryRow[][] } | null } | null;
  }>(
    credentials,
    "query($e: String!, $p: String!, $r: String!, $s: [JSONString!]!) { project(name: $p, entityName: $e) { run(name: $r) { sampledHistory(specs: $s) } } }",
    { ...location, s: specs },
    HISTORY_DATA_TIMEOUT_MS,
  ) : null;
  if (data && !data.project?.run) throw new Error(`W&B has no run ${key}.`);
  const sampled = data?.project?.run?.sampledHistory ?? [];
  const history: RunHistory = {
    fetchedAt: new Date().toISOString(),
    metrics: chartKeys.map((name, index) => toSeries(name, name, sampled[index] ?? [], true)),
    system: [],
    omittedKeys: matchingKeys.length - chartKeys.length,
  };
  historyCache.set(cacheKey, { at: Date.now(), history });
  return history;
}
