import { subscriptionSettings } from "./shared/subscriptions";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { localConnectionRpc } from "./shared/instance";
import { graphql, localBaseUrl, loadLocalCredentials } from "./server/api";
import { getRunLogs, stopRun } from "./server/live";
import { getMediaFile, getMediaIndex } from "./server/media";
import { listProjects, queryRuns, runsByKey } from "./server/query";
import { getReport, getReportSeries, listReports } from "./server/reports";
import { getRunHistory, getWandbStatus } from "./server/wandb";
import {
  mediaFileRpc,
  mediaIndexRpc,
  projectsRpc,
  reportRpc,
  reportSeriesRpc,
  reportsRpc,
  runHistoryRpc,
  runLogsRpc,
  runsByKeyRpc,
  runsQueryRpc,
  stopRunRpc,
  wandbStatusRpc,
} from "./shared/wandb";

export default function contribute(server: PluginServerContext) {
  const subscriptions = server.registerSettings(subscriptionSettings);
  server.handle(localConnectionRpc, async () => {
    let url: string | null = null;
    try {
      url = await localBaseUrl();
      const response = await fetch(`${url}/graphql`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "{ __typename }" }),
        signal: AbortSignal.timeout(4_000) as RequestInit["signal"],
      });
      const result = await response.json() as { data?: { __typename?: string } };
      if (!response.ok || result.data?.__typename !== "Query") {
        throw new Error("W&B Local did not return a usable GraphQL response.");
      }
      const credentials = await loadLocalCredentials();
      const account = await graphql<{ viewer: { username: string } | null }>(credentials, "{ viewer { username } }", {}, 4_000);
      if (!account.viewer?.username) throw new Error("The local API key did not authenticate with W&B Local.");
      return { url, authenticated: true, error: null };
    } catch (error) {
      return { url, authenticated: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  server.handle(wandbStatusRpc, async (input, context) => {
    const settings = await subscriptions.read();
    if (settings.status === "invalid") throw new Error(settings.error);
    return getWandbStatus(input, context, [...new Set(settings.values.projects)]);
  });
  server.handle(runHistoryRpc, getRunHistory);
  server.handle(projectsRpc, listProjects);
  server.handle(runsQueryRpc, queryRuns);
  server.handle(runsByKeyRpc, runsByKey);
  server.handle(runLogsRpc, getRunLogs);
  server.handle(stopRunRpc, stopRun);
  server.handle(reportsRpc, listReports);
  server.handle(reportRpc, getReport);
  server.handle(reportSeriesRpc, getReportSeries);
  server.handle(mediaIndexRpc, getMediaIndex);
  server.handle(mediaFileRpc, getMediaFile);
  return () => {};
}
