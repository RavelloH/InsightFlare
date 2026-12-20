import type { CanonicalFileDownloadReport } from "@/lib/edge/analytics/contract/operation-results";
import type { Env } from "@/lib/edge/types";
import {
  DOWNLOAD_WITHHELD_PATH,
  FILE_DOWNLOAD_NAME,
} from "@/lib/events/file-download";

import { buildEventFilteredSourceCte, queryD1All } from "./core-sources";
import type { FilterDocument, QueryWindow } from "./core-types";

/** Source data is only the existing authorized Visit projection. Standalone
 * reports cannot borrow a source from their session or visitor. */
export async function readFileDownloadReport(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<CanonicalFileDownloadReport> {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    { system: true, name: FILE_DOWNLOAD_NAME },
    { materialize: true },
  );
  const rows = await queryD1All<{
    kind: string;
    value: string;
    intents: number;
  }>(
    env,
    `${source.cte},
downloads AS MATERIALIZED (
  SELECT
    json_extract(e.properties_json,'$.fileKey') AS fileKey,
    json_extract(e.properties_json,'$.extension') AS extension,
    CASE WHEN json_type(e.properties_json,'$.external') = 'false' THEN json_extract(e.properties_json,'$.path') END AS localPath,
    CASE WHEN json_type(e.properties_json,'$.external') = 'true' THEN json_extract(e.properties_json,'$.host') END AS externalHost,
    CASE WHEN fe.visit_id IS NOT NULL AND fe.pathname <> ? THEN fe.referrer_host END AS referrer
  FROM filtered_events fe JOIN events e ON e.event_pk=fe.event_pk
),
dimensions AS (
  SELECT 'fileKeys' AS kind, fileKey AS value FROM downloads WHERE typeof(fileKey)='text'
  UNION ALL SELECT 'extensions',extension FROM downloads WHERE typeof(extension)='text'
  UNION ALL SELECT 'localPaths',localPath FROM downloads
    WHERE typeof(localPath)='text' AND localPath LIKE '/%' AND localPath NOT LIKE '//%' AND localPath <> ?
      AND instr(localPath,'?')=0 AND instr(localPath,'#')=0
  UNION ALL SELECT 'externalHosts',externalHost FROM downloads WHERE typeof(externalHost)='text'
    AND externalHost NOT GLOB '*[/?#@]*'
  UNION ALL SELECT 'referrers',referrer FROM downloads WHERE trim(coalesce(referrer,'')) <> ''
  UNION ALL SELECT 'unattributed', '' FROM downloads WHERE trim(coalesce(referrer,'')) = ''
),
grouped AS (
  SELECT kind,value,count(*) AS intents FROM dimensions
  WHERE value <> '' OR kind='unattributed' GROUP BY kind,value
),
ranked AS (
  SELECT *,row_number() OVER(PARTITION BY kind ORDER BY intents DESC,value) AS pos FROM grouped
)
SELECT kind,value,intents FROM ranked WHERE pos <= 10 ORDER BY kind,pos`,
    [...source.bindings, DOWNLOAD_WITHHELD_PATH, DOWNLOAD_WITHHELD_PATH],
  );
  const ranked = (kind: string) =>
    rows
      .filter((row) => row.kind === kind)
      .map(({ value, intents }) => ({ value, intents }));
  return {
    fileKeys: ranked("fileKeys"),
    extensions: ranked("extensions"),
    localPaths: ranked("localPaths"),
    externalHosts: ranked("externalHosts"),
    referrers: ranked("referrers"),
    withoutReferrer: rows.find((r) => r.kind === "unattributed")?.intents ?? 0,
  };
}
