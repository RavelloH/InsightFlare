/** D1 allows this many terms in one compound SELECT. */
const MAX_COMPOUND_TERMS = 5;

export interface StatementPart {
  readonly columns: readonly string[];
  /** The name of a table, or a SELECT in parentheses. */
  readonly rows: string;
}

export const unionSelects = (selects: readonly string[]): string => {
  if (selects.length <= MAX_COMPOUND_TERMS)
    return selects.join("\nUNION ALL\n");
  const groups: string[] = [];
  for (let i = 0; i < selects.length; i += MAX_COMPOUND_TERMS)
    groups.push(
      `SELECT * FROM (${unionSelects(selects.slice(i, i + MAX_COMPOUND_TERMS))})`,
    );
  return unionSelects(groups);
};

/** The rows of all parts, each with its number as `slot`. A part leaves the
 * columns empty that only others have. */
export function unionRowsSql(parts: readonly StatementPart[]): string {
  const columns = [...new Set(parts.flatMap((part) => part.columns))];
  return unionSelects(
    parts.map(
      (part, slot) =>
        `SELECT ${[
          `${slot} AS slot`,
          ...columns.map((name) =>
            part.columns.includes(name) ? name : `NULL AS ${name}`,
          ),
        ].join(", ")} FROM ${part.rows}`,
    ),
  );
}
