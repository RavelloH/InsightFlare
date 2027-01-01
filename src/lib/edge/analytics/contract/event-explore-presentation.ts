import { comparisonMetricRegistry } from "@/lib/edge/analytics/contract/comparison-metrics";
import {
  countsPerObject,
  type EventExploreColumn,
  type EventExploreQuery,
  type EventExploreRow,
} from "@/lib/edge/analytics/contract/operations/events";
import {
  type EntityExploreQuery,
  type ExploreColumn,
  isEntityTimeField,
  type VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";

import {
  type ExploreStatistic,
  scalarExploreStatisticSchema,
} from "./operations/explore-statistics";

const COUNTS: readonly string[] = ["count", "count_distinct", "count_present"];
/** A count is a whole number even when no row qualifies. */
const countsRows = (operation: string) => COUNTS.includes(operation);

function statisticColumn<F>(
  stat: ExploreStatistic<F>,
  field: F,
  unit: string | null,
) {
  const scalar = scalarExploreStatisticSchema.safeParse(stat.operation);
  return scalar.success
    ? {
        id: stat.id,
        role: "measure" as const,
        statistic: scalar.data,
        field,
        valueType: "decimal" as const,
        nullable: true,
        unit: unit && scalar.data.startsWith("variance_") ? `${unit}^2` : unit,
      }
    : null;
}

export function eventExploreColumns(
  input: Pick<
    EventExploreQuery,
    "dimensions" | "measures" | "statistics" | "eventTargets" | "perObject"
  >,
): EventExploreColumn[] {
  const counted = countsPerObject(input);
  return [
    ...(input.dimensions ?? []).map((d): EventExploreColumn => ({
      id: d.id,
      role: "dimension",
      field: d.field,
      valueType:
        d.field.kind === "property"
          ? d.field.valueType
          : d.field.kind === "event" && d.field.field === "occurredAt"
            ? "integer"
            : "string",
      nullable: d.field.kind !== "event",
      unit:
        d.field.kind === "event" && d.field.field === "occurredAt"
          ? "epoch-ms"
          : null,
    })),
    ...input.measures.map((m): EventExploreColumn => ({
      id: m.id,
      role: "measure",
      operation: m.operation,
      ...(m.operation !== "count" ? { field: m.field } : {}),
      valueType: countsRows(m.operation) ? "integer" : "decimal",
      nullable: !countsRows(m.operation),
      unit:
        !counted &&
        m.operation !== "count" &&
        m.operation !== "count_distinct" &&
        m.operation !== "count_present" &&
        m.field.path === "/amountMinor" &&
        input.eventTargets?.every(
          (t) =>
            typeof t === "object" &&
            (t.name === "@purchase" || t.name === "@refund"),
        )
          ? "minor-unit"
          : null,
    })),
    ...(input.statistics ?? []).flatMap((stat): EventExploreColumn[] => {
      const unit =
        !counted &&
        stat.field.path === "/amountMinor" &&
        input.eventTargets?.every(
          (t) =>
            typeof t === "object" &&
            (t.name === "@purchase" || t.name === "@refund"),
        )
          ? "minor-unit"
          : null;
      const column = statisticColumn(stat, stat.field, unit);
      return column ? [column] : [];
    }),
  ];
}

function compareScalar(
  a: number | string | boolean | null,
  b: number | string | boolean | null,
  numeric: boolean,
): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (numeric) {
    const x = String(a),
      y = String(b);
    if (/^-?\d+$/.test(x) && /^-?\d+$/.test(y)) {
      const u = BigInt(x),
        v = BigInt(y);
      return u < v ? -1 : u > v ? 1 : 0;
    }
    return Number(a) - Number(b);
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export function orderEventExploreRows(
  rows: EventExploreRow[],
  input: EventExploreQuery,
): EventExploreRow[] {
  return orderExploreRows(rows, eventExploreColumns(input), input.sort);
}

export function orderExploreRows(
  rows: EventExploreRow[],
  columns: readonly ExploreColumn[],
  sort: EventExploreQuery["sort"],
): EventExploreRow[] {
  const column = sort ? columns.find((c) => c.id === sort.id) : undefined;
  return rows.sort((a, b) => {
    if (sort && column) {
      const read = (row: EventExploreRow) => {
        if (column.role === "measure") return row.measures[column.id] ?? null;
        const v = row.dimensions[column.id];
        return v?.kind === "value" ? v.value : null;
      };
      const n = compareScalar(
        read(a),
        read(b),
        ["integer", "decimal", "number"].includes(column.valueType),
      );
      if (n) return sort.direction === "asc" ? n : -n;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

/** Normalize a complete, already-merged one-metric site presentation.
 * Absence is not a zero; any malformed or unauthorized key rejects all rows. */
export function presentScopedSiteRank(
  rows: readonly EventExploreRow[],
  authorizedSiteIds: readonly string[],
  dimensionId: string,
  measureId: string,
) {
  const allowed = new Set(authorizedSiteIds);
  const seen = new Set<string>();
  const result: { siteId: string; value: number }[] = [];
  for (const row of rows) {
    const key = row.dimensions[dimensionId];
    const value = row.measures[measureId];
    if (
      key?.kind !== "value" ||
      typeof key.value !== "string" ||
      !allowed.has(key.value) ||
      seen.has(key.value) ||
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 1
    )
      return null;
    seen.add(key.value);
    result.push({ siteId: key.value, value });
  }
  return result.sort(
    (a, b) =>
      b.value - a.value ||
      (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0),
  );
}

/** Session and Visitor columns. Every value belongs to a whole entity. */
export function entityExploreColumns(
  input: Pick<EntityExploreQuery, "dimensions" | "measures" | "statistics">,
): ExploreColumn[] {
  const unitOf = (field: string) => (field.endsWith("Ms") ? "ms" : null);
  return [
    ...(input.dimensions ?? []).map(({ id, field }): ExploreColumn => {
      const time = isEntityTimeField(field.field);
      return {
        id,
        role: "dimension",
        field,
        valueType: time ? "integer" : "string",
        nullable: !time && field.field !== "site",
        unit: time ? "epoch-ms" : null,
      };
    }),
    ...input.measures.map((m): ExploreColumn => {
      if (m.operation === "metric") {
        const ratio =
          m.metric === "bounceRate" || m.metric === "viewsPerSession";
        return {
          id: m.id,
          role: "measure",
          operation: m.operation,
          valueType: ratio ? "decimal" : "integer",
          nullable: ratio,
          unit: ratio ? "ratio" : null,
        };
      }
      return {
        id: m.id,
        role: "measure",
        operation: m.operation,
        field: m.field,
        valueType: countsRows(m.operation) ? "integer" : "decimal",
        nullable: !countsRows(m.operation),
        unit: countsRows(m.operation) ? null : unitOf(m.field.field),
      };
    }),
    ...(input.statistics ?? []).flatMap((stat): ExploreColumn[] => {
      const column = statisticColumn<NonNullable<ExploreColumn["field"]>>(
        stat,
        stat.field,
        unitOf(stat.field.field),
      );
      return column ? [column] : [];
    }),
  ];
}

export function visitExploreColumns(
  input: Pick<VisitExploreQuery, "dimensions" | "measures" | "statistics">,
): ExploreColumn[] {
  return [
    ...(input.dimensions ?? []).map(({ id, field }): ExploreColumn => ({
      id,
      role: "dimension",
      field,
      valueType: field.field === "visitedAt" ? "integer" : "string",
      nullable: field.field !== "visitedAt" && field.field !== "site",
      unit: field.field === "visitedAt" ? "epoch-ms" : null,
    })),
    ...input.measures.map((m): ExploreColumn => {
      if (m.operation !== "metric")
        return {
          id: m.id,
          role: "measure",
          operation: m.operation,
          field: m.field,
          valueType: countsRows(m.operation) ? "integer" : "decimal",
          nullable: !countsRows(m.operation),
          unit: countsRows(m.operation) ? null : "ms",
        };
      const ratio = m.metric === "bounceRate" || m.metric === "viewsPerSession";
      return {
        id: m.id,
        role: "measure",
        operation: m.operation,
        valueType: ratio ? "decimal" : "integer",
        nullable: comparisonMetricRegistry[m.metric].kind === "derived",
        unit: ratio
          ? "ratio"
          : m.metric === "totalDurationMs" || m.metric === "avgDurationMs"
            ? "ms"
            : null,
      };
    }),
    ...(input.statistics ?? []).flatMap((stat): ExploreColumn[] => {
      const column = statisticColumn(stat, stat.field, "ms");
      return column ? [column] : [];
    }),
  ];
}
