import { createContext, type ReactNode, useContext, useMemo } from "react";

import {
  useDashboardDeferredReadTransport,
  useDashboardQueryReady,
} from "@/components/dashboard/shell/dashboard-query-provider";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { DeferredPrivateReads } from "@/lib/dashboard/client/request";

interface CardReadState {
  /** False until the default range of the dashboard is in effect. */
  readonly ready: boolean;
  readonly transport: PrivateReadTransport | undefined;
}

// Outside the grid (editor previews) cards read immediately from the API.
const CardReadContext = createContext<CardReadState>({
  ready: true,
  transport: undefined,
});

/**
 * Serves card reads streamed by SSR. The shared hook retires the handoff as
 * soon as the window, filters or comparison differ from the first render, so
 * later reads always go to the API.
 */
export function DashboardReadTransportProvider({
  ready,
  reads,
  children,
}: {
  readonly ready: boolean;
  readonly reads: DeferredPrivateReads | null | undefined;
  readonly children: ReactNode;
}) {
  const transport = useDashboardDeferredReadTransport(reads);
  // A page that is being left, or whose time zone is not settled yet, starts
  // no more reads.
  const settled = useDashboardQueryReady() && ready;
  const value = useMemo(
    () => ({ ready: settled, transport }),
    [settled, transport],
  );
  return (
    <CardReadContext.Provider value={value}>
      {children}
    </CardReadContext.Provider>
  );
}

/** Keep the shared SSR transport while pausing reads for a distant card. */
export function CardReadVisibilityProvider({
  active,
  children,
}: {
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const parent = useCardReadState();
  const value = useMemo(
    () => ({ ...parent, ready: parent.ready && active }),
    [parent, active],
  );
  return (
    <CardReadContext.Provider value={value}>
      {children}
    </CardReadContext.Provider>
  );
}

export function useCardReadState(): CardReadState {
  return useContext(CardReadContext);
}
