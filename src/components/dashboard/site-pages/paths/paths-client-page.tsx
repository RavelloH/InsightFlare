import { useCallback, useMemo, useRef, useState } from "react";
import { SankeyChart } from "@insightflare/product-ui/charts";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { PageHeading } from "@insightflare/ui/page-heading";
import { RiRouteLine } from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { PageNotes } from "@/components/dashboard/common/page-notes";
import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import {
  dashboardComparisonLabel,
  useDashboardComparisonQuery,
} from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { SectionSelect } from "@/components/dashboard/site-pages/attribution/section-select";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import { useDashboardQuery } from "@/components/dashboard/site-pages/common/use-dashboard-query";
import { fetchSessionPaths } from "@/lib/dashboard/client/data/session-paths";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import { numberFormat } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { formatRatio } from "@/lib/dashboard-api/client/revenue-format";
import type { FilterDocument } from "@/lib/filter-contract";
import { filterScopePreferenceFromDocument } from "@/lib/filter-contract/scope-preference";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import {
  DEFAULT_SESSION_PATH_STEPS,
  isMergedAnchor,
  normalizeSessionPathAnchor,
  parseSessionPathAnchor,
  SESSION_PATH_DIRECTIONS,
  SESSION_PATH_NODES,
  SESSION_PATH_STEPS,
  type SessionPathOptions,
  sessionPathTarget,
} from "@/lib/session-paths/report";

import { PathAnchorPicker, pathNodeLabel } from "./path-anchor-picker";
import { createPathDiagram } from "./path-diagram";
import { createPathMetricItems } from "./path-metrics";
import { boxWithin, type ChosenPathNode, PathNodeMenu } from "./path-node-menu";
import { PathTable } from "./path-table";
import { SavePathAsFunnel } from "./save-path-as-funnel";

/** The parameters that only this page has. */
const PATH_PARAMS = ["nodes", "direction", "steps", "start", "end", "ids"];

const pathsQuery = (
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  options: SessionPathOptions,
) => ({
  queryKey: [
    "dashboard",
    "session-paths",
    siteId,
    options,
    window.from,
    window.to,
    window.timeZone,
    filterQueryKey(filters),
  ],
  // The last report stays while the next one loads, and has to be shown with
  // the options that it was made with.
  queryFn: async ({ signal }: { signal: AbortSignal }) => ({
    options,
    window,
    filters,
    report: await fetchSessionPaths(siteId, window, filters, options, signal),
  }),
});

