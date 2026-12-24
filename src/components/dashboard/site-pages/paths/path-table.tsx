import { Fragment, memo, useCallback, useMemo } from "react";
import { sortLocalTableRows } from "@insightflare/product-ui/tabbed-table";
import { Button } from "@insightflare/ui/button";
import { RiArrowRightSLine, RiFilterLine } from "@remixicon/react";

import {
  TabbedDataTableCard,
  type TabbedDataTableColumn,
  type TabbedDataTableLoader,
} from "@/components/dashboard/common/tabbed-data-table-card";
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
type Key = "sessions" | "share";
type Column = TabbedDataTableColumn<Row, Key, Tab>;

interface Row extends SessionPath {
  readonly key: string;
  /** The steps, with a mark where some are left out. */
  readonly names: readonly string[];
  /** Set on the row that adds up the paths beyond the limit. */
  readonly otherPaths?: number;
  /** All sessions with a path, for shares. */
  readonly total: number;
}

/** The most common paths. */
export const PathTable = memo(function PathTable({
  locale,
  messages,
  direction,
  bounded,
  load,
  requestKey,
  enabled,
  onSaveAsFunnel,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly direction: SessionPathDirection;
  /** The step at the other side is chosen, so it is always there. */
  readonly bounded: boolean;
  /** The page may already have the report. */
  readonly load: () => Promise<SessionPathReport>;
  /** Changes with everything that the report depends on. */
  readonly requestKey: string;
  readonly enabled: boolean;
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
  const columns = useMemo(
    (): Column[] => [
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
      row.otherPaths === undefined
        ? row.names.join(" > ")
        : formatI18nTemplate(labels.otherPaths, {
            count: numberFormat(locale, row.otherPaths),
          }),
    [labels, locale],
  );
  const loader = useCallback<TabbedDataTableLoader<Tab, Row, Key>>(
    async ({ tab, search, sort }) => {
      const { paths, other, sessions: total } = await load();
      const rows = paths.map((path): Row => ({
        ...path,
        names: stepsOf(path),
        total,
        key: JSON.stringify([path.steps, path.more]),
      }));
      if (other)
        rows.push({
          key: "other",
          steps: [],
          names: [],
          more: false,
          sessions: other.sessions,
          otherPaths: other.paths,
          total,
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
    [columns, describe, load, stepsOf],
  );
  return (
    <TabbedDataTableCard<Tab, Row, Key>
      tabs={tabs}
      columns={columns}
      loader={loader}
      queryEnabled={enabled}
      requestKey={requestKey}
      contentTransitionKey={requestKey}
      defaultSort={{ key: "sessions", direction: "desc" }}
      rowAdapter={{
        renderLabel: (row) =>
          row.otherPaths === undefined ? (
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
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0 text-muted-foreground"
                  aria-label={`${labels.saveAsFunnel}: ${describe(row)}`}
                  title={labels.saveAsFunnel}
                  onClick={() => onSaveAsFunnel(row.steps)}
                >
                  <RiFilterLine />
                </Button>
              ) : null}
            </span>
          ) : (
            describe(row)
          ),
        getKey: (row) => row.key,
        getSearchText: describe,
        getExportLabel: describe,
        // A path is not a condition of the filter.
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
