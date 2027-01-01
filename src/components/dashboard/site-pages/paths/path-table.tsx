import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { sortLocalTableRows } from "@insightflare/product-ui/tabbed-table";
import { Clickable } from "@insightflare/ui/clickable";
import {
  RiArrowRightSLine,
  RiFilterLine,
  RiSearchLine,
} from "@remixicon/react";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
} from "@/components/dashboard/common/tabbed-data-table-card";
import {
  type ComparableRow,
  compareRows,
  type ComparisonTableSortKey,
  createSideColumns,
  MeasureSelect,
} from "@/components/dashboard/comparison/comparison-table";
import { numberFormat } from "@/lib/dashboard/format";
import { formatRatio } from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type {
  SessionPath,
  SessionPathDirection,
  SessionPathReport,
} from "@/lib/session-paths/report";

import { pathNodeLabel } from "./path-anchor-picker";

type Tab = "path";
type Measure = "sessions" | "share";
type Key = Measure | ComparisonTableSortKey;
type Column<ColumnKey extends string> = TabbedDataTableColumn<
  Row,
  ColumnKey,
  Tab
>;

interface Row extends SessionPath, ComparableRow<Row> {
  readonly key: string;
  /** The steps, with a mark where some are left out. */
  readonly names: readonly string[];
  /** All sessions with a path, for shares. */
  readonly total: number;
}

const REST = "rest";

/** The paths of one report, and what stands for one that it does not have. */
function pathRows(
  { paths, other, sessions: total }: SessionPathReport,
  namesOf: (path: SessionPath) => readonly string[],
) {
  const rows = paths.map((path): Row => {
    const key = JSON.stringify([path.steps, path.more]);
    return { ...path, names: namesOf(path), total, key, value: key };
  });
  if (other)
    rows.push({
      key: REST,
      value: null,
      steps: [],
      names: [],
      more: false,
      sessions: other.sessions,
      otherValues: other.paths,
      total,
    });
  const empty = (row: Row): Row => ({ ...row, sessions: 0, total });
  return { rows, empty };
}

/** Not for several paths in one, nor for one that only the other period has. */
const hasSessions = (row: Row) =>
  row.otherValues === undefined && row.sessions > 0;

