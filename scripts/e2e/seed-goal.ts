import {
  type SqlBinding,
  VISIT_D1_COLUMNS,
  type VisitBindingRow,
  visitBindings,
} from "../../src/lib/edge/ingest/sql";
const DAY_MS = 24 * 60 * 60 * 1000;
export interface GoalSeedInput {
  eventName: string;
  nowMs: number;
  runId: string;
  siteId: string;
}
function sqlLiteral(value: SqlBinding): string {
  if (value === null) return "NULL";
  if (typeof value === "number")
    return Number.isFinite(value) ? String(value) : "NULL";
  return `'${value.replaceAll("'", "''")}'`;
}
function visitRow(
  input: GoalSeedInput,
  visitId: string,
  visitorId: string,
  sessionId: string,
  startedAt: number,
  pathname: string,
): VisitBindingRow {
  return {
    asOrganization: "InsightFlare E2E Network",
    browser: "Chrome",
    browserVersion: "1",
    city: "Shanghai",
    continent: "AS",
    country: "CN",
    createdAt: startedAt,
    deviceType: "desktop",
    durationMs: 5_000,
    durationSource: "client",
    endedAt: startedAt + 5_000,
    exitReason: "pagehide",
    finalizedAt: startedAt + 5_000,
    hashFragment: "",
    hostname: "goals.e2e.test",
    isEU: 0,
    language: "zh-CN",
    lastActivityAt: startedAt + 5_000,
    latitude: null,
    longitude: null,
    metroCode: "",
    os: "Windows",
    osVersion: "1",
    pathname,
    perfCls: null,
    perfFcpMs: null,
    perfInpMs: null,
    perfLcpMs: null,
    perfTtfbMs: null,
    postalCode: "",
    queryString: "",
    referrerHost: "",
    referrerUrl: "",
    region: "",
    regionCode: "",
    screenHeight: 900,
    screenWidth: 1440,
    sessionId,
    siteId: input.siteId,
    startedAt,
    status: "complete",
    timezone: "Asia/Shanghai",
    title: `E2E ${pathname}`,
    uaRaw: "E2E Chrome",
    updatedAt: startedAt,
    userId: "",
    userName: "",
    utmCampaign: "",
    utmContent: "",
    utmMedium: "",
    utmSource: "",
    utmTerm: "",
    visitorId,
    visitId,
  };
}
function visitSql(input: GoalSeedInput, row: VisitBindingRow): string {
  const sitePk = `(SELECT site_pk FROM site_identities WHERE site_id = ${sqlLiteral(row.siteId)})`;
  const bindings = visitBindings(row);
  const values = VISIT_D1_COLUMNS.map((column, index) =>
    column === "site_pk" ? sitePk : sqlLiteral(bindings[index] ?? null),
  );
  return `INSERT OR IGNORE INTO visits (${VISIT_D1_COLUMNS.join(", ")}) VALUES (${values.join(", ")});`;
}
function goalEventSql(
  input: GoalSeedInput,
  eventId: string,
  visitId: string,
  occurredAt: number,
): string {
  const site = sqlLiteral(input.siteId);
  const event = sqlLiteral(eventId);
  const visit = sqlLiteral(visitId);
  const eventName = sqlLiteral(input.eventName);
  const sitePk = `(SELECT site_pk FROM site_identities WHERE site_id = ${site})`;
  const eventNameId = `(SELECT id FROM event_names WHERE owner_scope = ${sitePk} AND name = ${eventName})`;
  const properties = JSON.stringify({ plan: "pro" });
  // D1 exec splits on newlines; return one complete statement on each line.
  return [
    `INSERT INTO events (site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source, visit_id, properties_json, node_count, payload_bytes)`,
    `SELECT ${sitePk}, ${event}, ${eventNameId}, ${sqlLiteral(occurredAt)}, ${sqlLiteral(occurredAt)}, 0, 'browser', ${visit}, ${sqlLiteral(properties)}, 2, ${new TextEncoder().encode(properties).byteLength}`,
    `FROM visits WHERE site_pk = ${sitePk} AND visit_id = ${visit} LIMIT 1;`,
  ].join(" ");
}
export function buildGoalSeed(input: GoalSeedInput): string {
  const visitorA = `${input.runId}-goal-visitor-a`;
  const visitorB = `${input.runId}-goal-visitor-b`;
  const visitA = `${input.runId}-goal-visit-a`;
  const visitB = `${input.runId}-goal-visit-b`;
  const visitOther = `${input.runId}-goal-visit-other`;
  const firstAt = input.nowMs - 2 * DAY_MS;
  const secondAt = input.nowMs;
  const rows = [
    visitRow(
      input,
      visitA,
      visitorA,
      `${input.runId}-goal-session-a`,
      firstAt,
      "/e2e-goal-first-bucket",
    ),
    visitRow(
      input,
      visitB,
      visitorA,
      `${input.runId}-goal-session-b`,
      secondAt,
      "/e2e-goal-second-bucket",
    ),
    visitRow(
      input,
      visitOther,
      visitorB,
      `${input.runId}-goal-session-other`,
      secondAt,
      "/e2e-goal-other-visitor",
    ),
  ];
  const sql = [
    `PRAGMA foreign_keys = ON;`,
    `INSERT OR IGNORE INTO site_identities (site_id) VALUES (${sqlLiteral(input.siteId)});`,
    `INSERT INTO event_names (site_pk, name) VALUES ((SELECT site_pk FROM site_identities WHERE site_id = ${sqlLiteral(input.siteId)}), ${sqlLiteral(input.eventName)}) ON CONFLICT(owner_scope, name) DO NOTHING;`,
    ...rows.map((row) => visitSql(input, row)),
    goalEventSql(input, `${input.runId}-goal-event-a`, visitA, firstAt),
    goalEventSql(input, `${input.runId}-goal-event-b`, visitB, secondAt),
  ];
  return `${sql.join("\n")}\n`;
}
