import { serializedUtf8ByteLength } from "@/lib/api-v1/application/request-budget";
import type {
  CanvasCardRead,
  CanvasQueryRead,
} from "@/lib/custom-dashboards/server/card-data";

const encoding = "typed-dataset-refs-v1";
const canvasCardReceipts = new WeakMap<
  object,
  Pick<CanvasCardRead, "cardId" | "status">
>();

function queryReference(query: CanvasQueryRead) {
  if (query.status === "error")
    return query.code === "temporarily_unavailable"
      ? { ...query, retryable: true as const }
      : query;
  const { current, reference, ...summary } = query;
  return {
    ...summary,
    datasetId: current.id,
    ...(reference ? { referenceDatasetId: reference.id } : {}),
  };
}

/** MCP V2 alone sends canonical typed tables once, retaining stable query
 * associations and all transform, authorization, and completeness details. */
export function compactMcpCanvasCardResource<
  T extends { data: CanvasCardRead },
>(resource: T) {
  const { data, ...envelope } = resource;
  const result = {
    ...envelope,
    data: {
      ...data,
      datasetEncoding: encoding,
      queries: data.queries.map(queryReference),
    },
  };
  canvasCardReceipts.set(result, { cardId: data.cardId, status: data.status });
  return result;
}

type Tables = CanvasCardRead["datasets"];
type Table = Tables[number];
type Row = Table["rows"][number];
type RowStatistics = { readonly key: string };
const rowKey = (row: Row) => JSON.stringify(row.key);

/** The samples behind the statistics of each row. The bins of a distribution
 * add to the key of the group they belong to and share its samples. */
function rowStatistics({ metadata }: Table) {
  const { statistics = [] } = (metadata.provider ?? {}) as {
    readonly statistics?: readonly RowStatistics[];
  };
  const byKey = new Map(statistics.map((entry) => [entry.key, entry]));
  return (row: Row) => {
    for (let length = row.key.length; byKey.size && length >= 0; length -= 1) {
      const entry = byKey.get(JSON.stringify(row.key.slice(0, length)));
      if (entry) return entry;
    }
    return undefined;
  };
}

function withRows(table: Table, rows: readonly Row[]): Table {
  if (table.kind !== "table" || rows.length >= table.rows.length) return table;
  const { provider } = table.metadata as {
    readonly provider?: { readonly statistics?: unknown };
  };
  const metadata = {
    ...table.metadata,
    completeness: "partial" as const,
    truncated: true,
    rowsOmitted: table.rows.length - rows.length,
    ...(provider?.statistics
      ? {
          provider: {
            ...provider,
            statistics: [...new Set(rows.map(rowStatistics(table)))].filter(
              (entry) => entry !== undefined,
            ),
          },
        }
      : {}),
  };
  return { ...table, rows, metadata };
}

/** The first rows of every table that fit, which are the largest categories
 * or the earliest times. The reference keeps the rows of the same keys. */
function firstRows(
  { datasets, referenceDatasets }: CanvasCardRead,
  budget: number,
) {
  const tables = datasets.flatMap((current) => {
    if (current.kind !== "table") return [];
    const reference = referenceDatasets.find(({ id }) => id === current.id);
    const byKey = new Map(reference?.rows.map((row) => [rowKey(row), row]));
    const matches = current.rows.map((row) => byKey.get(rowKey(row)));
    const timed = current.columns.some(
      ({ role, type }) => role === "dimension" && type === "instant",
    );
    const sides = [
      { table: current, rows: current.rows },
      // Periods of a time chart have other keys and pair by position.
      ...(reference
        ? [{ table: reference, rows: timed ? reference.rows : matches }]
        : []),
    ];
    return sides.map(({ table, rows }) => {
      const statistics = rowStatistics(table);
      const counted = new Set<RowStatistics>();
      const size = (row: Row) => {
        const entry = statistics(row);
        const samples = entry && !counted.has(entry) ? entry : undefined;
        if (samples) counted.add(samples);
        return (
          serializedUtf8ByteLength(row) +
          (samples ? serializedUtf8ByteLength(samples) : 0) +
          2
        );
      };
      return { table, rows, size };
    });
  });
  const longest = Math.max(0, ...tables.map(({ rows }) => rows.length));
  let limit = 0;
  for (let left = budget; limit < longest; limit += 1) {
    for (const { rows, size } of tables) {
      const row = rows[limit];
      if (row) left -= size(row);
    }
    if (left < 0) break;
  }
  const cut = (table: Table) => {
    const rows = tables.find((side) => side.table === table)?.rows;
    return rows
      ? withRows(
          table,
          rows.slice(0, limit).filter((row) => row !== undefined),
        )
      : table;
  };
  return {
    datasets: datasets.map(cut),
    referenceDatasets: referenceDatasets.map(cut),
  };
}

/** Only server-projected results from the authenticated MCP dashboard path
 * qualify. A caller cannot request this fallback by providing JSON markers.
 * Rows that do not fit are left out and counted rather than failing the card. */
export function boundedMcpCanvasCardReceipt(result: unknown, budget: number) {
  if (!result || typeof result !== "object") return null;
  const receipt = canvasCardReceipts.get(result);
  if (!receipt) return null;
  const output = <T>(structuredContent: T, status = receipt.status) => ({
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          type: "canvas_card_data_reference",
          datasetEncoding: encoding,
          ...receipt,
          status,
          dataAt: "structuredContent.data",
        }),
      },
    ],
    structuredContent,
  });
  const whole = output(result);
  if (serializedUtf8ByteLength(whole) <= budget) return whole;
  const { data } = result as { data: CanvasCardRead };
  const partial = <T extends object>(tables: T) =>
    output(
      { ...result, data: { ...data, ...tables, status: "partial" as const } },
      "partial",
    );
  const empty = (table: Table) => withRows(table, []);
  const rest = serializedUtf8ByteLength(
    partial({
      datasets: data.datasets.map(empty),
      referenceDatasets: data.referenceDatasets.map(empty),
    }),
  );
  const cut = partial(firstRows(data, budget - rest));
  return serializedUtf8ByteLength(cut) <= budget ? cut : null;
}
