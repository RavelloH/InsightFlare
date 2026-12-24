import { type ReactNode, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

function createQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: 5 * 60 * 1000,
        staleTime: 15 * 1000,
        retry: 1,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
      },
    },
  });
  // Cards and their drawers share expensive, versioned conversion queries.
  // Keep explicit invalidation and manual refresh effective. A failed read may
  // have scanned its whole range already, so it is not repeated by itself.
  for (const operation of [
    "funnel-detail",
    "goal-summary",
    "goal-timeseries",
  ]) {
    client.setQueryDefaults(["dashboard", operation], {
      staleTime: 60_000,
      retry: false,
    });
  }
  return client;
}

let browserQueryClient: QueryClient | undefined;

export function getBrowserQueryClient(): QueryClient {
  if (typeof window === "undefined")
    throw new Error("Browser query client unavailable");
  browserQueryClient ??= createQueryClient();
  return browserQueryClient;
}
function getQueryClient(): QueryClient {
  return typeof window === "undefined"
    ? createQueryClient()
    : getBrowserQueryClient();
}

export function AppQueryProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(getQueryClient);

  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}
