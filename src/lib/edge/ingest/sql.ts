export type SqlBinding = string | number | null;

export interface VisitBindingRow {
  visitId: string;
  siteId: string;
  visitorId: string;
  sessionId: string;
  status: string;
  startedAt: number;
  lastActivityAt: number;
  endedAt: number | null;
  finalizedAt: number | null;
  durationMs: number | null;
  durationSource: string;
  exitReason: string;
  pathname: string;
  queryString: string;
  hashFragment: string;
  hostname: string;
  title: string;
  referrerUrl: string;
  referrerHost: string;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  utmTerm: string;
  utmContent: string;
  isEU: number;
  country: string;
  region: string;
  regionCode: string;
  city: string;
  continent: string;
  latitude: number | null;
  longitude: number | null;
  postalCode: string;
  metroCode: string;
  timezone: string;
  asOrganization: string;
  uaRaw: string;
  browser: string;
  browserVersion: string;
  os: string;
  osVersion: string;
  deviceType: string;
  screenWidth: number | null;
  screenHeight: number | null;
  language: string;
  userId: string;
  userName: string;
  perfTtfbMs: number | null;
  perfFcpMs: number | null;
  perfLcpMs: number | null;
  perfCls: number | null;
  perfInpMs: number | null;
  createdAt: number;
  updatedAt: number;
}

export const VISIT_D1_COLUMNS = [
  "visit_id",
  "site_id",
  "site_pk",
  "visitor_id",
  "session_id",
  "status",
  "started_at",
  "last_activity_at",
  "ended_at",
  "finalized_at",
  "duration_ms",
  "duration_source",
  "exit_reason",
  "pathname",
  "query_string",
  "hash_fragment",
  "hostname",
  "title",
  "referrer_url",
  "referrer_host",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "is_eu",
  "country",
  "region",
  "region_code",
  "city",
  "continent",
  "latitude",
  "longitude",
  "postal_code",
  "metro_code",
  "timezone",
  "as_organization",
  "ua_raw",
  "browser",
  "browser_version",
  "os",
  "os_version",
  "device_type",
  "screen_width",
  "screen_height",
  "language",
  "user_id",
  "user_name",
  "perf_ttfb_ms",
  "perf_fcp_ms",
  "perf_lcp_ms",
  "perf_cls",
  "perf_inp_ms",
  "ae_synced_at",
  "created_at",
  "updated_at",
] as const;

const VISIT_D1_COLUMN_SQL = VISIT_D1_COLUMNS.join(", ");
const VISIT_D1_PLACEHOLDER_SQL = VISIT_D1_COLUMNS.map(() => "?").join(", ");
type VisitD1Column = (typeof VISIT_D1_COLUMNS)[number];

const ACTIVE_VISIT_UPDATE_COLUMNS = [
  "status",
  "last_activity_at",
  "user_id",
  "user_name",
  "perf_ttfb_ms",
  "perf_fcp_ms",
  "perf_lcp_ms",
  "perf_cls",
  "perf_inp_ms",
] as const satisfies readonly VisitD1Column[];

const ACTIVE_VISIT_STATE_UPDATE_COLUMNS = [
  "status",
  "last_activity_at",
] as const satisfies readonly VisitD1Column[];

const FINALIZED_VISIT_STATE_UPDATE_COLUMNS = [
  "status",
  "last_activity_at",
  "ended_at",
  "finalized_at",
  "duration_ms",
  "duration_source",
  "exit_reason",
] as const satisfies readonly VisitD1Column[];

const VISIT_DETAIL_UPDATE_COLUMNS = [
  "user_id",
  "user_name",
  "perf_ttfb_ms",
  "perf_fcp_ms",
  "perf_lcp_ms",
  "perf_cls",
  "perf_inp_ms",
] as const satisfies readonly VisitD1Column[];

const FINALIZED_VISIT_UPDATE_COLUMNS = [
  "status",
  "last_activity_at",
  "ended_at",
  "finalized_at",
  "duration_ms",
  "duration_source",
  "exit_reason",
  "user_id",
  "user_name",
  "perf_ttfb_ms",
  "perf_fcp_ms",
  "perf_lcp_ms",
  "perf_cls",
  "perf_inp_ms",
] as const satisfies readonly VisitD1Column[];

