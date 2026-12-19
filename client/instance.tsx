import type { PluginRpcContract } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback } from "react";
import type { input, ZodType } from "zod";

const localClients = new WeakMap<QueryClient, QueryClient>();
const localScopes = new WeakSet<QueryClient>();

export function useIsLocalInstance(): boolean {
  return localScopes.has(useQueryClient());
}

export function LocalInstance({ children }: { children: ReactNode }) {
  const installation = useQueryClient();
  let client = localClients.get(installation);
  if (!client) {
    client = new QueryClient();
    localClients.set(installation, client);
    localScopes.add(client);
  }
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export function useInstanceRpc<Input extends ZodType<unknown, object>, Output extends ZodType>(contract: PluginRpcContract<Input, Output>) {
  const call = useRpc(contract);
  const local = useIsLocalInstance();
  return useCallback((value: input<Input>) => call(local ? { ...value, source: "local" } : value), [call, local]);
}
