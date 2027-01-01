import { type ReactNode, useMemo, useState } from "react";
import { RiArrowDownSLine, RiArrowUpSLine } from "@remixicon/react";
import { AnimatePresence, useReducedMotion } from "motion/react";

import { useIsCoarsePointer } from "../../../hooks/use-coarse-pointer";
import { cn } from "../../../lib/utils";
import {
  DataTableSkeletonRows as TabbedDataTableSkeletonRows,
  DataTableSwitch,
} from "../data-table-switch";
import type {
  TabbedDataTableColumn,
  TabbedDataTableRowAction,
  TabbedDataTableRowAdapter,
  TabbedDataTableRowBase,
  TabbedDataTableRowContext,
  TabbedDataTableSortState,
  TabbedDataTableTab,
} from "../tabbed-table.types";
import {
  createTabRecord,
  firstSortableColumnKey,
  getColumnsForTab,
} from "../tabbed-table.utils";
import { TableCell, TableHead, TableRow } from "../table";
import { AnimatedDataTableRow } from "./animated-data-table-row";
import { RowActionsDrawer } from "./row-actions-drawer";
import { TabbedScrollMaskCard } from "./tabbed-scroll-mask-card";
import { useLoadMoreSentinel } from "./use-load-more-sentinel";

type NonEmptyTabs<TTab extends string> = readonly [
  TabbedDataTableTab<TTab>,
  ...TabbedDataTableTab<TTab>[],
];

export type TabbedDataTableViewState =
  "ready" | "loading" | "loading-more" | "empty" | "error";

type ViewRowAdapter<
  TRow extends TabbedDataTableRowBase,
  TTab extends string,
  TKey extends string,
> = Pick<
  TabbedDataTableRowAdapter<TRow, TTab, TKey>,
  | "renderLabel"
  | "getKey"
  | "getActive"
  | "getInteractive"
  | "getClassName"
  | "onClick"
  | "getActions"
  | "getExportLabel"
>;

export interface TabbedDataTableViewProps<
  TTab extends string,
  TRow extends TabbedDataTableRowBase,
  TKey extends string = string,
> {
  tabs: NonEmptyTabs<TTab>;
  columns:
    | readonly TabbedDataTableColumn<TRow, TKey, TTab>[]
    | ((tab: TTab) => readonly TabbedDataTableColumn<TRow, TKey, TTab>[]);
  rows: readonly TRow[];
  rowsByTab?: Partial<Record<TTab, readonly TRow[]>>;
  state: TabbedDataTableViewState;
  value?: TTab;
  defaultValue?: TTab;
  onValueChange?: (value: TTab) => void;
  sortByTab?: Partial<Record<TTab, TabbedDataTableSortState<TKey>>>;
  defaultSort?: TabbedDataTableSortState<TKey>;
  onSortChange?: (tab: TTab, sort: TabbedDataTableSortState<TKey>) => void;
  sortActionLabel?: (columnLabel: string) => string;
  labelColumnLabel?: string | ((tab: TabbedDataTableTab<TTab>) => string);
  loadingLabel: string;
  emptyLabel: string;
  errorLabel?: string;
  loadingMoreLabel?: string;
  hasMore?: boolean;
  onLoadMore?: () => void;
  loadingRows?: ReactNode;
  footer?: ReactNode;
  headerRight?: ReactNode;
  headerHidden?: boolean;
  className?: string;
  tabsListClassName?: string;
  tabTriggerClassName?: string;
  viewportClassName?: string;
  scrollAxis?: "vertical" | "both";
  syncKey?: string | number | boolean | null;
  contentKey?: string | number;
  rowKeyPrefix?: string;
  rowAdapter?: ViewRowAdapter<TRow, TTab, TKey>;
  renderLabel?: (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) => ReactNode;
  progress?: false | "sort" | TKey;
  getRowKey?: (row: TRow, tab: TTab) => string;
  getRowActive?: (row: TRow, tab: TTab) => boolean;
  getRowInteractive?: (row: TRow, tab: TTab) => boolean;
  getRowClassName?: (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) => string | undefined;
  onRowClick?: (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) => void;
  getRowActions?: (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) => readonly TabbedDataTableRowAction[];
  getRowCopyText?: (row: TRow, tab: TTab) => string;
  formatNumber?: (value: number, row: TRow, tab: TTab) => ReactNode;
  animate?: boolean;
  /** The rows keep their own order until a header is pressed, so no
   * column shows as sorted. */
  sortIdle?: boolean;
  /** Share bars measure against the column total (default) or its largest
   * value, for measures that do not add up. */
  progressBasis?: "total" | "max";
  /** A previous value drawn as a thin line along the row's foot, on the
   * same scale as the share bar. */
  progressReference?: (row: TRow, tab: TTab) => number | null | undefined;
  progressReferenceColor?: string;
}

