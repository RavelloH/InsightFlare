import type { DatabaseStatement } from "@/lib/db";

import {
  type VisitBindingRow,
  visitBindings,
  visitDetailBindings,
  visitDetailsUpdateSql,
  visitStateUpsertSql,
} from "./sql";

/** The V1 two-statement D1 shape shared by both ingest engines. */
export function prepareVisitStatements(
  row: VisitBindingRow,
  sitePk: number,
): DatabaseStatement[] {
  return [
    {
      sql: visitStateUpsertSql(row.status),
      bindings: visitBindings(row, sitePk),
      tag: "ingest.visits.upsert_state",
    },
    {
      sql: visitDetailsUpdateSql(row.status),
      bindings: visitDetailBindings(row),
      tag: "ingest.visits.update_details",
    },
  ];
}
