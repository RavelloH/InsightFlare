import {
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type Key,
  memo,
  type ReactNode,
  type RefCallback,
  useMemo,
  useRef,
} from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Table, TableCell, TableHeader } from "@insightflare/ui/table";

import { cn } from "../utils/cn";
import { AnalyticsTableCard } from "./analytics-table-card";
import { useInfiniteTableSentinel } from "./use-infinite-table-sentinel";
import { useSkeletonRowMotion } from "./use-skeleton-row-motion";
type AnalyticsDataTableRowProps = Pick<
  ComponentPropsWithoutRef<"tr">,
  | "aria-hidden"
  | "aria-label"
  | "className"
  | "onClick"
  | "onKeyDown"
  | "role"
  | "tabIndex"
> & {
  [key: `data-${string}`]: string | undefined;
};
export interface AnalyticsDataTableRow {
  children: ReactNode;
  props?: AnalyticsDataTableRowProps;
}
export interface AnalyticsDataTableProps<TRow> {
  toolbar?: ReactNode;
  /** Inline table notices occupy the card width, outside the horizontal scroll. */
  notice?: ReactNode;
  header: ReactNode;
  rows: readonly TRow[];
  renderRow: (row: TRow, index: number) => AnalyticsDataTableRow;
  renderSkeletonRow: (index: number) => ReactNode;
  getRowKey: (row: TRow, index: number) => Key;
  skeletonRows: number;
  columnCount: number;
  loading?: boolean;
  loadingMore?: boolean;
  error?: boolean;
  errorContent: ReactNode;
  emptyContent: ReactNode;
  appendError?: boolean;
  appendErrorContent?: ReactNode;
  hasMore?: boolean;
  onLoadMore?: () => void;
  minTableWidth?: string;
  /** Limits the height; rows scroll under a fixed header. */
  maxHeightClassName?: string;
  tableClassName?: string;
  tableBodyClassName?: string;
  className?: string;
}
interface AnalyticsDataTableBodyProps<TRow> {
  rows: readonly TRow[];
  renderRow: (row: TRow, index: number) => AnalyticsDataTableRow;
  renderSkeletonRow: (index: number) => ReactNode;
  getRowKey: (row: TRow, index: number) => Key;
  skeletonRows: number;
  columnCount: number;
  loading: boolean;
  loadingMore: boolean;
  error: boolean;
  errorContent: ReactNode;
  emptyContent: ReactNode;
  appendError: boolean;
  appendErrorContent?: ReactNode;
  hasMore: boolean;
  sentinelRef: RefCallback<HTMLElement>;
  tableBodyClassName?: string;
}
interface AnalyticsDataTableAnimatedRowProps<TRow> {
  row: TRow;
  index: number;
  renderRow: (row: TRow, index: number) => AnalyticsDataTableRow;
  getRowKey: (row: TRow, index: number) => Key;
  skeletonRows: number;
}
const NOOP = () => undefined;
const TABLE_ROW_CLASS_NAME =
  "group border-b transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted";