export function PathsClientPage({
  locale,
  messages,
  siteId,
  pathname,
  canManage = false,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly pathname: string;
  readonly canManage?: boolean;
}) {
  const labels = messages.sessionPaths;
  const { window, filters, queryReady } = useDashboardQuery();
  const comparison = useDashboardComparisonQuery(window, filters);
  const searchParams = useLiveSearchParams();
  const queryClient = useQueryClient();

  const options = useMemo((): SessionPathOptions => {
    const mergeIds = searchParams.get("ids") !== "keep";
    const read = (name: "start" | "end") => {
      const anchor = searchParams.get(name);
      return anchor !== null && parseSessionPathAnchor(anchor)
        ? normalizeSessionPathAnchor(anchor, mergeIds)
        : null;
    };
    return {
      nodes:
        SESSION_PATH_NODES.find((item) => item === searchParams.get("nodes")) ??
        SESSION_PATH_NODES[0],
      direction:
        SESSION_PATH_DIRECTIONS.find(
          (item) => item === searchParams.get("direction"),
        ) ?? SESSION_PATH_DIRECTIONS[0],
      steps:
        SESSION_PATH_STEPS.find(
          (item) => String(item) === searchParams.get("steps"),
        ) ?? DEFAULT_SESSION_PATH_STEPS,
      start: read("start"),
      end: read("end"),
      mergeIds,
    };
  }, [searchParams]);
  const { nodes, direction, steps, start, end, mergeIds } = options;

  const keep = <Report,>(
    data: Report | undefined,
    last: { readonly queryKey: readonly unknown[] } | undefined,
  ) => (last?.queryKey[2] === siteId ? data : undefined);
  const main = useMemo(
    () => pathsQuery(siteId, window, filters, options),
    [filters, options, siteId, window],
  );
  const query = useQuery({
    ...main,
    placeholderData: keep,
    enabled: queryReady,
  });
  const comparisonQuery = useQuery({
    ...pathsQuery(
      siteId,
      comparison?.window ?? window,
      comparison?.filters ?? filters,
      options,
    ),
    placeholderData: keep,
    enabled: queryReady && comparison !== null,
  });
  const report = query.data?.report;
  const shown = query.data?.options ?? options;
  const loading =
    query.isPending || query.isFetching || comparisonQuery.isFetching;
  const load = useCallback(
    async () => (await queryClient.fetchQuery(main)).report,
    [main, queryClient],
  );

  /** Values that are the default stay out of the address. */
  const setParam = useCallback(
    (
      name: string,
      value: string,
      fallback: string,
      remove: readonly string[] = [],
    ) => {
      const params = new URLSearchParams(searchParams.toString());
      for (const other of remove) params.delete(other);
      if (value === fallback) params.delete(name);
      else params.set(name, value);
      const next = serializeDashboardSearchParams(params);
      replaceUrlWithoutNavigation(next ? `${pathname}?${next}` : pathname);
    },
    [pathname, searchParams],
  );

  const formatValue = useCallback(
    (value: number) => numberFormat(locale, value),
    [locale],
  );
  const sessions = report?.sessions ?? 0;
  const diagram = useMemo(() => {
    const { direction, nodes, start } = shown;
    const side = direction === "forward" ? labels.forward : labels.backward;
    const target = sessionPathTarget(shown);
    const share = (value: number, of: number) =>
      formatRatio(of ? value / of : 0, locale);
    const { columnSessions, ...chart } = createPathDiagram(
      report?.flows ?? [],
      direction,
      {
        node: pathNodeLabel,
        other: labels.otherNodes,
        end: nodes === "events" ? side.noEvent : side.end,
        more: labels.moreSteps,
        single: labels.noOtherStep,
        target:
          direction === "forward" ? labels.end.anchor : labels.start.anchor,
        step: (step) =>
          step === 1 && direction === "backward"
            ? labels.end.anchor
            : step === 1 && start
              ? labels.start.anchor
              : formatI18nTemplate(side.step, {
                  step: direction === "forward" ? step : step - 1,
                }),
      },
      (value, of) => [
        { label: side.shareOfStep, value: share(value, of) },
        { label: labels.shareOfSessions, value: share(value, sessions) },
      ],
      target === null || !report
        ? null
        : { node: target, single: report.single },
    );
    return {
      ...chart,
      columnDetails: columnSessions.map((value) =>
        value === null
          ? ""
          : `${numberFormat(locale, value)} (${share(value, sessions)})`,
      ),
    };
  }, [labels, locale, report, sessions, shown]);

  const scope = filterScopePreferenceFromDocument(filters);
  const failed = query.isError && !report;

  const frame = useRef<HTMLDivElement>(null);
  const [chosen, setChosen] = useState<ChosenPathNode | null>(null);
  const [funnelSteps, setFunnelSteps] = useState<readonly string[] | null>(
    null,
  );
  const chooseNode = (id: string, element: SVGElement) => {
    const choice = diagram.choices.get(id);
    const node = diagram.nodes.find((item) => item.id === id);
    if (!choice || !node || !query.data) return;
    const count = diagram.links.reduce(
      (sum, { source, target, value }) => [
        sum[0]! + (source === id ? value : 0),
        sum[1]! + (target === id ? value : 0),
      ],
      [0, 0],
    );
    setChosen({
      ...choice,
      detail: [
        diagram.columnLabels[choice.column],
        formatI18nTemplate(labels.nodeSessions, {
          count: formatValue(Math.max(...count)),
        }),
      ]
        .filter(Boolean)
        .join(" · "),
      options: query.data.options,
      window: query.data.window,
      filters: query.data.filters,
      element,
      box: boxWithin(element, frame),
    });
  };
  return (
    <div className="space-y-6">
      <div>
        <PageHeading
          title={labels.title}
          subtitle={labels.subtitle}
          actions={
            <>
              <SectionSelect
                label={labels.nodesLabel}
                value={nodes}
                options={SESSION_PATH_NODES.map(
                  (item) => [item, labels.nodes[item]] as const,
                )}
                onChange={(value) =>
                  setParam("nodes", value, SESSION_PATH_NODES[0])
                }
              />
              <SectionSelect
                label={labels.direction}
                value={direction}
                options={SESSION_PATH_DIRECTIONS.map(
                  (item) => [item, labels[item].title] as const,
                )}
                onChange={(value) =>
                  setParam("direction", value, SESSION_PATH_DIRECTIONS[0])
                }
              />
              {(["start", "end"] as const).map((item) => (
                <PathAnchorPicker
                  key={item}
                  messages={messages}
                  siteId={siteId}
                  window={window}
                  side={item}
                  value={options[item] ?? ""}
                  mergeIds={mergeIds}
                  enabled={queryReady}
                  onChange={(value) => setParam(item, value, "")}
                />
              ))}
              <SectionSelect
                label={labels.steps}
                value={String(steps)}
                options={SESSION_PATH_STEPS.map(
                  (item) =>
                    [
                      String(item),
                      formatI18nTemplate(labels.stepCount, { count: item }),
                    ] as const,
                )}
                onChange={(value) =>
                  setParam("steps", value, String(DEFAULT_SESSION_PATH_STEPS))
                }
              />
              {/* The margins take back the gap and the room for focus rings. */}
              <AutoResizer
                initial={false}
                duration={0.2}
                animateWidth
                animateHeight={false}
                className="-my-0.5 -mr-0.5 -ml-2"
              >
                <AutoTransition
                  initial={false}
                  duration={0.15}
                  transitionKey={nodes === "events" ? "events" : "pages"}
                >
                  {nodes === "events" ? null : (
                    <div className="py-0.5 pr-0.5 pl-2">
                      <SectionSelect
                        label={labels.ids}
                        value={mergeIds ? "merge" : "keep"}
                        options={[
                          ["merge", labels.mergeIds],
                          ["keep", labels.keepIds],
                        ]}
                        onChange={(value) =>
                          setParam(
                            "ids",
                            value,
                            "merge",
                            // No original address is a merged one.
                            value === "keep"
                              ? (["start", "end"] as const).filter((item) =>
                                  isMergedAnchor(searchParams.get(item)),
                                )
                              : [],
                          )
                        }
                      />
                    </div>
                  )}
                </AutoTransition>
              </AutoResizer>
            </>
          }
        />
        <PageNotes
          notes={
            filters.root
              ? [
                  scope === "event"
                    ? labels.eventFilterNotice
                    : labels.filterNotice,
                ]
              : []
          }
        />
      </div>
      <AutoTransition
        initial={false}
        duration={0.15}
        transitionKey={failed ? "failed" : "report"}
      >
        {failed ? (
          <ResourceEmptyState
            icon={<RiRouteLine className="size-6" />}
            title={labels.loadFailed}
          />
        ) : (
          <div className="space-y-6">
            <MetricSummaryGrid
              columns={4}
              loading={loading}
              items={createPathMetricItems({
                locale,
                messages,
                start: shown.start !== null,
                end: shown.end !== null,
                report,
                previous: comparison ? comparisonQuery.data?.report : null,
                comparisonLabel: dashboardComparisonLabel(messages, comparison),
              })}
            />
            <Card>
              <CardHeader className="space-y-1">
                <CardTitle className="inline-flex items-center gap-2">
                  <RiRouteLine className="size-4" />
                  {labels.diagram}
                </CardTitle>
                <p className="text-xs text-muted-foreground">
                  {[
                    labels.diagramDescription,
                    ...(nodes === "pages" ? [] : [labels.passiveEvents]),
                    ...(start || end ? [labels.firstVisit] : []),
                  ].join(" ")}
                </p>
              </CardHeader>
              <CardContent>
                <div ref={frame} className="relative">
                  <SankeyChart
                    nodes={diagram.nodes}
                    links={diagram.links}
                    columnLabels={diagram.columnLabels}
                    columnDetails={diagram.columnDetails}
                    onNodeSelect={chooseNode}
                    className="h-96"
                    ariaLabel={labels.diagram}
                    valueLabel={messages.common.sessions}
                    formatValue={formatValue}
                    loading={query.isPending || query.isFetching}
                    loadingLabel={messages.common.loading}
                    emptyLabel={
                      start || end ? labels.empty : messages.common.noData
                    }
                  />
                  <PathNodeMenu
                    locale={locale}
                    messages={messages}
                    siteId={siteId}
                    pathname={pathname}
                    chosen={chosen}
                    start={start}
                    end={end}
                    onClose={() => setChosen(null)}
                    onAnchor={(side, node) => setParam(side, node, "")}
                  />
                </div>
              </CardContent>
            </Card>
            <PathTable
              locale={locale}
              messages={messages}
              direction={direction}
              bounded={sessionPathTarget(options) !== null}
              load={load}
              requestKey={JSON.stringify(main.queryKey)}
              enabled={queryReady}
              onSaveAsFunnel={canManage ? setFunnelSteps : undefined}
            />
          </div>
        )}
      </AutoTransition>
      {canManage ? (
        <SavePathAsFunnel
          messages={messages}
          siteId={siteId}
          window={window}
          steps={funnelSteps}
          funnelHref={(id) => {
            const params = new URLSearchParams(searchParams.toString());
            for (const name of PATH_PARAMS) params.delete(name);
            params.set(DETAIL_QUERY_PARAM, id);
            return `${pathname.replace(/\/paths$/, "/funnels")}?${serializeDashboardSearchParams(params)}`;
          }}
          onClose={() => setFunnelSteps(null)}
        />
      ) : null}
    </div>
  );
}