interface TabbedDataTableHeaderProps<
  TTab extends string,
  TRow extends TabbedDataTableRowBase,
  TKey extends string,
> {
  tabs: NonEmptyTabs<TTab>;
  tab: TTab;
  columns: readonly TabbedDataTableColumn<TRow, TKey, TTab>[];
  sort: TabbedDataTableSortState<TKey>;
  labelColumnLabel?: string | ((tab: TabbedDataTableTab<TTab>) => string);
  sortActionLabel?: (columnLabel: string) => string;
  onSortChange: (tab: TTab, sort: TabbedDataTableSortState<TKey>) => void;
  sortIdle?: boolean;
}

export function TabbedDataTableHeader<
  TTab extends string,
  TRow extends TabbedDataTableRowBase,
  TKey extends string,
>({
  tabs,
  tab,
  columns,
  sort,
  labelColumnLabel,
  sortActionLabel,
  onSortChange,
  sortIdle = false,
}: TabbedDataTableHeaderProps<TTab, TRow, TKey>) {
  const tabMeta = tabs.find((candidate) => candidate.value === tab) ?? tabs[0];
  const firstColumnLabel =
    typeof labelColumnLabel === "function"
      ? labelColumnLabel(tabMeta)
      : (labelColumnLabel ?? tabMeta.columnLabel ?? tabMeta.label);

  return (
    <TableRow className="hover:bg-transparent">
      <TableHead className="h-8 p-0">
        <div className="px-4">{firstColumnLabel}</div>
      </TableHead>
      {columns.map((column) => {
        const sortable = column.sortable !== false;
        const active = !sortIdle && sort.key === column.key;

        return (
          <TableHead
            key={column.key}
            aria-sort={
              sortable && active
                ? sort.direction === "asc"
                  ? "ascending"
                  : "descending"
                : "none"
            }
            className={cn("h-8 w-20 p-0", column.widthClassName)}
          >
            <div
              className={cn(
                "flex px-2",
                column.align === "start" ? "justify-start" : "justify-end",
              )}
            >
              <button
                type="button"
                aria-label={
                  sortable ? sortActionLabel?.(column.label) : undefined
                }
                className={cn(
                  "inline-flex min-w-0 max-w-full items-center gap-1 whitespace-nowrap transition-colors",
                  active ? "text-foreground" : "text-muted-foreground",
                  !sortable && "cursor-default",
                  column.headerClassName,
                )}
                onClick={() => {
                  if (!sortable) return;
                  onSortChange(tab, {
                    key: column.key,
                    direction:
                      active && sort.direction === "desc" ? "asc" : "desc",
                  });
                }}
              >
                <span className="truncate" title={column.label}>
                  {column.label}
                </span>
                {sortable ? (
                  active ? (
                    sort.direction === "desc" ? (
                      <RiArrowDownSLine className="size-3.5" />
                    ) : (
                      <RiArrowUpSLine className="size-3.5" />
                    )
                  ) : (
                    <span className="inline-flex flex-col leading-none text-muted-foreground">
                      <RiArrowUpSLine className="-mb-1 size-3.5" />
                      <RiArrowDownSLine className="-mt-1 size-3.5" />
                    </span>
                  )
                ) : null}
              </button>
            </div>
          </TableHead>
        );
      })}
    </TableRow>
  );
}