/** The most common paths, now and before. */
export const PathTable = memo(function PathTable({
  locale,
  messages,
  direction,
  bounded,
  load,
  comparison,
  requestKey,
  enabled,
  onSelect,
  onSaveAsFunnel,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly direction: SessionPathDirection;
  /** The step at the other side is chosen, so it is always there. */
  readonly bounded: boolean;
  /** The page may already have the report. */
  readonly load: () => Promise<SessionPathReport>;
  /** Set while the page compares two periods or filters. */
  readonly comparison: {
    readonly label: string;
    readonly requestKey: string;
    readonly load: () => Promise<SessionPathReport>;
  } | null;
  /** Changes with everything that the report depends on. */
  readonly requestKey: string;
  readonly enabled: boolean;
  /** A path that sessions have now, with its description. */
  readonly onSelect: (path: SessionPath, label: string) => void;
  /** Only for those who can create funnels. */
  readonly onSaveAsFunnel?: (steps: readonly string[]) => void;
}) {
  const labels = messages.sessionPaths;
  const tabs = useMemo(
    () =>
      [
        { value: "path", label: labels.commonPaths, columnLabel: labels.path },
      ] as const,
    [labels],
  );
  const measures = useMemo(
    (): Column<Measure>[] => [
      {
        key: "sessions",
        label: messages.common.sessions,
        getValue: (row) => row.sessions,
        format: (value) => numberFormat(locale, value),
      },
      {
        key: "share",
        label: labels.share,
        getValue: (row) => (row.total ? row.sessions / row.total : 0),
        format: (value) => formatRatio(value, locale),
      },
    ],
    [labels, locale, messages],
  );
  const [measure, setMeasure] = useState<Measure>("sessions");
  const comparisonLabel = comparison?.label;
  const columns = useMemo(
    (): readonly Column<Key>[] =>
      comparisonLabel === undefined
        ? measures
        : createSideColumns<Row, Tab>({
            column: measures.find(({ key }) => key === measure)!,
            tab: "path",
            comparisonLabel,
            messages,
          }),
    [comparisonLabel, measure, measures, messages],
  );
  // The columns can change while the rows are on their way.
  const latestColumns = useRef(columns);
  useEffect(() => {
    latestColumns.current = columns;
  }, [columns]);
  const stepsOf = useCallback(
    ({ steps, more }: SessionPath) => {
      const names = steps.map(pathNodeLabel);
      if (!more) return names;
      const at = bounded ? 1 : 0;
      names.splice(direction === "forward" ? names.length - at : at, 0, "…");
      return names;
    },
    [bounded, direction],
  );
  /** The whole path as text, for the search and exports. */
  const describe = useCallback(
    (row: Row) =>
      row.otherValues === undefined
        ? row.names.join(" > ")
        : row.otherValues === null
          ? labels.restPaths
          : formatI18nTemplate(labels.otherPaths, {
              count: numberFormat(locale, row.otherValues),
            }),
    [labels, locale],
  );
  const loadReference = comparison?.load;
  const loader = useCallback<TabbedDataTableLoader<Tab, Row, Key>>(
    async ({ tab, search, sort }) => {
      const [current, reference] = (
        await Promise.all([load(), ...(loadReference ? [loadReference()] : [])])
      ).map((report) => pathRows(report, stepsOf));
      const rows = reference ? compareRows(current!, reference) : current!.rows;
      const term = search.trim().toLowerCase();
      const matches = term
        ? rows.filter(
            (row) =>
              // May hold a match, because it adds up paths by total only.
              row.otherValues !== undefined ||
              describe(row).toLowerCase().includes(term),
          )
        : rows;
      return {
        items: sortLocalTableRows(
          matches,
          sort,
          latestColumns.current,
          tab,
          describe,
        ),
        pagination: { hasMore: false, nextCursor: null },
      };
    },
    [describe, load, loadReference, stepsOf],
  );
  const key = JSON.stringify([requestKey, comparison?.requestKey]);
  return (
    <TabbedDataTableCard<Tab, Row, Key>
      tabs={tabs}
      columns={columns}
      loader={loader}
      queryEnabled={enabled}
      requestKey={key}
      contentTransitionKey={JSON.stringify([key, comparison && measure])}
      defaultSort={{
        key: comparison ? "current" : "sessions",
        direction: "desc",
      }}
      headerRight={
        <MeasureSelect<Measure>
          label={messages.attribution.compareBy}
          value={measure}
          options={
            comparison &&
            measures.map(({ key, label }) => [key, label] as const)
          }
          onChange={setMeasure}
        />
      }
      rowAdapter={{
        renderLabel: (row) =>
          row.otherValues === undefined ? (
            <span className="flex min-w-0 items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1">
                {row.names.map((name, index) => (
                  <Fragment key={index}>
                    {index ? (
                      <RiArrowRightSLine
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                    ) : null}
                    <span className="max-w-64 min-w-0 truncate" title={name}>
                      {name}
                    </span>
                  </Fragment>
                ))}
              </span>
              {/* A funnel has at least two steps. */}
              {onSaveAsFunnel && row.steps.length > 1 ? (
                // The margins keep it from making the row higher.
                <span
                  className="-my-1 flex shrink-0 pointer-coarse:hidden"
                  title={labels.saveAsFunnel}
                >
                  <Clickable
                    className="size-6 text-muted-foreground hover:text-foreground"
                    aria-label={`${labels.saveAsFunnel}: ${describe(row)}`}
                    onClick={(event) => {
                      // The row has an action of its own.
                      event.stopPropagation();
                      onSaveAsFunnel(row.steps);
                    }}
                  >
                    <RiFilterLine className="size-4" />
                  </Clickable>
                </span>
              ) : null}
            </span>
          ) : (
            describe(row)
          ),
        getKey: (row) => row.key,
        getSearchText: describe,
        getExportLabel: describe,
        getInteractive: hasSessions,
        getActions: (row) => [
          ...(hasSessions(row)
            ? [
                {
                  key: "sessions",
                  label: labels.viewSessions,
                  icon: <RiSearchLine />,
                  onSelect: () => onSelect(row, describe(row)),
                },
              ]
            : []),
          ...(onSaveAsFunnel && row.steps.length > 1
            ? [
                {
                  key: "funnel",
                  label: labels.saveAsFunnel,
                  icon: <RiFilterLine />,
                  onSelect: () => onSaveAsFunnel(row.steps),
                },
              ]
            : []),
        ],
      }}
      onRowClick={(row) => {
        if (hasSessions(row)) onSelect(row, describe(row));
      }}
      sortActionLabel={(label) =>
        formatI18nTemplate(messages.common.sortBy, { label })
      }
      loadingLabel={messages.common.loading}
      emptyLabel={messages.common.noData}
      errorLabel={labels.loadFailed}
      search={{
        actionLabel: messages.common.search,
        placeholder: (tab) =>
          formatI18nTemplate(messages.overview.searchInTab, {
            tab: tab.label,
          }),
      }}
      export={{ labels: messages.common.tableExport }}
    />
  );
});