function buildVisitUpsertSql(
  updateColumns: readonly VisitD1Column[],
  conflictGuard?: string,
  changeColumns: readonly VisitD1Column[] = updateColumns,
): string {
  const assignments = updateColumns
    .map((column) => `    ${column} = excluded.${column}`)
    .join(",\n");
  const changes = changeColumns
    .map((column) => `      visits.${column} IS NOT excluded.${column}`)
    .join("\n      OR ");
  const where = conflictGuard
    ? `    ${conflictGuard}\n    AND (\n${changes}\n    )`
    : changes;

  return `
  INSERT INTO visits (${VISIT_D1_COLUMN_SQL})
  VALUES (${VISIT_D1_PLACEHOLDER_SQL})
  ON CONFLICT(visit_id) DO UPDATE SET
${assignments},
    updated_at = excluded.updated_at
  WHERE
${where}
`;
}

export const INSERT_VISIT_SQL = `
  INSERT OR IGNORE INTO visits (${VISIT_D1_COLUMN_SQL})
  VALUES (${VISIT_D1_PLACEHOLDER_SQL})
`;

export const UPSERT_ACTIVE_VISIT_SQL = buildVisitUpsertSql(
  ACTIVE_VISIT_UPDATE_COLUMNS,
  "visits.status IN ('open', 'hidden_pending')",
);

export const UPSERT_FINALIZED_VISIT_SQL = buildVisitUpsertSql(
  FINALIZED_VISIT_UPDATE_COLUMNS,
);

function buildVisitDetailUpdateSql(
  updateColumns: readonly VisitD1Column[],
  conflictGuard?: string,
): string {
  const assignments = updateColumns
    .map((column) => `    ${column} = ?`)
    .join(",\n");
  const changes = updateColumns
    .map((column) => `      visits.${column} IS NOT ?`)
    .join("\n      OR ");
  const guard = conflictGuard ? `\n    AND ${conflictGuard}` : "";

  return `
  UPDATE visits
  SET
${assignments},
    updated_at = ?
  WHERE visit_id = ?${guard}
    AND (
${changes}
    )
`;
}

/**
 * The first statement in a visit flush group.  It keeps the full insert
 * shape, while an existing row only receives lifecycle/index-sensitive
 * changes.  The legacy UPSERT_* constants below intentionally remain the
 * combined compatibility statements used by direct callers and tests.
 */
export const UPSERT_ACTIVE_VISIT_STATE_SQL = buildVisitUpsertSql(
  ACTIVE_VISIT_STATE_UPDATE_COLUMNS,
  "visits.status IN ('open', 'hidden_pending')",
);

export const UPSERT_FINALIZED_VISIT_STATE_SQL = buildVisitUpsertSql(
  FINALIZED_VISIT_STATE_UPDATE_COLUMNS,
);

/** The second statement in a visit flush group. */
export const UPDATE_ACTIVE_VISIT_DETAILS_SQL = buildVisitDetailUpdateSql(
  VISIT_DETAIL_UPDATE_COLUMNS,
  "visits.status IN ('open', 'hidden_pending')",
);

export const UPDATE_FINALIZED_VISIT_DETAILS_SQL = buildVisitDetailUpdateSql(
  VISIT_DETAIL_UPDATE_COLUMNS,
);

// LogDO's two-statement terminal group remains atomic. On an existing row,
// only touch the indexed lifecycle columns when one actually changes.
// The first statement still sets *all* lifecycle columns on a transition,
// so the second statement is a no-op unless a non-indexed field differs.
export const UPSERT_LOGDO_FINALIZED_VISIT_STATE_SQL = buildVisitUpsertSql(
  FINALIZED_VISIT_STATE_UPDATE_COLUMNS,
  undefined,
  ACTIVE_VISIT_STATE_UPDATE_COLUMNS,
);

const LOGDO_FINALIZED_VISIT_DETAIL_COLUMNS = [
  "ended_at",
  "finalized_at",
  "duration_ms",
  "duration_source",
  "exit_reason",
  ...VISIT_DETAIL_UPDATE_COLUMNS,
] as const satisfies readonly VisitD1Column[];