interface TabbedDataTableRowsProps<
  TTab extends string,
  TRow extends TabbedDataTableRowBase,
  TKey extends string,
> {
  tab: TTab;
  rows: readonly TRow[];
  columns: readonly TabbedDataTableColumn<TRow, TKey, TTab>[];
  sort: TabbedDataTableSortState<TKey>;
  source: "card" | "search";
  rowAdapter?: ViewRowAdapter<TRow, TTab, TKey>;
  renderLabel?: (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) => ReactNode;
  progress?: false | "sort" | TKey;
  rowKeyPrefix?: string;
  getRowKey?: (row: TRow, tab: TTab) => string;
  getRowActive?: (row: TRow, tab: TTab) => boolean;
  getRowInteractive?: (row: TRow, tab: TTab) => boolean;
  getRowClassName?: (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) => string | undefined;
  onRowClick?: (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) => void;
  getRowActions?: (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) => readonly TabbedDataTableRowAction[];
  getRowCopyText?: (row: TRow, tab: TTab) => string;
  formatNumber?: (value: number, row: TRow, tab: TTab) => ReactNode;
  progressBasis?: "total" | "max";
  progressReference?: (row: TRow, tab: TTab) => number | null | undefined;
  progressReferenceColor?: string;
}

export function TabbedDataTableRows<
  TTab extends string,
  TRow extends TabbedDataTableRowBase,
  TKey extends string,
