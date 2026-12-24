import { browserEngineCaseSql } from "@/lib/browser-engine";

import {
  type ClientDimensionKey,
  DIRECT_REFERRER_FILTER_VALUE,
  type UtmDimensionKey,
} from "./core-types";

export function shareTrendSeriesKey(
  label: string,
  usedKeys: Set<string>,
  fallbackBase: string,
): string {
  const normalized = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = normalized || fallbackBase;
  let candidate = base;
  let suffix = 2;

  while (usedKeys.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }

  usedKeys.add(candidate);
  return candidate;
}

export function normalizePathname(pathname: string): string {
  const normalized = String(pathname || "").trim();
  return normalized.length > 0 ? normalized : "/";
}

export function formatPageLabel(
  pathname: string,
  query = "",
  hash = "",
  includeDetails = false,
): string {
  const base = normalizePathname(pathname);
  if (!includeDetails) return base;
  return `${base}${query || ""}${hash || ""}`;
}

export function osVersionExpr(alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  return `trim(CASE WHEN ${prefix}os != '' AND ${prefix}os_version != '' THEN ${prefix}os || ' ' || ${prefix}os_version WHEN ${prefix}os != '' THEN ${prefix}os WHEN ${prefix}os_version != '' THEN ${prefix}os_version ELSE '' END)`;
}

export function browserMajorVersionExpr(alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  return `trim(CASE WHEN ${prefix}browser_version = '' THEN '' WHEN instr(${prefix}browser_version, '.') > 0 THEN substr(${prefix}browser_version, 1, instr(${prefix}browser_version, '.') - 1) ELSE ${prefix}browser_version END)`;
}

/** The version as "17.4", or as stored when it has no minor part. */
export function browserMinorVersionExpr(): string {
  const minor = "substr(browser_version, instr(browser_version, '.') + 1)";
  return `trim(substr(browser_version, 1, instr(browser_version, '.') + instr(${minor} || '.', '.') - 1))`;
}

export function screenSizeExpr(alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  return `CASE WHEN ${prefix}screen_width > 0 AND ${prefix}screen_height > 0 THEN CAST(${prefix}screen_width AS TEXT) || 'x' || CAST(${prefix}screen_height AS TEXT) ELSE '' END`;
}

export function clientDimensionDefinition(
  dimension: ClientDimensionKey,
  alias = "",
): { labelExpr: string; fallbackKeyBase: string } {
  if (dimension === "browser") {
    return {
      labelExpr: `TRIM(COALESCE(${alias ? `${alias}.` : ""}browser, ''))`,
      fallbackKeyBase: "browser",
    };
  }
  if (dimension === "operatingSystem") {
    return {
      labelExpr: `TRIM(COALESCE(${alias ? `${alias}.` : ""}os, ''))`,
      fallbackKeyBase: "os",
    };
  }
  if (dimension === "osVersion") {
    return {
      labelExpr: osVersionExpr(alias),
      fallbackKeyBase: "os-version",
    };
  }
  if (dimension === "deviceType") {
    return {
      labelExpr: `TRIM(COALESCE(${alias ? `${alias}.` : ""}device_type, ''))`,
      fallbackKeyBase: "device",
    };
  }
  if (dimension === "language") {
    return {
      labelExpr: `TRIM(COALESCE(${alias ? `${alias}.` : ""}language, ''))`,
      fallbackKeyBase: "language",
    };
  }
  return {
    labelExpr: screenSizeExpr(alias),
    fallbackKeyBase: "screen",
  };
}

export function utmDimensionDefinition(
  dimension: UtmDimensionKey,
  alias = "",
): { labelExpr: string; fallbackKeyBase: string } {
  const prefix = alias ? `${alias}.` : "";

  if (dimension === "source") {
    return {
      labelExpr: `TRIM(COALESCE(${prefix}utm_source, ''))`,
      fallbackKeyBase: "utm-source",
    };
  }
  if (dimension === "medium") {
    return {
      labelExpr: `TRIM(COALESCE(${prefix}utm_medium, ''))`,
      fallbackKeyBase: "utm-medium",
    };
  }
  if (dimension === "campaign") {
    return {
      labelExpr: `TRIM(COALESCE(${prefix}utm_campaign, ''))`,
      fallbackKeyBase: "utm-campaign",
    };
  }
  if (dimension === "term") {
    return {
      labelExpr: `TRIM(COALESCE(${prefix}utm_term, ''))`,
      fallbackKeyBase: "utm-term",
    };
  }

  return {
    labelExpr: `TRIM(COALESCE(${prefix}utm_content, ''))`,
    fallbackKeyBase: "utm-content",
  };
}

