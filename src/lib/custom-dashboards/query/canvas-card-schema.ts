import { executeCanvasTransforms } from "@/lib/analytics/canvas-transforms";
import type {
  ColumnRef,
  DatasetColumn,
  DatasetMetadata,
  DatasetTable,
} from "@/lib/analytics/dataset";
import type {
  DashboardCardV2,
  DashboardQueryV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { ResolvedVisualField } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  eventExploreColumns,
  visitExploreColumns,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import { normalizeExploreEventTarget } from "@/lib/edge/analytics/contract/operations/explore";

import { canvasExploreColumns } from "./canvas-explore-dataset";
import { fixedDatasetColumns } from "./canvas-fixed-dataset";

/**
 * A card's datasets as they will look when read, known without reading:
 * which fields each query and transform produces and what they mean.
 *
 * Fixed and Explore columns come from the same builders the reads use, and
 * transforms run through the real executor on empty tables, so the schema
 * cannot drift from execution. A pivot's columns are named after data values
 * and are only known after a read. A member-site breakdown is assumed to be
 * the complete additive partition it normally is; a read that comes back
 * truncated downgrades it, and the renderer reports that.
 */
export type CanvasDatasetSchema =
  | {
      readonly status: "known";
      readonly id: string;
      readonly kind: "table" | "funnel" | "cohort";
      readonly columns: readonly DatasetColumn[];
      readonly grain?: string;
    }
  | {
      /** Columns depend on returned data; listed columns are certain. */
      readonly status: "dynamic";
      readonly id: string;
      readonly kind: "table";
      readonly columns: readonly DatasetColumn[];
      readonly reason: "pivot";
    }
  | {
      readonly status: "error";
      readonly id: string;
      readonly code: string;
      readonly path: readonly (string | number)[];
      readonly message: string;
    };

const STATIC_METADATA: DatasetMetadata = {
  factSource: "fixed",
  precision: "exact",
  completeness: "complete",
  provenance: "derived",
};

function queryColumns(query: DashboardQueryV2): {
  readonly kind: "table" | "funnel" | "cohort";
  readonly columns: DatasetColumn[];
  readonly grain?: string;
} {
  if (query.kind === "explore") {
    const definition = query.definition;
    const declared =
      definition.source === "visit"
        ? visitExploreColumns(definition)
        : eventExploreColumns({
            ...definition,
            eventTargets: definition.eventTargets?.flatMap((value) => {
              const target = normalizeExploreEventTarget(value);
              return target === null ? [] : [target];
            }),
          });
    return {
      kind: "table",
      columns: canvasExploreColumns(definition, declared).all,
      grain: definition.interval ?? definition.grain,
    };
  }
  const dimension =
    typeof query.semanticParams.dimension === "string"
      ? query.semanticParams.dimension
      : undefined;
  const columns = fixedDatasetColumns(query.definitionId, query.shape, {
    dimension,
    sitePartition: dimension === "site",
  });
  return {
    kind:
      query.shape === "ordered-steps"
        ? "funnel"
        : query.shape === "cohort-matrix"
          ? "cohort"
          : "table",
    columns,
    ...(query.shape === "matrix" ? { grain: "day-of-week/hour" } : {}),
    ...(query.shape === "time-series" ? { grain: "interval" } : {}),
  };
}

function emptyTable(
  id: string,
  columns: readonly DatasetColumn[],
  grain?: string,
  range = 0,
): DatasetTable {
  return {
    id,
    kind: "table",
    columns: [...columns],
    rows: [],
    metadata: {
      ...STATIC_METADATA,
      // Stands for the reporting window: queries with one range share it.
      window: { fromMs: range, toMs: range + 1, timeZone: "UTC" },
      ...(grain ? { grain } : {}),
    },
  };
}

const errorOf = (
  id: string,
  error: unknown,
  path: readonly (string | number)[],
): CanvasDatasetSchema => ({
  status: "error",
  id,
  code:
    error && typeof error === "object" && "code" in error
      ? String((error as { code: unknown }).code)
      : "invalid_query",
  path,
  message: error instanceof Error ? error.message : String(error),
});

/** Schemas of every query and transform output, in card order. */
export function inferCanvasCardSchema(
  card: Pick<DashboardCardV2, "queries" | "transforms">,
): Map<string, CanvasDatasetSchema> {
  const schemas = new Map<string, CanvasDatasetSchema>();
  const tables = new Map<string, DatasetTable>();
  const ranges: string[] = [];
  for (const [index, query] of card.queries.entries()) {
    const range = JSON.stringify(query.context?.range ?? null);
    if (!ranges.includes(range)) ranges.push(range);
    try {
      const { kind, columns, grain } = queryColumns(query);
      schemas.set(query.id, {
        status: "known",
        id: query.id,
        kind,
        columns,
        ...(grain ? { grain } : {}),
      });
      // Funnel and cohort results are business datasets: transforms cannot
      // take them as tables, exactly as at read time.
      if (kind === "table")
        tables.set(
          query.id,
          emptyTable(query.id, columns, grain, ranges.indexOf(range)),
        );
    } catch (error) {
      schemas.set(query.id, errorOf(query.id, error, ["queries", index]));
    }
  }
  for (const [index, transform] of card.transforms.entries()) {
    const inputs = transform.inputs.flatMap((id) => {
      const table = tables.get(id);
      return table ? [table] : [];
    });
    const blocked = transform.inputs.find((id) => !tables.has(id));
    if (blocked !== undefined) {
      const upstream = schemas.get(blocked);
      schemas.set(transform.id, {
        status: "error",
        id: transform.id,
        code: upstream ? "input_unavailable" : "unknown_dataset",
        path: ["transforms", index, "inputs"],
        message: upstream
          ? `Input ${blocked} has no usable schema`
          : `Unknown input ${blocked}`,
      });
      continue;
    }
    const result = executeCanvasTransforms(inputs, [transform]);
    if (!result.ok) {
      schemas.set(transform.id, {
        status: "error",
        id: transform.id,
        code: result.issue.code,
        path: ["transforms", index, ...result.issue.path.slice(2)],
        message: result.issue.message,
      });
      continue;
    }
    const output = result.datasets.get(transform.id);
    if (!output || output.kind !== "table") {
      schemas.set(transform.id, {
        status: "error",
        id: transform.id,
        code: "unsupported_shape",
        path: ["transforms", index],
        message: "Transform produced no table",
      });
      continue;
    }
    const grain = output.metadata.grain;
    tables.set(transform.id, emptyTable(transform.id, output.columns, grain));
    schemas.set(
      transform.id,
      transform.kind === "pivot"
        ? {
            status: "dynamic",
            id: transform.id,
            kind: "table",
            columns: output.columns,
            reason: "pivot",
          }
        : {
            status: "known",
            id: transform.id,
            kind: "table",
            columns: output.columns,
            ...(grain ? { grain } : {}),
          },
    );
  }
  return schemas;
}

/**
 * Field and dataset-kind resolvers for the visualization compiler, from a
 * static schema. Fields of datasets whose schema is not fully known (a pivot,
 * or a transform that cannot be checked before reading) resolve as unknown,
 * which the compiler accepts; a field missing from a known dataset is
 * reported as unknown to the user.
 */
export function canvasSchemaResolvers(
  schemas: ReadonlyMap<string, CanvasDatasetSchema>,
): {
  readonly field: (ref: ColumnRef) => ResolvedVisualField | undefined;
  readonly kind: (datasetId: string) => string | undefined;
} {
  return {
    field: ({ datasetId, fieldId }) => {
      const schema = schemas.get(datasetId);
      if (!schema) return undefined;
      if (schema.status === "error") return { type: "unknown" };
      const column = schema.columns.find((item) => item.id === fieldId);
      if (!column)
        return schema.status === "dynamic" ? { type: "unknown" } : undefined;
      return {
        ...column,
        ...(schema.status === "known" && schema.grain
          ? { grain: schema.grain }
          : {}),
      };
    },
    kind: (datasetId) => {
      const schema = schemas.get(datasetId);
      return schema && schema.status !== "error" ? schema.kind : undefined;
    },
  };
}

/**
 * Empty tables carrying each dataset's schema, for code that lists fields.
 * Datasets whose schema is only known after a read (a pivot, a transform
 * that could not be checked) take the read's columns when there is one.
 */
export function canvasSchemaTables(
  schemas: ReadonlyMap<string, CanvasDatasetSchema>,
  read: readonly {
    readonly id: string;
    readonly columns: readonly DatasetColumn[];
  }[] = [],
): DatasetTable[] {
  return [...schemas.values()].flatMap((schema) => {
    const fromRead = read.find((dataset) => dataset.id === schema.id);
    const columns =
      schema.status === "known"
        ? schema.columns
        : (fromRead?.columns ??
          (schema.status === "dynamic" ? schema.columns : null));
    if (!columns) return [];
    return [
      emptyTable(
        schema.id,
        columns,
        schema.status === "known" ? schema.grain : undefined,
      ),
    ];
  });
}

/** Identity of the schema's certain columns, to notice when an edit changes them. */
export function canvasSchemaKey(
  schemas: ReadonlyMap<string, CanvasDatasetSchema>,
): string {
  return JSON.stringify(
    [...schemas.values()].map((schema) =>
      schema.status === "error"
        ? [schema.id, "error"]
        : [schema.id, schema.columns.map((column) => column.id)],
    ),
  );
}
