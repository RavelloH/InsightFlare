import { useEffect, useRef, useState } from "react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Skeleton } from "@insightflare/ui/skeleton";
import { useQuery } from "@tanstack/react-query";

import { AnalysisLoadError } from "@/components/dashboard/site-pages/common/analysis-load-error";
import { fetchGoalSummary } from "@/lib/dashboard/client/data/index";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { describeFilterExpression } from "@/lib/dashboard/filter-description";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { GoalDefinition } from "@/lib/dashboard-api/client/edge";
import {
  analyticsFilterRegistry,
  type FilterDocument,
  parseFilterDsl,
} from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { GoalActions } from "./goal-actions";
import { GoalVisualizationAdapter } from "./goal-visualization";
const noop = () => undefined;
export function goalFilterSummary(
  goal: GoalDefinition,
  messages: Pick<AppMessages, "conditionDescription" | "filterBuilder">,
): string {
  try {
    return describeFilterExpression(
      parseFilterDsl(goal.filterDsl, analyticsFilterRegistry).root,
      analyticsFilterRegistry,
      messages,
    );
  } catch {
    return goal.filterDsl;
  }
}
export function GoalCardSkeleton({
  locale,
  labels,
  canManage,
}: {
  readonly locale: Locale;
  readonly labels: AppMessages["goals"];
  readonly canManage: boolean;
}) {
  return (
    <Card className="h-full min-w-0" data-goal-card-skeleton="true">
      <CardHeader className="flex items-center justify-between gap-3 space-y-0">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Skeleton className="h-5 w-44" />
        </div>
        <div className="pointer-events-none">
          <GoalActions
            labels={labels}
            canManage={canManage}
            onOpen={noop}
            onEdit={noop}
            onDelete={noop}
          />
        </div>
      </CardHeader>
      <CardContent>
        <div className="mb-4 space-y-1 text-sm">
          <Skeleton className="h-4 w-full" />
        </div>
        <GoalVisualizationAdapter locale={locale} labels={labels} loading />
      </CardContent>
    </Card>
  );
}
export function goalSummaryQueryKey(
  siteId: string,
  goal: Pick<GoalDefinition, "id" | "semanticFingerprint">,
  window: TimeWindow,
  filterKey: string,
  scope: string,
) {
  return [
    "dashboard",
    "goal-summary",
    siteId,
    goal.id,
    goal.semanticFingerprint,
    window.from,
    window.to,
    window.timeZone,
    filterKey,
    scope,
  ] as const;
}
function useNearViewport() {
  const ref = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || typeof IntersectionObserver === "undefined") {
      if (typeof IntersectionObserver === "undefined") setNear(true);
      return;
    }
    const element = ref.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);
  return { ref, near };
}
export function GoalCard({
  goal,
  siteId,
  locale,
  labels,
  messages,
  window,
  filters,
  filterKey,
  comparisonQuery,
  paused = false,
  canManage,
  onOpen,
  onEdit,
  onDelete,
}: {
  readonly goal: GoalDefinition;
  readonly siteId: string;
  readonly locale: Locale;
  readonly labels: AppMessages["goals"];
  readonly messages: Pick<
    AppMessages,
    "conditionDescription" | "filterBuilder"
  >;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  readonly filterKey: string;
  readonly paused?: boolean;
  readonly comparisonQuery?: DashboardComparisonQuery | null;
  readonly canManage: boolean;
  readonly onOpen: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const { ref, near } = useNearViewport();
  const comparisonFilterKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  const summary = useQuery({
    queryKey: goalSummaryQueryKey(siteId, goal, window, filterKey, "auto"),
    queryFn: ({ signal }) =>
      fetchGoalSummary(siteId, goal.id, window, filters, {
        signal,
        goalSemanticFingerprint: goal.semanticFingerprint,
      }),
    enabled: !paused && near,
  });
  const comparisonSummary = useQuery({
    queryKey: comparisonQuery
      ? goalSummaryQueryKey(
          siteId,
          goal,
          comparisonQuery.window,
          comparisonFilterKey,
          "auto",
        )
      : ["dashboard", "goal-summary-comparison-disabled", siteId, goal.id],
    queryFn: ({ signal }) => {
      if (!comparisonQuery) {
        throw new Error("Comparison query is not enabled");
      }
      return fetchGoalSummary(
        siteId,
        goal.id,
        comparisonQuery.window,
        comparisonQuery.filters,
        {
          signal,
          goalSemanticFingerprint: goal.semanticFingerprint,
        },
      );
    },
    enabled: !paused && near && Boolean(comparisonQuery),
  });
  return (
    <div ref={ref} className="h-full min-w-0">
      <Card className="relative h-full min-w-0">
        <div
          className="-my-4 flex min-h-0 min-w-0 flex-1 cursor-pointer flex-col space-y-4 py-4 transition-colors hover:bg-accent/30 focus-visible:ring-2 focus-visible:ring-ring"
          role="button"
          tabIndex={0}
          aria-label={`${labels.open}: ${goal.name}`}
          onClick={onOpen}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            onOpen();
          }}
        >
          <CardHeader className="flex items-center justify-between gap-3 space-y-0 pr-16">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <CardTitle className="min-w-0 truncate text-base">
                {goal.name}
              </CardTitle>
            </div>
          </CardHeader>
          <CardContent>
            <p className="mb-4 line-clamp-2 text-sm text-muted-foreground">
              {goalFilterSummary(goal, messages)}
            </p>
            {summary.isError ? (
              <AnalysisLoadError
                message={labels.detailLoadError}
                retryLabel={labels.retry}
                onRetry={() => {
                  void summary.refetch();
                  if (comparisonSummary.isError)
                    void comparisonSummary.refetch();
                }}
              />
            ) : (
              <GoalVisualizationAdapter
                summary={summary.data?.data.summary}
                comparisonSummary={comparisonSummary.data?.data.summary}
                locale={locale}
                labels={labels}
                loading={summary.isFetching || !summary.data}
                comparisonLoading={
                  Boolean(comparisonQuery) &&
                  (comparisonSummary.isFetching || !comparisonSummary.data)
                }
              />
            )}
          </CardContent>
        </div>
        <div className="absolute right-4 top-4">
          <GoalActions
            labels={labels}
            canManage={canManage}
            onOpen={onOpen}
            onEdit={onEdit}
            onDelete={onDelete}
          />
        </div>
      </Card>
    </div>
  );
}