export function referrerDomainDimensionDefinition(alias = ""): {
  labelExpr: string;
  fallbackKeyBase: string;
} {
  const prefix = alias ? `${alias}.` : "";

  return {
    labelExpr: `CASE WHEN TRIM(COALESCE(${prefix}referrer_host, '')) != '' THEN TRIM(COALESCE(${prefix}referrer_host, '')) ELSE '${DIRECT_REFERRER_FILTER_VALUE}' END`,
    fallbackKeyBase: "referrer-domain",
  };
}

export function regionValueExpr(): string {
  return "CASE WHEN TRIM(country) = '' AND TRIM(region_code) = '' AND TRIM(region) = '' THEN '' ELSE TRIM(country) || '::' || CASE WHEN TRIM(region_code) != '' THEN TRIM(region_code) ELSE TRIM(region) END || '::' || TRIM(region) END";
}

export function cityValueExpr(): string {
  return "CASE WHEN TRIM(country) = '' AND TRIM(region_code) = '' AND TRIM(region) = '' AND TRIM(city) = '' THEN '' ELSE TRIM(country) || '::' || CASE WHEN TRIM(region_code) != '' THEN TRIM(region_code) ELSE TRIM(region) END || '::' || TRIM(region) || '::' || TRIM(city) END";
}

export function resolveCrossBreakdownDimension(
  dimension: string,
): { labelExpr: string; fallbackKeyBase: string } | null {
  // ── page ──────────────────────────────────────────────────────────────
  if (dimension === "page.path")
    return {
      labelExpr: "TRIM(COALESCE(pathname, ''))",
      fallbackKeyBase: "page",
    };
  if (dimension === "page.title")
    return { labelExpr: "TRIM(COALESCE(title, ''))", fallbackKeyBase: "title" };
  if (dimension === "page.hostname")
    return {
      labelExpr: "TRIM(COALESCE(hostname, ''))",
      fallbackKeyBase: "hostname",
    };
  if (dimension === "page.query")
    return {
      labelExpr: "TRIM(COALESCE(query_string, ''))",
      fallbackKeyBase: "query",
    };
  if (dimension === "page.hash")
    return {
      labelExpr: "TRIM(COALESCE(hash_fragment, ''))",
      fallbackKeyBase: "hash",
    };

  // ── session (requires session-level aggregation, not supported) ───────
  if (dimension === "session.entryPath" || dimension === "session.exitPath")
    return null;

  // ── referrer ──────────────────────────────────────────────────────────
  if (dimension === "referrer.domain")
    return referrerDomainDimensionDefinition();
  if (dimension === "referrer.url")
    return {
      labelExpr: "TRIM(COALESCE(referrer_url, ''))",
      fallbackKeyBase: "referrer-url",
    };

  // ── utm ───────────────────────────────────────────────────────────────
  if (dimension === "utm.source") return utmDimensionDefinition("source");
  if (dimension === "utm.medium") return utmDimensionDefinition("medium");
  if (dimension === "utm.campaign") return utmDimensionDefinition("campaign");
  if (dimension === "utm.term") return utmDimensionDefinition("term");
  if (dimension === "utm.content") return utmDimensionDefinition("content");

  // ── client ────────────────────────────────────────────────────────────
  if (dimension === "client.browser" || dimension === "browser")
    return clientDimensionDefinition("browser");
  if (dimension === "client.browserVersion")
    return {
      labelExpr: "TRIM(COALESCE(browser_version, ''))",
      fallbackKeyBase: "browser-version",
    };
  if (dimension === "client.browserEngine")
    return {
      labelExpr: browserEngineCaseSql("browser", "os"),
      fallbackKeyBase: "engine",
    };
  if (dimension === "client.os" || dimension === "operatingSystem")
    return clientDimensionDefinition("operatingSystem");
  if (dimension === "client.osVersion" || dimension === "osVersion")
    return clientDimensionDefinition("osVersion");
  if (dimension === "client.deviceType" || dimension === "deviceType")
    return clientDimensionDefinition("deviceType");
  if (dimension === "client.language" || dimension === "language")
    return clientDimensionDefinition("language");
  if (dimension === "client.screenSize" || dimension === "screenSize")
    return clientDimensionDefinition("screenSize");

  // ── geo ───────────────────────────────────────────────────────────────
  if (dimension === "geo.country")
    return {
      labelExpr: "TRIM(COALESCE(country, ''))",
      fallbackKeyBase: "country",
    };
  if (dimension === "geo.region")
    return { labelExpr: regionValueExpr(), fallbackKeyBase: "region" };
  if (dimension === "geo.city")
    return { labelExpr: cityValueExpr(), fallbackKeyBase: "city" };
  if (dimension === "geo.continent")
    return {
      labelExpr: "TRIM(COALESCE(continent, ''))",
      fallbackKeyBase: "continent",
    };
  if (dimension === "geo.timeZone")
    return {
      labelExpr: "TRIM(COALESCE(timezone, ''))",
      fallbackKeyBase: "timezone",
    };
  if (dimension === "geo.organization")
    return {
      labelExpr: "TRIM(COALESCE(as_organization, ''))",
      fallbackKeyBase: "organization",
    };

  // ── user identity (private-only filter suggestions) ──────────────────
  if (dimension === "user.id")
    return {
      labelExpr: "TRIM(COALESCE(user_id, ''))",
      fallbackKeyBase: "user-id",
    };
  if (dimension === "user.name")
    return {
      labelExpr: "TRIM(COALESCE(user_name, ''))",
      fallbackKeyBase: "user-name",
    };

  // ── event (requires events table join, not supported) ─────────────────
  return null;
}

