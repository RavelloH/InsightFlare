import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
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
  formatPathsThrough,
  isAnchorOfGrouping,
  normalizeSessionPathAnchor,
  parseExcludedNodes,
  parsePathsThrough,
  parseSessionPathAnchor,
  SESSION_PATH_DIRECTIONS,
  SESSION_PATH_DIRECTORIES,
  SESSION_PATH_EXCLUDE_LIMIT,
  SESSION_PATH_NODES,
  SESSION_PATH_STEPS,
  type SessionPath,
  type SessionPathGrouping,
  type SessionPathOptions,
  sessionPathTarget,
} from "@/lib/session-paths/report";

import {
  PathAnchorPicker,
  pathNodeLabel,
  PathNodePicker,
} from "./path-anchor-picker";
import { PathConditions } from "./path-conditions";
import { createPathDiagram } from "./path-diagram";
import { createPathMetricItems } from "./path-metrics";
import { boxWithin, type ChosenPathNode, PathNodeMenu } from "./path-node-menu";
import {
  type ListedPathSessions,
  PathSessionsDrawer,
} from "./path-sessions-drawer";
import { PathTable } from "./path-table";
import { SavePathAsFunnel } from "./save-path-as-funnel";

/** The parameters that only this page has. */
const PATH_PARAMS = [
  "nodes",
  "direction",
  "steps",
  "start",
  "end",
  "missed",
  "ids",
  "directories",
  "exclude",
  "through",
];
/** Removed with a change after which the steps have other numbers. */
const NUMBERED_PARAMS = ["through"];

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

