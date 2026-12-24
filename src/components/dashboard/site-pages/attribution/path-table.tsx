import { Fragment, memo, useCallback, useMemo, useState } from "react";
import { sortLocalTableRows } from "@insightflare/product-ui/tabbed-table";
import { RiArrowRightSLine } from "@remixicon/react";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
} from "@/components/dashboard/common/tabbed-data-table-card";
import {
  CategoryLabel,
  type CategoryPresentation,
} from "@/components/dashboard/custom-dashboards/category-labels";
import type {
  AttributionPath,
  AttributionPathReport,
} from "@/lib/attribution/paths";
import type { AttributionDimension } from "@/lib/attribution/report";
import { numberFormat } from "@/lib/dashboard/format";
import {
  formatMinorAmount,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { formatDelay } from "./attribution-metrics";
import {
  type Dimensions,
  dimensionTabs,
  useValuePresentation,
} from "./attribution-values";

const DIMENSIONS: Dimensions = [
  "channel",
  "referrer_site",
  "referrer",
  "platform",
  "landing",
  "source",
  "medium",
  "campaign",
];

interface PathRow extends AttributionPath {
  readonly key: string;
  /** Set on the row that adds up the paths beyond the limit. */
  readonly otherPaths?: number;
  /** All conversions of the report, for shares. */
  readonly total: number;
}
type PathKey =
  "conversions" | "share" | "grossMinor" | "netMinor" | "averageDelayMs";
type Column = TabbedDataTableColumn<PathRow, PathKey, AttributionDimension>;

/** The same value several times in a row is shown once, with its count. */
function groupSteps(steps: readonly string[]) {
  const groups: { value: string; count: number }[] = [];
  for (const value of steps) {
    const last = groups.at(-1);
    if (last?.value === value) last.count += 1;
    else groups.push({ value, count: 1 });
  }
  return groups;
}

function PathLabel({
  path,
  earlierLabel,
  present,
}: {
  readonly path: AttributionPath;
  readonly earlierLabel: string;
  readonly present: (value: string) => CategoryPresentation;
}) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
      {path.earlier ? (
        <span className="text-muted-foreground">{earlierLabel}</span>
      ) : null}
      {groupSteps(path.steps).map(({ value, count }, index) => (
        <Fragment key={index}>
          {index || path.earlier ? (
            <RiArrowRightSLine
              aria-hidden
              className="size-3.5 shrink-0 text-muted-foreground"
            />
          ) : null}
          <span className="inline-flex min-w-0 max-w-64 items-center gap-1">
            <CategoryLabel presentation={present(value)} />
            {count > 1 ? (
              <span className="shrink-0 tabular-nums text-muted-foreground">
                ×{count}
              </span>
            ) : null}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

/** The most common journeys, by one dimension of their sessions. */
export const PathTable = memo(function PathTable({
  locale,
  messages,
  load,
  requestKey,
  currency,
  exponent,
  enabled,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  /** Reads the report by one dimension; the page may already have it. */
  readonly load: (
    dimension: AttributionDimension,
  ) => Promise<AttributionPathReport>;
  /** Changes with everything that the report depends on. */
  readonly requestKey: string;
  /** Null for conversions without an amount. */
  readonly currency: string | null;
  readonly exponent: number;
  readonly enabled: boolean;
}) {
  const labels = messages.attribution;
  const purchases = currency !== null;
  const [dimension, setDimension] = useState<AttributionDimension>(
    DIMENSIONS[0],
  );
  const tabs = useMemo(() => dimensionTabs(DIMENSIONS, messages), [messages]);
  const present = useValuePresentation(dimension, locale, messages);

  const columns = useMemo((): Column[] => {
    const amount = (key: "grossMinor" | "netMinor", label: string): Column => ({
      key,
      label,
      // Only orders the rows; the shown amount stays exact.
      getValue: (row) => Number(row[key]),
      format: (_value, row) => formatMinorAmount(row[key], exponent, locale),
      exportValue: (row) => formatMinorAmount(row[key], exponent, "en-US"),
    });
    return [
      {
        key: "conversions",
        label: purchases ? messages.revenue.orders : labels.conversions,
        getValue: (row) => row.conversions,
        format: (value) => numberFormat(locale, value),
      },
      {
        key: "share",
        label: labels.share,
        getValue: (row) => (row.total ? row.conversions / row.total : 0),
        format: (value) => formatRatio(value, locale),
      },
      ...(purchases
        ? [
            amount("grossMinor", messages.revenue.gross),
            amount("netMinor", messages.revenue.net),
          ]
        : []),
      {
        key: "averageDelayMs",
        label: labels.averageDelay,
        getValue: (row) => row.averageDelayMs ?? 0,
        format: (_value, row) => formatDelay(locale, row.averageDelayMs),
      },
    ];
  }, [exponent, labels, locale, messages, purchases]);

  /** The whole path as text, for the search and exports. */
  const describe = useCallback(
    (row: PathRow) =>
      row.otherPaths !== undefined
        ? formatI18nTemplate(labels.otherPaths, {
            count: numberFormat(locale, row.otherPaths),
          })
        : row.steps.length
          ? [
              ...(row.earlier ? [labels.pathSteps.earlier] : []),
              ...row.steps.map((value) => present(value).label),
            ].join(" > ")
          : labels.unattributed,
    [labels, locale, present],
  );
  const loader = useCallback<
    TabbedDataTableLoader<AttributionDimension, PathRow, PathKey>
  >(
    async ({ tab, search, sort }) => {
      const { groups } = await load(tab);
      const group = groups.find((item) => item.currency === currency);
      const total = group?.conversions ?? 0;
      const rows = (group?.paths ?? []).map((path): PathRow => ({
        ...path,
        total,
        key: JSON.stringify([path.earlier, path.steps]),
      }));
      if (group?.other)
        rows.push({
          ...group.other,
          steps: [],
          earlier: false,
          total,
          key: "other",
          otherPaths: group.other.paths,
        });
      const term = search.trim().toLowerCase();
      const matches = term
        ? rows.filter(
            (row) =>
              // May hold a match, because it adds up paths by total only.
              row.otherPaths !== undefined ||
              describe(row).toLowerCase().includes(term),
          )
        : rows;
      return {
        items: sortLocalTableRows(matches, sort, columns, tab, describe),
        pagination: { hasMore: false, nextCursor: null },
      };
    },
    [columns, currency, describe, load],
  );
  const key = JSON.stringify([requestKey, currency]);
  return (
    <TabbedDataTableCard<AttributionDimension, PathRow, PathKey>
      tabs={tabs}
      value={dimension}
      onValueChange={setDimension}
      columns={columns}
      loader={loader}
      queryEnabled={enabled}
      requestKey={key}
      contentTransitionKey={key}
      defaultSort={{ key: "conversions", direction: "desc" }}
      rowAdapter={{
        renderLabel: (row) =>
          row.steps.length ? (
            <PathLabel
              path={row}
              earlierLabel={labels.pathSteps.earlier}
              present={present}
            />
          ) : (
            describe(row)
          ),
        getKey: (row) => row.key,
        getSearchText: describe,
        getExportLabel: describe,
        // The page filter selects conversions, not their sessions.
        getInteractive: () => false,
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