// Acquisition dimensions belong to the first persisted visit in a session.
// Filters and time windows constrain contributing observations, not the entry.
export function usesSessionEntryAttribution(expression: string): boolean {
  return /\b(?:referrer_host|referrer_url|utm_source|utm_medium|utm_campaign|utm_term|utm_content)\b/.test(
    expression,
  );
}

export function sessionEntryValueSql(
  alias: string,
  entryExpression: string,
  fallbackExpression: string,
): string {
  return `CASE WHEN COALESCE(${alias}.session_id, '') = '' THEN ${fallbackExpression}
    ELSE (SELECT ${entryExpression} FROM visits attribution_entry
      WHERE attribution_entry.site_pk = ${alias}.site_pk
        AND attribution_entry.session_id = ${alias}.session_id
      ORDER BY attribution_entry.started_at, attribution_entry.rowid LIMIT 1) END`;
}

/** Aggregate before looking up the entry. Preserve all contributing visitor
 * identities, including legacy sessions shared by multiple visitor IDs.
 * Blank session IDs retain their observation's original dimension value.
 */
export function sessionEntryRollupSql(
  source: string,
  expression: string,
  label = "value",
  views = "views",
  sessions = "sessions",
  visitors = "visitors",
  where = "",
): string {
  return `WITH attribution_grouped AS (
    SELECT site_pk, session_id, visitor_id, count(*) AS pv,
      CASE WHEN COALESCE(session_id, '') = '' THEN COALESCE(${expression}, '') ELSE '' END AS raw_label
    FROM ${source}
    ${where}
    GROUP BY site_pk, session_id, visitor_id, raw_label
  ), attribution_values AS (
    SELECT g.session_id, g.visitor_id, g.pv,
      COALESCE(${sessionEntryValueSql("g", expression, "g.raw_label")}, '') AS entry_label
    FROM attribution_grouped g
  )
  SELECT entry_label AS ${label}, SUM(pv) AS ${views},
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS ${sessions},
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS ${visitors}
  FROM attribution_values
  GROUP BY entry_label`;
}
