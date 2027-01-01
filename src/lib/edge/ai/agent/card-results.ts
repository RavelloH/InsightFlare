import {
  type DatasetColumn,
  type DatasetTable,
  type DatasetValue,
  datasetValue,
  NULL_DATASET_VALUE,
} from "@/lib/analytics/dataset";

import {
  type CardInterval,
  idOf,
  isObject,
  type Json,
  listOf,
  onlyKeys,
  refuse,
} from "./card-query";
import { Ranges } from "./ranges";
import {
  type CliColumn,
  type CliResult,
  type CliValue,
  inSeconds,
  isPercent,
} from "./table";

/** A chart with more marks says nothing. */
const MAX_ROWS = 1_000;
const MAX_COLUMNS = 12;
const DAY_MS = 86_400_000;

const RESULT = /^r[1-9]\d*$/;
/** The result that an entry of `data` names. */
const resultOf = (entry: unknown): string | undefined =>
  [entry, ...(isObject(entry) ? [entry.result, entry.from] : [])].find(
    (name): name is string => typeof name === "string" && RESULT.test(name),
  );
/** Whether a card draws what was read or calculated before. */
export const drawsResults = (card: Json) =>
  listOf(card.data).some((entry) => resultOf(entry) !== undefined);

/** What the columns of commands are, for their names and icons in charts. */
const IDENTITIES: Readonly<Record<string, string>> = {
  page: "page.path",
  entry_page: "page.entry",
  exit_page: "page.exit",
  source: "source.domain",
  channel: "source.channel",
  country: "geo.country",
  continent: "geo.continent",
  browser: "client.browser",
  os: "client.osVersion",
  device: "client.deviceType",
  language: "client.language",
  event: "event.name",
};
/** Groups that a whole session is in, so that its parts add up. */
const OF_SESSION = new Set([
  ...["channel", "source", "campaign", "utm_source", "utm_medium"],
  ...["entry_page", "exit_page", "country", "continent", "region", "city"],
  ...["browser", "os", "device", "language"],
]);

export interface ResultData {
  id: string;
  dataset: DatasetTable;
  names: ReadonlyMap<string, string>;
  result: CliResult;
  range: { from: number; to: number };
}

/** How the numbers of a column are read, by its name and its values. */
function measureOf({ name, unit }: CliColumn, values: readonly CliValue[]) {
  if (unit) return { unit, read: Number };
  if (values.some(isPercent))
    return {
      unit: "ratio",
      read: (value: CliValue) =>
        isPercent(value) ? Number(value.slice(0, -1)) / 100 : Number(value),
    };
  const numbers = values.map(Number);
  if (
    /(?:^|_)(?:rate|share)(?:_|$)/.test(name) &&
    numbers.every((value) => value >= 0 && value <= 1)
  )
    return { unit: "ratio", read: Number };
  if (inSeconds(name))
    return { unit: "ms", read: (value: CliValue) => Number(value) * 1000 };
  return {
    unit: numbers.every(Number.isInteger) ? "count" : null,
    read: Number,
  };
}

