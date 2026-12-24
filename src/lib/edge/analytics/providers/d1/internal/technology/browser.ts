import { browserEngineCaseSql } from "@/lib/browser-engine";
import type {
  BrowserCrossBreakdownDimensionDataRow,
  BrowserVersionAggregateRow,
  BrowserVersionBreakdownRow,
  BrowserVersionSliceRow,
  FilterDocument,
  Interval,
  QueryWindow,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  BROWSER_VERSION_UNKNOWN_TOKEN,
  browserMajorVersionExpr,
  browserMinorVersionExpr,
  SHARE_TREND_OTHER_LABEL,
  shareTrendSeriesKey,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import { clientDimensionDefinition } from "@/lib/edge/analytics/providers/d1/internal/core-dimensions";
import type { Env } from "@/lib/edge/types";

import { crossReport } from "./client-cross";
import { shareTrendReport, type ShareTrendResult } from "./share-trend";
import {
  readVisitReport,
  readVisitReports,
  type ReportRow,
  SESSIONS_SQL,
  VISITORS_SQL,
  type VisitReport,
} from "./visit-reports";

const BROWSER = clientDimensionDefinition("browser");

export function queryBrowserTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
): Promise<ShareTrendResult> {
  return readVisitReport(
    env,
    siteId,
    window,
    filters,
    shareTrendReport(interval, limit, BROWSER),
  );
}

export function queryBrowserEngineTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
): Promise<ShareTrendResult> {
  return readVisitReport(
    env,
    siteId,
    window,
    filters,
    shareTrendReport(interval, limit, {
      labelExpr: browserEngineCaseSql("browser", "os"),
      fallbackKeyBase: "engine",
    }),
  );
}

/** Safari gains features in minor versions, so its major says too little. */
const VERSION_WITH_SAFARI_MINOR_SQL = `CASE WHEN ${BROWSER.labelExpr} IN ('Safari', 'Mobile Safari') THEN ${browserMinorVersionExpr()} ELSE ${browserMajorVersionExpr()} END`;

/**
 * The major versions of each browser. A limit of 0 lists all of them. With
 * `minorVersions`, those of Safari are split into minor versions.
 */
export function browserVersionReport(
  browserLimit: number,
  versionLimit: number,
  minorVersions = false,
): VisitReport<BrowserVersionBreakdownRow[]> {
  const limited = Number.isFinite(browserLimit) && browserLimit > 0;
  return {
    build: ({ slot, value }) => {
      const browser = value(BROWSER.labelExpr);
      const version = value(
        minorVersions
          ? VERSION_WITH_SAFARI_MINOR_SQL
          : browserMajorVersionExpr(),
      );
      return {
        ctes: `
top_browsers_${slot} AS (
  SELECT *, ROW_NUMBER() OVER (
    ORDER BY visitors DESC, views DESC, sessions DESC, browser ASC
  ) AS browserRank
  FROM (
    SELECT ${browser} AS browser, sum(visitCount) AS views,
      ${VISITORS_SQL} AS visitors, ${SESSIONS_SQL} AS sessions
    FROM visit_groups
    WHERE ${browser} != ''
    GROUP BY ${browser}
  )
  ORDER BY browserRank${limited ? "\n  LIMIT ?" : ""}
),
browser_versions_${slot} AS (
  SELECT tb.*, vr.version, vr.versionViews, vr.versionVisitors, vr.versionSessions,
    ROW_NUMBER() OVER (
      ORDER BY tb.browserRank ASC, vr.versionVisitors DESC, vr.versionViews DESC,
        vr.versionSessions DESC, vr.version ASC
    ) AS rowOrder
  FROM top_browsers_${slot} tb
  LEFT JOIN (
    SELECT ${browser} AS browser,
      CASE WHEN ${version} != '' THEN ${version} ELSE '${BROWSER_VERSION_UNKNOWN_TOKEN}' END AS version,
      sum(visitCount) AS versionViews, ${VISITORS_SQL} AS versionVisitors,
      ${SESSIONS_SQL} AS versionSessions
    FROM visit_groups
    WHERE ${browser} != ''
    GROUP BY 1, 2
    HAVING versionVisitors > 0
  ) vr ON vr.browser = tb.browser
)`,
        rows: `browser_versions_${slot}`,
        columns: [
          "browser",
          "views",
          "visitors",
          "sessions",
          "version",
          "versionViews",
          "versionVisitors",
          "versionSessions",
        ],
        bindings: limited ? [Math.max(1, Math.floor(browserLimit))] : [],
      };
    },
    read: (rows) =>
      readBrowserVersions(
        rows,
        versionLimit > 0 ? Math.min(versionLimit, 8) : Infinity,
      ),
  };
}

export function queryBrowserVersionBreakdownFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  browserLimit: number,
  versionLimit: number,
  minorVersions = false,
): Promise<BrowserVersionBreakdownRow[]> {
  return readVisitReport(
    env,
    siteId,
    window,
    filters,
    browserVersionReport(browserLimit, versionLimit, minorVersions),
  );
}

function readBrowserVersions(
  rows: readonly ReportRow[],
  versionLimit: number,
): BrowserVersionBreakdownRow[] {
  const topBrowsersByName = new Map<string, BrowserVersionAggregateRow>();
  const versionRows: BrowserVersionAggregateRow[] = [];
  for (const row of rows) {
    const browser = String(row.browser ?? "").trim();
    const browserVisitors = Number(row.visitors ?? 0);
    if (!browser || browserVisitors <= 0) continue;
    if (!topBrowsersByName.has(browser)) {
      topBrowsersByName.set(browser, {
        browser,
        version: "",
        views: Number(row.views ?? 0),
        visitors: browserVisitors,
        sessions: Number(row.sessions ?? 0),
      });
    }
    const version = String(row.version ?? "").trim();
    const versionVisitors = Number(row.versionVisitors ?? 0);
    if (version && versionVisitors > 0) {
      versionRows.push({
        browser,
        version,
        views: Number(row.versionViews ?? 0),
        visitors: versionVisitors,
        sessions: Number(row.versionSessions ?? 0),
      });
    }
  }
  const topBrowsers = [...topBrowsersByName.values()];
  if (topBrowsers.length === 0) return [];

  const versionsByBrowser = new Map<string, BrowserVersionAggregateRow[]>();
  for (const row of versionRows) {
    const bucket = versionsByBrowser.get(row.browser) ?? [];
    bucket.push(row);
    versionsByBrowser.set(row.browser, bucket);
  }

  return topBrowsers.map((browserRow) => {
    const rows = versionsByBrowser.get(browserRow.browser) ?? [];
    const usedKeys = new Set<string>(["other", "unknown"]);
    const versions: BrowserVersionSliceRow[] = [];
    let otherViews = 0;
    let otherVisitors = 0;
    let otherSessions = 0;

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (index < versionLimit) {
        if (row.version === BROWSER_VERSION_UNKNOWN_TOKEN) {
          versions.push({
            key: "unknown",
            label: "Unknown",
            views: row.views,
            visitors: row.visitors,
            sessions: row.sessions,
            isUnknown: true,
          });
        } else {
          versions.push({
            key: shareTrendSeriesKey(row.version, usedKeys, "version"),
            label: row.version,
            views: row.views,
            visitors: row.visitors,
            sessions: row.sessions,
          });
        }
        continue;
      }

      otherViews += row.views;
      otherVisitors += row.visitors;
      otherSessions += row.sessions;
    }

    if (otherVisitors > 0) {
      versions.push({
        key: "other",
        label: SHARE_TREND_OTHER_LABEL,
        views: otherViews,
        visitors: otherVisitors,
        sessions: otherSessions,
        isOther: true,
      });
    }

    return {
      browser: browserRow.browser,
      views: browserRow.views,
      visitors: browserRow.visitors,
      sessions: browserRow.sessions,
      versions,
    };
  });
}

/** The operating systems and the device types of the visitors of a browser. */
export async function queryBrowserCrossBreakdownFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  browserLimit: number,
  osLimit: number,
  deviceTypeLimit: number,
): Promise<{
  operatingSystem: BrowserCrossBreakdownDimensionDataRow;
  deviceType: BrowserCrossBreakdownDimensionDataRow;
}> {
  const [operatingSystem, deviceType] = await readVisitReports(
    env,
    siteId,
    window,
    filters,
    [
      crossReport(
        browserLimit,
        osLimit,
        BROWSER,
        clientDimensionDefinition("operatingSystem"),
      ),
      crossReport(
        browserLimit,
        deviceTypeLimit,
        BROWSER,
        clientDimensionDefinition("deviceType"),
      ),
    ],
  );
  return { operatingSystem: operatingSystem!, deviceType: deviceType! };
}