const DATA_ROW_STAGGER_MS = 8;
function renderStateRow(key: string, content: ReactNode, columnCount: number) {
  return (
    <AutoTransition
      as="tr"
      key={key}
      transitionKey={key}
      duration={0.18}
      type="fade"
      data-slot="table-row"
      className={TABLE_ROW_CLASS_NAME}
    >
      <TableCell
        colSpan={columnCount}
        className="h-28 text-center text-muted-foreground"
      >
        {content}
      </TableCell>
    </AutoTransition>
  );
}
function renderAppendErrorRow(
  content: ReactNode,
  columnCount: number,
): ReactNode {
  return (
    <AutoTransition
      as="tr"
      key="append-error"
      transitionKey="append-error"
      duration={0.18}
      type="fade"
      data-slot="table-row"
      className={TABLE_ROW_CLASS_NAME}
    >
      <TableCell
        colSpan={columnCount}
        className="h-16 text-center text-muted-foreground"
      >
        {content}
      </TableCell>
    </AutoTransition>
  );
}
const AnalyticsDataTableAnimatedRow = memo(
  function AnalyticsDataTableAnimatedRow<TRow>({
    row,
    index,
    renderRow,
    getRowKey,
    skeletonRows,
  }: AnalyticsDataTableAnimatedRowProps<TRow>) {
    const rendered = renderRow(row, index);
    const rowKey = String(getRowKey(row, index));
    const { className: rowClassName, ...rowProps } = rendered.props ?? {};

    return (
      <tr
        key={`row-${rowKey}`}
        style={
          {
            "--analytics-data-row-delay": `${
              (index % Math.max(skeletonRows, 1)) * DATA_ROW_STAGGER_MS
            }ms`,
          } as CSSProperties
        }
        {...rowProps}
        data-slot="table-row"
        data-analytics-row-enter=""
        className={cn(TABLE_ROW_CLASS_NAME, rowClassName)}
      >
        {rendered.children}
      </tr>
    );
  },
  (previous, next) =>
    previous.row === next.row &&
    previous.index === next.index &&
    previous.renderRow === next.renderRow &&
    previous.getRowKey === next.getRowKey &&
    previous.skeletonRows === next.skeletonRows,
) as <TRow>(props: AnalyticsDataTableAnimatedRowProps<TRow>) => ReactNode;
const AnalyticsDataTableBody = memo(function AnalyticsDataTableBody<TRow>({
  rows,
  renderRow,
  renderSkeletonRow,
  getRowKey,
  skeletonRows,
  columnCount,
  loading,
  loadingMore,
  error,
  errorContent,
  emptyContent,
  appendError,
  appendErrorContent,
  hasMore,
  sentinelRef,
  tableBodyClassName,
}: AnalyticsDataTableBodyProps<TRow>) {
  const isEmpty = !loading && !error && rows.length === 0 && !hasMore;
  // Loading-next-page state and appended real rows do not change the
  // placeholders. Keep their elements stable, including the existing refs.
  const skeletonMode = loading
    ? "initial"
    : !error && !appendError && hasMore
      ? "append"
      : null;
  const skeletonElements = useMemo(() => {
    if (!skeletonMode) return [];
    return Array.from({ length: skeletonRows }, (_, index) => (
      <tr
        key={
          (skeletonMode === "initial" ? "skeleton-" : "skeleton-more-") + index
        }
        ref={skeletonMode === "append" ? sentinelRef : undefined}
        aria-hidden="true"
        data-slot="table-row"
        data-skeleton-motion={index === 0 ? "active" : "static"}
        className={TABLE_ROW_CLASS_NAME}
      >
        {renderSkeletonRow(index)}
      </tr>
    ));
  }, [skeletonMode, skeletonRows, sentinelRef, renderSkeletonRow]);
  const tableBodyTransitionKey = loading
    ? "loading"
    : error
      ? "error"
      : isEmpty
        ? "empty"
        : "content";

  return (
    <AutoTransition
      as="tbody"
      initial={false}
      transitionKey={tableBodyTransitionKey}
      duration={0.18}
      type="fade"
      presenceMode="wait"
      aria-busy={loading || loadingMore}
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", tableBodyClassName)}
    >
      {loading
        ? skeletonElements
        : error
          ? renderStateRow("error", errorContent, columnCount)
          : isEmpty
            ? renderStateRow("empty", emptyContent, columnCount)
            : [
                ...rows.map((row, index) => {
                  return (
                    <AnalyticsDataTableAnimatedRow
                      key={`row-${String(getRowKey(row, index))}`}
                      row={row}
                      index={index}
                      renderRow={renderRow}
                      getRowKey={getRowKey}
                      skeletonRows={skeletonRows}
                    />
                  );
                }),
                ...(appendError
                  ? [
                      appendErrorContent !== undefined
                        ? renderAppendErrorRow(appendErrorContent, columnCount)
                        : renderStateRow(
                            "append-error",
                            errorContent,
                            columnCount,
                          ),
                    ]
                  : hasMore
                    ? skeletonElements
                    : []),
              ]}
    </AutoTransition>
  );
}) as <TRow>(props: AnalyticsDataTableBodyProps<TRow>) => ReactNode;
const STICKY_HEADER_CLASS_NAME =
  "[&_th]:sticky [&_th]:top-0 [&_th]:z-20 [&_th]:bg-card [&_th]:shadow-[inset_0_-1px_0_var(--border)]";

export function AnalyticsDataTable<TRow>({
  toolbar,
  notice,
  header,
  rows,
  renderRow,
  renderSkeletonRow,
  getRowKey,
  skeletonRows,
  columnCount,
  loading = false,
  loadingMore = false,
  error = false,
  errorContent,
  emptyContent,
  appendError = false,
  appendErrorContent,
  hasMore = false,
  onLoadMore,
  minTableWidth,
  tableClassName,
  tableBodyClassName,
  className,
  maxHeightClassName,
}: AnalyticsDataTableProps<TRow>) {
  const tableRef = useRef<HTMLTableElement>(null);
  useSkeletonRowMotion(tableRef, loading || hasMore);
  const loadMore = onLoadMore ?? NOOP;
  const sentinelRef = useInfiniteTableSentinel({
    enabled:
      Boolean(onLoadMore) &&
      !loading &&
      !loadingMore &&
      !appendError &&
      !error &&
      hasMore,
    onReachEnd: loadMore,
  });

  const table = (
    <AnalyticsTableCard
      minTableWidth={minTableWidth}
      activityNotice={notice != null}
      className={className}
    >
      {toolbar ? <div className="border-b px-4 py-3">{toolbar}</div> : null}
      {notice}
      <Table
        ref={tableRef}
        className={tableClassName}
        containerProps={
          maxHeightClassName
            ? { axis: "both", viewportClassName: maxHeightClassName }
            : undefined
        }
      >
        <TableHeader
          className={maxHeightClassName ? STICKY_HEADER_CLASS_NAME : undefined}
        >
          {header}
        </TableHeader>
        <AnalyticsDataTableBody
          rows={rows}
          renderRow={renderRow}
          renderSkeletonRow={renderSkeletonRow}
          getRowKey={getRowKey}
          skeletonRows={skeletonRows}
          columnCount={columnCount}
          loading={loading}
          loadingMore={loadingMore}
          error={error}
          errorContent={errorContent}
          emptyContent={emptyContent}
          appendError={appendError}
          appendErrorContent={appendErrorContent}
          hasMore={hasMore}
          sentinelRef={sentinelRef}
          tableBodyClassName={tableBodyClassName}
        />
      </Table>
    </AnalyticsTableCard>
  );

  return table;
}
