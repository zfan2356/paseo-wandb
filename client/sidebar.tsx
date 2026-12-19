import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ExternalLink, Loading, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { projectKey } from "../shared/subscriptions";
import { isLive, type WandbStatus, type WandbRun } from "../shared/wandb";
import { MAX_SELECTED } from "./model";
import { openRunInWorkspace, openRunsInWorkspace, REPORTS_ID, SCREEN_ID } from "./navigation";
import { LoggerList, RunList, StatusSummary } from "./runs";
import { displayRun, projectChanges } from "./notifications";
import { ProjectSubscriptions } from "./subscriptions";
import { summarize, useNow, useWandbStatus } from "./state";

/** Toasts when runs start, finish, or crash, so agent training does not go unnoticed. */
function useChangeToasts(status: WandbStatus | undefined) {
  const toast = useToast();
  const baselines = useRef(new Map<string, WandbRun[]>());
  useEffect(() => {
    if (!status) return;
    for (const change of projectChanges(baselines.current, status)) {
      toast.show(change.message, { variant: change.variant, durationMs: 8000 });
    }
  }, [status, toast]);
}

export function WandbPopover({ theme, layout, openScreen, close }: PluginPopoverProps) {
  const { data, isPending, error } = useWandbStatus();
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const now = useNow(15_000);
  const open = (run: WandbRun) => {
    close();
    if (!openRunInWorkspace(run)) openScreen({ screenId: SCREEN_ID, params: { run: run.key } });
  };
  // Several runs open in their workspace's tab when they share one, else in the runs screen.
  const openKeys = (workspaceId: string | null, keys: string[]) => {
    close();
    const picked = keys.slice(0, MAX_SELECTED);
    if (workspaceId && openRunsInWorkspace(workspaceId, picked)) return;
    if (picked.length) openScreen({ screenId: SCREEN_ID, params: { runs: picked.join(",") } });
  };
  return (
    <View style={{ padding: 12, gap: 12, minWidth: layout.compact ? undefined : 360, backgroundColor: theme.colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>Weights & Biases</Text>
        <Pressable accessibilityRole="button" onPress={() => setEditing(!editing)}>
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>{editing ? "Done" : "Subscriptions"}</Text>
        </Pressable>
      </View>
      {editing ? (
        <ScrollView style={{ maxHeight: 460 }}>
          <ProjectSubscriptions theme={theme} />
        </ScrollView>
      ) : isPending ? (
        <View style={{ height: 80 }}>
          <Loading />
        </View>
      ) : !data ? (
        <Text style={{ color: theme.colors.statusDanger }}>{error?.message}</Text>
      ) : !data.subscriptions.length ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          Choose projects in Subscriptions to see runs and receive notifications.
        </Text>
      ) : (
        <>
          <StatusSummary theme={theme} status={data} now={now} />
          <ScrollView style={{ maxHeight: 460 }}>
            <View style={{ gap: 12 }}>
              {data.subscriptions.map((project) => {
                const runs = data.runs.filter((run) => projectKey(run) === project).map(displayRun);
                const showRuns = data.subscriptions.length === 1 || expanded === project;
                const unavailable = data.unavailable?.includes(project);
                const live = runs.filter(isLive).length;
                return (
                  <View key={project} style={{ gap: 6 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <Pressable
                        style={{ flex: 1 }}
                        accessibilityRole="button"
                        accessibilityLabel={`Browse ${project}`}
                        onPress={() => {
                          close();
                          openScreen({ screenId: SCREEN_ID, params: { project } });
                        }}
                      >
                        <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>{project}</Text>
                        <Text style={{ color: unavailable ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: 12 }}>
                          {unavailable ? "Unavailable. Check project name and access." : `${live} live · ${runs.length - live} ended`}
                        </Text>
                      </Pressable>
                      {data.subscriptions.length > 1 && runs.length > 0 ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: showRuns }}
                          onPress={() => setExpanded(showRuns ? null : project)}
                        >
                          <Text style={{ color: theme.colors.accent, fontSize: 12 }}>{showRuns ? "Hide runs" : "Show runs"}</Text>
                        </Pressable>
                      ) : null}
                    </View>
                    {showRuns && !unavailable ? (
                      <RunList
                        theme={theme}
                        runs={runs}
                        now={now}
                        onOpen={open}
                        onOpenGroup={(group) =>
                          openKeys(
                            group[0]?.link?.workspaceId ?? null,
                            group.map((run) => run.key),
                          )
                        }
                      />
                    ) : null}
                  </View>
                );
              })}
              <LoggerList theme={theme} loggers={data.loggers} now={now} onOpen={openKeys} />
            </View>
          </ScrollView>
        </>
      )}
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open W&B Local runs"
          onPress={() => {
            close();
            openScreen({ screenId: SCREEN_ID, params: { source: "local" } });
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>W&B Local</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open all W&B runs"
          onPress={() => {
            close();
            openScreen({ screenId: SCREEN_ID });
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>Current runs</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open W&B reports"
          onPress={() => {
            close();
            openScreen({ screenId: REPORTS_ID });
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>Reports</Text>
        </Pressable>
        <ExternalLink href={data?.appUrl ?? "https://wandb.ai"} accessibilityLabel="Open Weights & Biases">
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>W&B home</Text>
        </ExternalLink>
      </View>
    </View>
  );
}

export function WandbSidebarItem({ theme, currentScreen, openPopover }: PluginSidebarItemProps) {
  const { data, error } = useWandbStatus();
  const now = useNow(30_000);
  useChangeToasts(data);

  let label = "W&B: …";
  let dot: string | null = null;
  if (data && !data.subscriptions.length) {
    label = "W&B: choose projects";
  } else if (data) {
    const summary = summarize(data, now);
    const scope = data.subscriptions.length === 1 ? data.subscriptions[0].split("/")[1] : `${data.subscriptions.length} projects`;
    const live = [summary.active ? `${summary.active} running` : null, summary.updating ? `${summary.updating} updating` : null].filter(Boolean);
    if (live.length === 0 && summary.waiting) live.push(`${summary.waiting} waiting`);
    if (live.length) {
      label = `W&B: ${scope} · ${live.join(", ")}`;
      dot = summary.nonFinite > 0 ? theme.colors.statusDanger : summary.stale > 0 ? theme.colors.statusWarning : theme.colors.statusSuccess;
    } else {
      label = `W&B: ${scope} · idle`;
      if (summary.ended > 0) dot = theme.colors.foregroundMuted;
    }
    if (summary.failedRecently > 0 || data.error || data.unavailable?.length) dot = theme.colors.statusDanger;
  } else if (error) {
    label = "W&B: error";
    dot = theme.colors.statusDanger;
  }

  return (
    <SidebarRow
      icon="Activity"
      label={label}
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openPopover(WandbPopover)}
      trailing={
        dot ? (
          <View style={{ paddingRight: 4 }}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: dot }} />
          </View>
        ) : undefined
      }
    />
  );
}