export const UPDATE_LOGDO_FINALIZED_VISIT_DETAILS_SQL =
  buildVisitDetailUpdateSql(LOGDO_FINALIZED_VISIT_DETAIL_COLUMNS);

export function visitUpsertSql(status: string): string {
  return status === "open" || status === "hidden_pending"
    ? UPSERT_ACTIVE_VISIT_SQL
    : UPSERT_FINALIZED_VISIT_SQL;
}

export function visitStateUpsertSql(status: string): string {
  return status === "open" || status === "hidden_pending"
    ? UPSERT_ACTIVE_VISIT_STATE_SQL
    : UPSERT_FINALIZED_VISIT_STATE_SQL;
}

export function visitDetailsUpdateSql(status: string): string {
  return status === "open" || status === "hidden_pending"
    ? UPDATE_ACTIVE_VISIT_DETAILS_SQL
    : UPDATE_FINALIZED_VISIT_DETAILS_SQL;
}

export const CREATE_BUFFERED_CUSTOM_EVENTS_SQL = `
  CREATE TABLE IF NOT EXISTS buffered_custom_events (
    event_id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    visit_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    sequence INTEGER NOT NULL DEFAULT 0,
    event_name TEXT NOT NULL,
    event_data_json TEXT NOT NULL DEFAULT '{}',
    user_id TEXT NOT NULL DEFAULT '',
    dirty INTEGER NOT NULL DEFAULT 1,
    flush_attempts INTEGER NOT NULL DEFAULT 0,
    last_flush_error TEXT,
    next_due_at INTEGER,
    flush_due_at INTEGER,
    buffer_revision INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  )
`;

export interface VisitIdentityBindingInput {
  userId?: string | null;
  userName?: string | null;
}

export function visitIdentityBindings(
  identity: VisitIdentityBindingInput,
): [string | null, string | null] {
  return [identity.userId || null, identity.userName || null];
}

export function visitBindings(
  row: VisitBindingRow,
  sitePk: number | null = null,
): SqlBinding[] {
  return [
    row.visitId,
    row.siteId,
    sitePk,
    row.visitorId,
    row.sessionId,
    row.status,
    row.startedAt,
    row.lastActivityAt,
    row.endedAt,
    row.finalizedAt,
    row.durationMs,
    row.durationSource || null,
    row.exitReason || null,
    row.pathname,
    row.queryString,
    row.hashFragment,
    row.hostname,
    row.title,
    row.referrerUrl,
    row.referrerHost,
    row.utmSource,
    row.utmMedium,
    row.utmCampaign,
    row.utmTerm,
    row.utmContent,
    row.isEU,
    row.country,
    row.region,
    row.regionCode,
    row.city,
    row.continent,
    row.latitude,
    row.longitude,
    row.postalCode,
    row.metroCode,
    row.timezone,
    row.asOrganization,
    row.uaRaw,
    row.browser,
    row.browserVersion,
    row.os,
    row.osVersion,
    row.deviceType,
    row.screenWidth,
    row.screenHeight,
    row.language,
    ...visitIdentityBindings(row),
    row.perfTtfbMs,
    row.perfFcpMs,
    row.perfLcpMs,
    row.perfCls,
    row.perfInpMs,
    null,
    row.createdAt,
    row.updatedAt,
  ];
}

function visitDetailValues(row: VisitBindingRow): SqlBinding[] {
  return [
    ...visitIdentityBindings(row),
    row.perfTtfbMs,
    row.perfFcpMs,
    row.perfLcpMs,
    row.perfCls,
    row.perfInpMs,
  ];
}

export function visitDetailBindings(row: VisitBindingRow): SqlBinding[] {
  const details = visitDetailValues(row);
  return [...details, row.updatedAt, row.visitId, ...details];
}

export function logdoFinalizedVisitDetailBindings(
  row: VisitBindingRow,
): SqlBinding[] {
  const details = [
    row.endedAt,
    row.finalizedAt,
    row.durationMs,
    row.durationSource || null,
    row.exitReason || null,
    ...visitDetailValues(row),
  ];
  return [...details, row.updatedAt, row.visitId, ...details];
}