>({
  tab,
  rows,
  columns,
  sort,
  source,
  rowAdapter,
  renderLabel,
  progress = "sort",
  rowKeyPrefix,
  getRowKey,
  getRowActive,
  getRowInteractive,
  getRowClassName,
  onRowClick,
  getRowActions,
  getRowCopyText,
  formatNumber,
  progressBasis = "total",
  progressReference,
  progressReferenceColor = "var(--muted-foreground)",
}: TabbedDataTableRowsProps<TTab, TRow, TKey>) {
  const reduceMotion = useReducedMotion() ?? false;
  const touch = useIsCoarsePointer();
  // The row is kept after closing so that the drawer can animate out.
  const [tapped, setTapped] = useState<{
    row: TRow;
    id: number;
    open: boolean;
  } | null>(null);
  const click = rowAdapter?.onClick ?? onRowClick;
  const actionsOf = rowAdapter?.getActions ?? getRowActions;
  // A clickable row that declares no actions keeps its direct click.
  const opensDrawer = touch && (actionsOf !== undefined || !click);
  const labelOf = (
    row: TRow,
    context: TabbedDataTableRowContext<TRow, TTab, TKey>,
  ) =>
    (
      rowAdapter?.renderLabel ??
      renderLabel ??
      ((fallbackRow: TRow) => fallbackRow.key ?? "")
    )(row, context);
  const valueOf = (
    row: TRow,
    column: TabbedDataTableColumn<TRow, TKey, TTab>,
  ) => {
    const value = column.getValue(row, tab);
    return (
      column.format?.(value, row, tab) ??
      formatNumber?.(value, row, tab) ??
      value
    );
  };
  const progressColumn =
    progress === false
      ? null
      : (columns.find((column) =>
          progress === "sort"
            ? column.key === sort.key
            : column.key === progress,
        ) ?? columns[0]);
  const progressOf = (row: TRow) => {
    if (!progressColumn) return 0;
    const value = Number(
      progressColumn.sortValue?.(row, tab) ?? progressColumn.getValue(row, tab),
    );
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };
  const referenceOf = (row: TRow) => {
    const value = Number(progressReference?.(row, tab) ?? 0);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };
  const progressTotal = !progressColumn
    ? 0
    : progressBasis === "max"
      ? Math.max(
          0,
          ...rows.flatMap((row) => [progressOf(row), referenceOf(row)]),
        )
      : rows.reduce((sum, row) => sum + progressOf(row), 0);
  const share = (value: number) =>
    progressTotal > 0 ? Math.min(100, (value / progressTotal) * 100) : 0;

  const tappedContext = tapped && { row: tapped.row, tab, sort, source };
  const list = (
    <AnimatePresence initial={false} mode="popLayout">
      {rows.map((row, index) => {
        const key =
          rowAdapter?.getKey?.(row, tab) ??
          getRowKey?.(row, tab) ??
          row.key ??
          String(index);
        const progressPercent = share(progressOf(row));
        const referencePercent = share(referenceOf(row));
        const context = { row, tab, sort, source };
        const active =
          rowAdapter?.getActive?.(row, tab) ??
          getRowActive?.(row, tab) ??
          false;
        const interactive =
          opensDrawer ||
          (rowAdapter?.getInteractive?.(row, tab) ??
            getRowInteractive?.(row, tab) ??
            Boolean(click));

        return (
          <AnimatedDataTableRow
            key={`${rowKeyPrefix ?? source}-${tab}-${key}`}
            reduceMotion={reduceMotion}
            className={cn(
              "group/row bg-no-repeat transition-[background-size,filter] duration-300 ease-out hover:bg-transparent",
              interactive
                ? "cursor-pointer hover:brightness-95"
                : "cursor-default",
              active && "brightness-95",
              rowAdapter?.getClassName?.(row, context),
              getRowClassName?.(row, context),
            )}
            style={
              !progressColumn
                ? undefined
                : referencePercent > 0
                  ? {
                      backgroundImage: `linear-gradient(90deg, ${progressReferenceColor} 0%, ${progressReferenceColor} 100%), linear-gradient(90deg, var(--muted) 0%, var(--muted) 100%)`,
                      backgroundSize: `${referencePercent.toFixed(2)}% 2px, ${progressPercent.toFixed(2)}% 100%`,
                      backgroundPosition: "left bottom, left top",
                    }
                  : {
                      backgroundImage:
                        "linear-gradient(90deg, var(--muted) 0%, var(--muted) 100%)",
                      backgroundSize: `${progressPercent.toFixed(2)}% 100%`,
                      backgroundPosition: "left top",
                    }
            }
            onClick={() =>
              opensDrawer
                ? setTapped({ row, id: (tapped?.id ?? 0) + 1, open: true })
                : click?.(row, context)
            }
          >
            <TableCell className="whitespace-normal p-0 align-top">
              <div className="px-4 py-2 leading-5 whitespace-normal break-words">
                {labelOf(row, context)}
              </div>
            </TableCell>
            {columns.map((column, columnIndex) => {
              return (
                <TableCell key={column.key} className="p-0">
                  <div
                    className={cn(
                      columnIndex === columns.length - 1
                        ? "px-4 py-2"
                        : "px-2 py-2",
                      column.align === "start" ? "text-left" : "text-right",
                      column.className,
                    )}
                  >
                    {valueOf(row, column)}
                  </div>
                </TableCell>
              );
            })}
          </AnimatedDataTableRow>
        );
      })}
    </AnimatePresence>
  );

  return (
    <>
      {list}
      {tappedContext ? (
        <RowActionsDrawer
          key={tapped.id}
          open={tapped.open}
          title={labelOf(tappedContext.row, tappedContext)}
          details={columns.map((column) => ({
            key: column.key,
            label: column.label,
            value: valueOf(tappedContext.row, column),
          }))}
          actions={actionsOf?.(tappedContext.row, tappedContext) ?? []}
          copyText={
            rowAdapter?.getExportLabel?.(tappedContext.row, tab) ??
            getRowCopyText?.(tappedContext.row, tab) ??
            tappedContext.row.key ??
            ""
          }
          onClose={() => setTapped({ ...tapped, open: false })}
        />
      ) : null}
    </>
  );
}

export function TabbedDataTableView<
  TTab extends string,
  TRow extends TabbedDataTableRowBase,
  TKey extends string = string,