/** One result as a dataset, like those that a dashboard reads. */
function datasetOf(
  id: string,
  result: CliResult,
  ranges: Ranges,
  time: { from: number; to: number },
): Pick<ResultData, "dataset" | "names"> {
  const { columns, rows, more, meta } = result;
  // A name of a column says nothing about what code has put into it.
  const derived = meta?.nature === "derived";
  if (rows.length === 0) refuse(`${id} has no rows.`);
  if (rows.length > MAX_ROWS || columns.length > MAX_COLUMNS)
    refuse(
      `${id} has ${rows.length} rows and ${columns.length} columns. A card takes ${MAX_ROWS} rows and ${MAX_COLUMNS} columns; make a smaller one with run_js.`,
    );
  const names = new Map<string, string>();
  const taken = new Set<string>();
  const ofSession = columns.every(
    ({ name, key }) =>
      !key || ["day", "hour", "time"].includes(name) || OF_SESSION.has(name),
  );
  const fields = columns.map(({ name, key, add }: CliColumn, at) => {
    let field = idOf(name);
    for (let n = 2; taken.has(field); n++) field = `${idOf(name)}_${n}`;
    taken.add(field);
    names.set(name, field);
    const values = rows
      .map((row) => row[at] ?? null)
      .filter((value): value is string | number => value !== null);
    const base = { id: field, label: field, nullable: true } as const;
    const isTime =
      values.length > 0 &&
      values.every(
        (value) => typeof value === "string" && ranges.at(value) !== null,
      );
    if (isTime) {
      const times = [...new Set(values.map((v) => ranges.at(String(v))!))];
      times.sort((a, b) => a - b);
      const gap = Math.min(
        ...times.slice(1).map((time, i) => time - times[i]!),
      );
      // A clock change makes a day shorter.
      const interval: CardInterval =
        gap < DAY_MS * 0.9 ||
        (times.length === 1 && String(values[0]).includes(":"))
          ? "hour"
          : times.length < 3 || gap < DAY_MS * 6.9
            ? "day"
            : gap < DAY_MS * 27.9
              ? "week"
              : "month";
      const column: DatasetColumn = {
        ...base,
        role: "dimension",
        type: "instant",
        unit: "epoch-ms",
        aggregation: null,
        additivity: "unknown",
        semanticType: "time-bucket",
        timeInterval: interval,
      };
      return { column, interval, read: (v: CliValue) => ranges.at(String(v))! };
    }
    const isText =
      key || values.some((v) => typeof v === "string" && !isPercent(v));
    if (isText) {
      const column: DatasetColumn = {
        ...base,
        role: "dimension",
        type: "string",
        unit: null,
        aggregation: null,
        additivity: "unknown",
        semanticType: name === "country" ? "country" : null,
        dimensionIdentity: IDENTITIES[name] ?? name,
      };
      return {
        column,
        // Charts have a name of their own for visits without a source.
        read: (v: CliValue) =>
          name === "source" && v === "(direct)" ? "" : String(v),
      };
    }
    const { unit, read } = measureOf(columns[at]!, values);
    const column: DatasetColumn = {
      ...base,
      role: "measure",
      type: unit === "count" ? "integer" : "number",
      unit,
      aggregation: null,
      additivity:
        add || (!derived && name === "sessions" && ofSession)
          ? "additive"
          : "non-additive",
      semanticType: unit === "ms" ? "duration" : unit,
    };
    return { column, read };
  });
  const axis = fields.find(({ column }) => column.type === "instant");
  // The name that time has in every other data.
  if (axis)
    for (const word of ["time", "day", "date"])
      if (!names.has(word)) names.set(word, axis.column.id);
  const keys = fields.filter(({ column }) => column.role === "dimension");
  const data = rows.map((row) => {
    const values: Record<string, DatasetValue> = Object.fromEntries(
      fields.map(({ column, read }, at) => {
        const value = row[at] ?? null;
        return [
          column.id,
          value === null ? NULL_DATASET_VALUE : datasetValue(read(value)),
        ];
      }),
    );
    return { key: keys.map(({ column }) => values[column.id]!), values };
  });
  // All rows are here, so they are the whole that their parts are of.
  const parts = fields.flatMap(({ column }) =>
    column.additivity === "additive" ? [column.id] : [],
  );
  return {
    names,
    dataset: {
      kind: "table",
      id,
      columns: fields.map(({ column }) => column),
      rows: data,
      totals: Object.fromEntries(
        parts.map((field) => [
          field,
          datasetValue(
            data.reduce((sum, { values }) => {
              const cell = values[field]!;
              return sum + (cell.kind === "value" ? Number(cell.value) : 0);
            }, 0),
          ),
        ]),
      ),
      metadata: {
        factSource: "fixed",
        precision: "exact",
        completeness: more ? "partial" : "complete",
        provenance: "derived",
        // Commands read all the groups, or say that there are more.
        totalBasis: derived || more ? "computed" : "independent-query",
        additivePartitionFields: parts,
        ...(more && { truncated: true }),
        ...(axis?.interval && { grain: axis.interval }),
        // Times of two results only match when both are about the same.
        window: {
          fromMs: time.from,
          toMs: time.to,
          timeZone: ranges.timeZone,
        },
      },
    },
  };
}

/** The data of a card that is drawn from results, which needs no query. */
export function readResults(
  card: Json,
  read: (id: string) => CliResult,
  ranges: Ranges,
): ResultData[] {
  const other = ["filter", "compare"].find(
    (key) => card[key] !== undefined && card[key] !== false,
  );
  if (other)
    refuse(
      `A card of results has no "${other}": what it shows was read before. Read it that way with cli, and draw that result.`,
    );
  return listOf(card.data).map((entry, index) => {
    const number = resultOf(entry);
    if (number === undefined)
      return refuse(
        "A card draws either results or data that it reads itself, not both. Read the other part with cli and use its result.",
      );
    if (isObject(entry)) onlyKeys(entry, ["id", "result", "from"], "A result");
    const id =
      isObject(entry) && typeof entry.id === "string"
        ? idOf(entry.id)
        : `q${index + 1}`;
    const result = read(number);
    const range =
      result.range ??
      (typeof card.range === "string"
        ? ranges.read(card.range)
        : refuse('Say the time that it is about with "range".'));
    // Its days are those of the time zone that it was read in.
    const own = result.meta
      ? new Ranges(ranges.now, result.meta.timeZone)
      : ranges;
    const { dataset, names } = datasetOf(id, result, own, range);
    return { id, names, dataset, result, range };
  });
}
