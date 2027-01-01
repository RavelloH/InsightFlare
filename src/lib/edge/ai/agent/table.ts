export type CliValue = string | number | null;

export interface CliColumn {
  name: string;
  /** Names the row instead of measuring it. */
  key?: boolean;
  /** Its rows may be added up. A visitor can be in several rows. */
  add?: boolean;
  /** What its numbers are, where the name does not say so. */
  unit?: "ratio" | "ms";
  /** Holds everything that has no column of its own. */
  rest?: boolean;
}

export interface CliTable {
  columns: CliColumn[];
  rows: CliValue[][];
  total?: CliValue[];
}

/** How much the numbers of a result can be relied on. */
export interface ResultMeta {
  version: 1;
  /** Read from the data, or worked out by a calculation of the model. */
  nature: "observed" | "derived";
  precision: "exact" | "approximate" | "unknown";
  /** The one that its days and hours are written in. */
  timeZone: string;
  readAt: number;
  /** The results that a calculation named. */
  from?: string[];
}

/** A result as a conversation keeps it, to be used again by its number. */
export interface CliResult extends CliTable {
  /** The command. */
  title: string;
  /** Site, range and filter. */
  head: string;
  /** Results of earlier versions do not have it, so nothing is known of them. */
  meta?: ResultMeta;
  /** The time it is about. Results of earlier versions do not have it. */
  range?: { from: number; to: number };
  /** Whose data this is: access is checked again before it is reused. */
  siteIds: string[];
  /** There are more rows than were read. */
  more: boolean;
  notes: string[];
}

/** A share or a change, such as "12.5%" or "+50%". */
export const isPercent = (value: unknown): value is string =>
  typeof value === "string" && /^[+-]?\d+(?:\.\d+)?%$/.test(value);

/** Columns with such a name are in seconds, also before a comparison. */
export const inSeconds = (name: string) => /_s(?:_before)?$/.test(name);

/** The results that code names. */
export const usedResults = (code: string) => [
  ...new Set(code.match(/\br\d+\b/g)),
];

/** Events are columns by their names, which can be those of other columns. */
export function distinctColumns(columns: readonly CliColumn[]): CliColumn[] {
  const used = new Set<string>();
  return columns.map((column) => {
    let { name } = column;
    for (let n = 2; used.has(name); n++) name = `${column.name}_${n}`;
    used.add(name);
    return { ...column, name };
  });
}

const MAX_OUTPUT_CHARS = 6_000;
const MAX_CELL_CHARS = 300;

/** Page titles and event names are free text and must not look like rows. */
function cell(value: CliValue): string {
  if (value === null) return "-";
  const text = String(value)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim();
  return text.length > MAX_CELL_CHARS
    ? `${text.slice(0, MAX_CELL_CHARS)}…`
    : text;
}

/** What the model reads of a result. It is cut between rows, never inside one. */
export function printResult(
  id: string,
  result: CliResult,
  from = 1,
  maxRows = 60,
): string {
  const { columns, rows, total } = result;
  const lines: string[] = [];
  let size = 0;
  let at = Math.max(0, from - 1);
  for (; at < rows.length && lines.length < maxRows; at++) {
    const line = rows[at]!.map(cell).join(" | ");
    if (lines.length > 0 && size + line.length > MAX_OUTPUT_CHARS) break;
    size += line.length + 1;
    lines.push(line);
  }
  const whole = at >= rows.length;
  const separate = columns
    .filter(
      ({ key, add, name }) =>
        !key && !add && !/_(?:before|change)(?:_\d+)?$/.test(name),
    )
    .map(({ name }) => name);
  const out = [
    `[${id}] ${result.title}`,
    result.head,
    columns.map(({ name }) => cell(name)).join(" | "),
    ...lines,
  ];
  if (total && whole) out.push(total.map(cell).join(" | "));
  if (rows.length === 0) out.push("(no data)");
  if (!whole)
    out.push(
      `Rows ${from}-${at} of ${rows.length}. More: show ${id} --from ${at + 1}`,
    );
  if (result.more)
    out.push(
      `Only the largest ${rows.length}; there are more. Raise --limit (up to 100) for more.`,
    );
  if (rows.length > 1 && separate.length > 0 && !total)
    out.push(`Do not add up across rows: ${separate.join(", ")}.`);
  return [...out, ...result.notes].join("\n");
}