/** More choices among the actions of the page, which are not always there. */
function OptionalAction({
  shown,
  children,
}: {
  readonly shown: boolean;
  readonly children: ReactNode;
}) {
  // The margins take back the gap and the room for focus rings.
  return (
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
        transitionKey={shown ? "shown" : "hidden"}
      >
        {shown ? (
          <div className="flex items-center gap-2 py-0.5 pr-0.5 pl-2">
            {children}
          </div>
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}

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
    const grouping: SessionPathGrouping = {
      mergeIds: searchParams.get("ids") !== "keep",
      directories:
        SESSION_PATH_DIRECTORIES.find(
          (item) => String(item) === searchParams.get("directories"),
        ) ?? 0,
    };
    const read = (name: "start" | "end") => {
      const anchor = searchParams.get(name);
      return anchor !== null && parseSessionPathAnchor(anchor)
        ? normalizeSessionPathAnchor(anchor, grouping)
        : null;
    };
    const nodes =
      SESSION_PATH_NODES.find((item) => item === searchParams.get("nodes")) ??
      SESSION_PATH_NODES[0];
    const steps =
      SESSION_PATH_STEPS.find(
        (item) => String(item) === searchParams.get("steps"),
      ) ?? DEFAULT_SESSION_PATH_STEPS;
    const start = read("start");
    const end = read("end");
    // What makes no difference now may do so with other options.
    const matters = (node: string) =>
      node !== start &&
      node !== end &&
      (nodes === "both" || node.startsWith("page:") === (nodes === "pages")) &&
      isAnchorOfGrouping(node, grouping);
    return {
      nodes,
      direction:
        SESSION_PATH_DIRECTIONS.find(
          (item) => item === searchParams.get("direction"),
        ) ?? SESSION_PATH_DIRECTIONS[0],
      steps,
      start,
      end,
      missed: end !== null && searchParams.get("missed") === "1",
      ...grouping,
      exclude: (
        parseExcludedNodes(searchParams.get("exclude"), grouping) ?? []
      ).filter(matters),
      through:
        parsePathsThrough(searchParams.get("through"), {
          steps,
          ...grouping,
        }) ?? [],
    };
  }, [searchParams]);
  const { nodes, direction, steps, start, end, missed, exclude, through } =
    options;
  const { mergeIds, directories } = options;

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
  const reference = useMemo(
    () =>
      pathsQuery(
        siteId,
        comparison?.window ?? window,
        comparison?.filters ?? filters,
        options,
      ),
    [comparison?.filters, comparison?.window, filters, options, siteId, window],
  );
  const comparisonQuery = useQuery({
    ...reference,
    placeholderData: keep,
    enabled: queryReady && comparison !== null,
  });
  const report = query.data?.report;
  const shown = query.data?.options ?? options;
  const loading =
    query.isPending || query.isFetching || comparisonQuery.isFetching;
  const load = useCallback(
    async () => (await queryClient.ensureQueryData(main)).report,
    [main, queryClient],
  );
  const loadReference = useCallback(
    async () => (await queryClient.ensureQueryData(reference)).report,
    [queryClient, reference],
  );
  const compares = comparison !== null;
  const comparisonLabel = dashboardComparisonLabel(messages, comparison);
  const tableComparison = useMemo(
    () =>
      compares
        ? {
            label: comparisonLabel,
            requestKey: JSON.stringify(reference.queryKey),
            load: loadReference,
          }
        : null,
    [compares, comparisonLabel, loadReference, reference],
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

  // All excluded ones, also those that make no difference now.
  const setExclude = (next: readonly string[]) => {
    const rest = (
      parseExcludedNodes(searchParams.get("exclude"), options) ?? []
    ).filter((node) => !exclude.includes(node));
    const all = [...new Set([...rest, ...next])];
    setParam(
      "exclude",
      all.length ? JSON.stringify(all) : "",
      "",
      NUMBERED_PARAMS,
    );
  };
  const setThrough = (next: SessionPathOptions["through"]) =>
    setParam("through", next.length ? formatPathsThrough(next) : "", "");
  const canExclude =
    (parseExcludedNodes(searchParams.get("exclude"), options) ?? []).length <
    SESSION_PATH_EXCLUDE_LIMIT;
  const setAnchor = (
    side: "start" | "end",
    value: string,
    remove: readonly string[] = [],
  ) =>
    setParam(side, value, "", [
      ...NUMBERED_PARAMS,
      // Nothing can be missed without an end.
      ...(side === "end" && !value ? ["missed"] : []),
      ...remove,
    ]);
  const setGrouping = (
    name: "ids" | "directories",
    value: string,
    fallback: string,
    change: Partial<SessionPathGrouping>,
  ) => {
    const grouping = { mergeIds, directories, ...change };
    // No page is a merged one of another grouping.
    const gone = (["start", "end"] as const).filter((side) => {
      const anchor = normalizeSessionPathAnchor(
        searchParams.get(side),
        grouping,
      );
      return anchor !== null && !isAnchorOfGrouping(anchor, grouping);
    });
    setParam(name, value, fallback, [
      ...NUMBERED_PARAMS,
      ...gone,
      ...(gone.includes("end") ? ["missed"] : []),
    ]);
  };
  const excludeNode = (node: string) => setExclude([...exclude, node]);

  const formatValue = useCallback(
    (value: number) => numberFormat(locale, value),
    [locale],
  );
  const sessions = report?.sessions ?? 0;
  const labelsOf = useCallback(
    ({ direction, nodes, start }: SessionPathOptions) => {
      const side = direction === "forward" ? labels.forward : labels.backward;
      return {
        side,
        end: nodes === "events" ? side.noEvent : side.end,
        step: (step: number) =>
          step === 1 && direction === "backward"
            ? labels.end.anchor
            : step === 1 && start
              ? labels.start.anchor
              : formatI18nTemplate(side.step, {
                  step: direction === "forward" ? step : step - 1,
                }),
      };
    },
    [labels],
  );
  const current = labelsOf(options);
  const diagram = useMemo(() => {
    const { direction } = shown;
    const { side, end, step } = labelsOf(shown);
    const target = sessionPathTarget(shown);
    const share = (value: number, of: number) =>
      formatRatio(of ? value / of : 0, locale);
    const { columnSessions, ...chart } = createPathDiagram(
      report?.flows ?? [],
      direction,
      {
        node: pathNodeLabel,
        other: labels.otherNodes,
        end,
        more: labels.moreSteps,
        single: labels.noOtherStep,
        target:
          direction === "forward" ? labels.end.anchor : labels.start.anchor,
        step,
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
  }, [labels, labelsOf, locale, report, sessions, shown]);

  const scope = filterScopePreferenceFromDocument(filters);
  const failed = query.isError && !report;

  const hidden = useMemo(
    () => [...exclude, ...[start, end].filter((node) => node !== null)],
    [end, exclude, start],
  );
  const frame = useRef<HTMLDivElement>(null);
  const [chosen, setChosen] = useState<ChosenPathNode | null>(null);
  const [funnelSteps, setFunnelSteps] = useState<readonly string[] | null>(
    null,
  );
  const [listed, setListed] = useState<ListedPathSessions | null>(null);
  const reportQuery = query.data;
  const listPath = useCallback(
    ({ steps, more, sessions }: SessionPath, label: string) => {
      if (!reportQuery) return;
      const { options, window, filters, report } = reportQuery;
      setListed({
        label,
        detail: [
          formatI18nTemplate(labels.nodeSessions, {
            count: formatValue(sessions),
          }),
          formatRatio(sessions / report.sessions, locale),
        ].join(" · "),
        selection: { steps, more },
        options,
        window,
        filters,
      });
    },
    [formatValue, labels, locale, reportQuery],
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
                  setParam(
                    "nodes",
                    value,
                    SESSION_PATH_NODES[0],
                    NUMBERED_PARAMS,
                  )
                }
              />
              <SectionSelect
                label={labels.direction}
                value={direction}
                options={SESSION_PATH_DIRECTIONS.map(
                  (item) => [item, labels[item].title] as const,
                )}
                onChange={(value) =>
                  setParam(
                    "direction",
                    value,
                    SESSION_PATH_DIRECTIONS[0],
                    NUMBERED_PARAMS,
                  )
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
                  grouping={options}
                  enabled={queryReady}
                  onChange={(value) => setAnchor(item, value)}
                />
              ))}
              <OptionalAction shown={end !== null}>
                <SectionSelect
                  label={labels.outcome}
                  value={missed ? "missed" : "reached"}
                  options={[
                    ["reached", labels.sessionsEnd],
                    ["missed", labels.missedEnd],
                  ]}
                  onChange={(value) =>
                    setParam(
                      "missed",
                      value === "missed" ? "1" : "",
                      "",
                      NUMBERED_PARAMS,
                    )
                  }
                />
              </OptionalAction>
              <PathNodePicker
                messages={messages}
                siteId={siteId}
                window={window}
                label={labels.exclude}
                display={labels.exclude}
                nodes={nodes}
                hidden={hidden}
                grouping={options}
                enabled={queryReady}
                disabled={!canExclude}
                onChange={excludeNode}
              />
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
                  setParam(
                    "steps",
                    value,
                    String(DEFAULT_SESSION_PATH_STEPS),
                    through.some(({ step }) => step > Number(value))
                      ? NUMBERED_PARAMS
                      : [],
                  )
                }
              />
              <OptionalAction shown={nodes !== "events"}>
                <SectionSelect
                  label={labels.ids}
                  value={mergeIds ? "merge" : "keep"}
                  options={[
                    ["merge", labels.mergeIds],
                    ["keep", labels.keepIds],
                  ]}
                  onChange={(value) =>
                    setGrouping("ids", value, "merge", {
                      mergeIds: value === "merge",
                    })
                  }
                />
                <SectionSelect
                  label={labels.directories}
                  value={String(directories)}
                  options={SESSION_PATH_DIRECTORIES.map(
                    (item) =>
                      [
                        String(item),
                        item
                          ? formatI18nTemplate(labels.mergeDirectories, {
                              count: item,
                            })
                          : labels.keepDirectories,
                      ] as const,
                  )}
                  onChange={(value) =>
                    setGrouping("directories", value, "0", {
                      directories: SESSION_PATH_DIRECTORIES.find(
                        (item) => String(item) === value,
                      ),
                    })
                  }
                />
              </OptionalAction>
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
        <PathConditions
          messages={messages}
          through={through}
          exclude={exclude}
          stepLabel={current.step}
          endLabel={current.end}
          onThrough={setThrough}
          onExclude={setExclude}
          onClear={() => setExclude([])}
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
                missed: shown.missed,
                through: shown.through.length > 0,
                report,
                previous: comparison ? comparisonQuery.data?.report : null,
                comparisonLabel,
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
                    ...(missed ? [labels.missedNotice] : []),
                    ...(nodes !== "events" && directories
                      ? [labels.directoriesNotice]
                      : []),
                    ...(exclude.length ? [labels.excludedNotice] : []),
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
                      start || end || exclude.length || through.length
                        ? labels.empty
                        : messages.common.noData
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
                    through={through}
                    onAnchor={(side, node) =>
                      // A new end is chosen to see how sessions get there.
                      setAnchor(side, node, side === "end" ? ["missed"] : [])
                    }
                    onThrough={setThrough}
                    onExclude={canExclude ? excludeNode : undefined}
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
              comparison={tableComparison}
              requestKey={JSON.stringify(main.queryKey)}
              enabled={queryReady}
              onSelect={listPath}
              onSaveAsFunnel={canManage ? setFunnelSteps : undefined}
            />
          </div>
        )}
      </AutoTransition>
      <PathSessionsDrawer
        locale={locale}
        messages={messages}
        siteId={siteId}
        pathname={pathname}
        listed={listed}
        onClose={() => setListed(null)}
      />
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