>({
  tabs,
  columns,
  rows,
  rowsByTab,
  state,
  value,
  defaultValue,
  onValueChange,
  sortByTab: controlledSortByTab,
  defaultSort,
  onSortChange,
  sortActionLabel,
  labelColumnLabel,
  loadingLabel,
  emptyLabel,
  errorLabel,
  loadingMoreLabel,
  hasMore = false,
  onLoadMore,
  loadingRows,
  footer,
  headerRight,
  headerHidden,
  className,
  tabsListClassName,
  tabTriggerClassName,
  viewportClassName,
  scrollAxis,
  syncKey,
  contentKey,
  rowKeyPrefix,
  rowAdapter,
  renderLabel,
  progress = "sort",
  getRowKey,
  getRowActive,
  getRowInteractive,
  getRowClassName,
  onRowClick,
  getRowActions,
  getRowCopyText,
  formatNumber,
  animate = true,
  sortIdle = false,
  progressBasis,
  progressReference,
  progressReferenceColor,
}: TabbedDataTableViewProps<TTab, TRow, TKey>) {
  const controlled = value !== undefined;
  const [internalTab, setInternalTab] = useState<TTab>(
    defaultValue ?? tabs[0].value,
  );
  const selectedTab = value ?? internalTab;
  const activeTab = tabs.some((tab) => tab.value === selectedTab)
    ? selectedTab
    : tabs[0].value;
  const activeColumns = getColumnsForTab(columns, activeTab);
  const activeRows = rowsByTab?.[activeTab] ?? rows;
  const canLoadMore = state === "ready" && hasMore && onLoadMore !== undefined;
  const setLoadMoreSentinel = useLoadMoreSentinel({
    enabled: canLoadMore,
    onReachEnd: onLoadMore,
  });
  const [internalSortByTab, setInternalSortByTab] = useState<
    Record<TTab, TabbedDataTableSortState<TKey>>
  >(() =>
    createTabRecord(tabs, (tab) => {
      const tabColumns = getColumnsForTab(columns, tab.value);
      return {
        key:
          (tab.defaultSort?.key as TKey | undefined) ??
          defaultSort?.key ??
          firstSortableColumnKey(tabColumns),
        direction:
          tab.defaultSort?.direction ?? defaultSort?.direction ?? "desc",
      };
    }),
  );
  const effectiveSortByTab = createTabRecord(tabs, (tab) => {
    const configured =
      controlledSortByTab?.[tab.value] ?? internalSortByTab[tab.value];
    const tabColumns = getColumnsForTab(columns, tab.value);
    if (
      configured &&
      tabColumns.some(
        (column) => column.key === configured.key && column.sortable !== false,
      )
    ) {
      return configured;
    }

    return {
      key:
        (tab.defaultSort?.key as TKey | undefined) ??
        defaultSort?.key ??
        firstSortableColumnKey(tabColumns),
      direction: tab.defaultSort?.direction ?? defaultSort?.direction ?? "desc",
    };
  });
  const activeSort = effectiveSortByTab[activeTab];
  const displayRows = useMemo(() => {
    // When no sorting owner is supplied, this view owns sorting. Product
    // controllers pass onSortChange and keep server-side sorting authoritative.
    if (onSortChange) return activeRows;

    const sortColumn = activeColumns.find(
      (column) => column.key === activeSort.key,
    );
    if (!sortColumn || sortColumn.sortable === false) return activeRows;

    const direction = activeSort.direction === "asc" ? 1 : -1;
    return [...activeRows].sort((left, right) => {
      const leftValue =
        sortColumn.sortValue?.(left, activeTab) ??
        sortColumn.getValue(left, activeTab);
      const rightValue =
        sortColumn.sortValue?.(right, activeTab) ??
        sortColumn.getValue(right, activeTab);
      const difference = (leftValue - rightValue) * direction;
      if (difference !== 0) return difference;
      return String(left.key ?? "").localeCompare(String(right.key ?? ""));
    });
  }, [
    activeColumns,
    activeRows,
    activeSort.direction,
    activeSort.key,
    activeTab,
    onSortChange,
  ]);
  const handleTabChange = (next: TTab) => {
    if (!controlled) setInternalTab(next);
    onValueChange?.(next);
  };
  const handleSortChange = (
    tab: TTab,
    next: TabbedDataTableSortState<TKey>,
  ) => {
    if (onSortChange) {
      onSortChange(tab, next);
      return;
    }
    setInternalSortByTab((previous) => ({ ...previous, [tab]: next }));
  };
  const contentRows =
    state === "error" ? (
      <TableRow>
        <TableCell
          colSpan={1 + activeColumns.length}
          className="h-24 text-center text-destructive"
          role="alert"
        >
          {errorLabel ?? emptyLabel}
        </TableCell>
      </TableRow>
    ) : (
      <TabbedDataTableRows
        tab={activeTab}
        rows={displayRows}
        columns={activeColumns}
        sort={activeSort}
        source="card"
        rowAdapter={rowAdapter}
        renderLabel={renderLabel}
        progress={progress}
        rowKeyPrefix={rowKeyPrefix}
        getRowKey={getRowKey}
        getRowActive={getRowActive}
        getRowInteractive={getRowInteractive}
        getRowClassName={getRowClassName}
        onRowClick={onRowClick}
        getRowActions={getRowActions}
        getRowCopyText={getRowCopyText}
        formatNumber={formatNumber}
        progressBasis={progressBasis}
        progressReference={progressReference}
        progressReferenceColor={progressReferenceColor}
      />
    );
  const loadMoreSkeletonRows =
    state === "loading-more" && !footer ? (
      <TabbedDataTableSkeletonRows
        count={3}
        colSpan={1 + activeColumns.length}
        keyPrefix={`loading-more-${activeTab}`}
        statusLabel={loadingMoreLabel ?? loadingLabel}
      />
    ) : null;
  const loadMoreSentinelRow = canLoadMore ? (
    <TableRow
      aria-hidden="true"
      className="pointer-events-none h-px border-0 hover:bg-transparent"
    >
      <TableCell
        colSpan={1 + activeColumns.length}
        className="h-px border-0 p-0"
      >
        <div ref={setLoadMoreSentinel} className="h-px" />
      </TableCell>
    </TableRow>
  ) : null;

  return (
    <TabbedScrollMaskCard
      value={activeTab}
      onValueChange={handleTabChange}
      tabs={tabs}
      headerRight={headerRight}
      headerHidden={headerHidden}
      className={className}
      tabsListClassName={tabsListClassName}
      tabTriggerClassName={tabTriggerClassName}
      viewportClassName={viewportClassName}
      scrollAxis={scrollAxis}
      syncKey={syncKey ?? `${activeTab}:${activeRows.length}`}
    >
      <DataTableSwitch
        loading={state === "loading"}
        hasContent={
          state === "ready" || state === "loading-more" || state === "error"
        }
        loadingLabel={loadingLabel}
        emptyLabel={emptyLabel}
        colSpan={1 + activeColumns.length}
        header={
          <TabbedDataTableHeader
            tabs={tabs}
            tab={activeTab}
            columns={activeColumns}
            sort={activeSort}
            labelColumnLabel={labelColumnLabel}
            sortActionLabel={sortActionLabel}
            onSortChange={handleSortChange}
            sortIdle={sortIdle}
          />
        }
        rows={contentRows}
        loadingRows={loadingRows}
        footer={
          state === "ready" || state === "loading-more" ? (
            <>
              {footer}
              {loadMoreSkeletonRows}
              {loadMoreSentinelRow}
            </>
          ) : null
        }
        // Keep the table instance mounted while rows are appended. The row
        // list animates individual additions; changing this key on row count
        // would crossfade the entire table when a load-more request completes.
        contentKey={contentKey ?? activeTab}
        animate={animate}
      />
    </TabbedScrollMaskCard>
  );
}
