import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { projectKey, subscriptionSettings } from "../shared/subscriptions";
import { projectsRpc } from "../shared/wandb";
import { Field } from "./controls";
import { STATUS_KEY } from "./state";

export function ProjectSubscriptions({ theme }: { theme: PluginTheme }) {
  const settings = useSettings(subscriptionSettings);
  const queryClient = useQueryClient();
  const fetchProjects = useRpc(projectsRpc);
  const [filter, setFilter] = useState("");
  const query = filter.trim().slice(0, 200);
  const qualified = /^[^/\s]+\/[^/\s]+$/.test(query);
  const search = (qualified ? query.split("/")[1] : query).toLowerCase();
  const projects = useQuery({
    queryKey: search ? ["wandb-projects", search] : ["wandb-projects"],
    queryFn: () => fetchProjects(search ? { search } : {}),
    staleTime: 60_000,
    retry: false,
  });
  if (settings.status === "loading") return <Text style={{ color: theme.colors.foregroundMuted }}>Loading subscriptions…</Text>;
  if (settings.status !== "ready") return <Text style={{ color: theme.colors.statusDanger }}>{settings.error}</Text>;
  const selected = settings.values.projects;
  const choices = new Set([...selected, ...(projects.data?.projects.map(projectKey) ?? [])]);
  if (qualified) choices.add(query);
  const toggle = async (key: string) => {
    const updated = selected.includes(key) ? selected.filter((item) => item !== key) : [...selected, key];
    if (await settings.save({ projects: updated }, settings.revision)) {
      await queryClient.invalidateQueries({ queryKey: STATUS_KEY });
    }
  };
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        Only selected projects are monitored on this host. Changes save automatically.
      </Text>
      <Field
        theme={theme}
        label="Find or enter a W&B project"
        placeholder="Search or enter entity/project"
        value={filter}
        onChange={setFilter}
        delayMs={200}
      />
      {settings.saveError || projects.error ? (
        <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError ?? projects.error?.message}</Text>
      ) : null}
      {projects.isPending ? <Text style={{ color: theme.colors.foregroundMuted }}>Loading projects…</Text> : null}
      {[...choices]
        .filter((key) => key.toLowerCase().includes(query.toLowerCase()))
        .map((key) => {
          const checked = selected.includes(key);
          return (
            <Pressable
              key={key}
              accessibilityRole="checkbox"
              accessibilityLabel={key}
              accessibilityState={{ checked }}
              disabled={settings.saving}
              onPress={() => toggle(key)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6 }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 13, flex: 1 }}>{key}</Text>
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>{checked ? "Subscribed ✓" : "Subscribe"}</Text>
            </Pressable>
          );
        })}
    </View>
  );
}
