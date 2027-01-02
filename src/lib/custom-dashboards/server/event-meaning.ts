/** What the fields of an event mean, as somebody confirmed it for its site. */
import { eventMeaningSchema } from "@/lib/custom-dashboards/contract/event-meaning";
import type {
  Meaning,
  MeaningChange,
} from "@/lib/custom-dashboards/generator/meaning";
import { createDatabaseRuntime } from "@/lib/db";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";

const KIND = "event-meaning";
/** Another version is not read, and its questions are asked again. */
const VERSION = 1;
const MAX_BYTES = 65_536;
const MAX_EVENTS = 500;

/** One row for each event of a site, whoever saves first. */
const rowId = (siteId: string, eventKey: string) =>
  `${KIND}:${siteId}:${eventKey}`;
const ROW = "id = ? AND site_id = ? AND kind = ?";

export async function readEventMeaning(
  env: Pick<Env, "DB">,
  siteId: string,
  eventKey: string,
): Promise<Meaning> {
  const row = await createDatabaseRuntime(env.DB).first<{ config: string }>({
    sql: `SELECT config_json AS config FROM analysis_definitions WHERE ${ROW} AND config_version = ?`,
    bindings: [rowId(siteId, eventKey), siteId, KIND, VERSION],
    tag: "event-meaning.read",
  });
  if (!row) return {};
  try {
    return eventMeaningSchema.safeParse(JSON.parse(row.config)).data ?? {};
  } catch {
    return {};
  }
}

/** Changes only the answers that are named, in one statement: what somebody
 * else saves at the same time about other fields stays. False where there is
 * no more room. */
export async function saveEventMeaning(
  env: Pick<Env, "DB">,
  siteId: string,
  eventKey: string,
  change: MeaningChange,
): Promise<boolean> {
  const now = Math.floor(appNow() / 1000);
  const id = rowId(siteId, eventKey);
  // Answers that are null are taken out of what was there before.
  const patch = JSON.stringify(change);
  const result = await createDatabaseRuntime(env.DB).run({
    sql: `INSERT INTO analysis_definitions (id, site_id, kind, name, config_json, config_version, created_at, updated_at)
SELECT ?, ?, ?, ?, json_patch('{}', ?), ?, ?, ?
WHERE length(CAST(json_patch('{}', ?) AS BLOB)) <= ?
  AND (EXISTS (SELECT 1 FROM analysis_definitions WHERE id = ?)
    OR NOT EXISTS (SELECT 1 FROM analysis_definitions WHERE site_id = ? AND kind = ? LIMIT 1 OFFSET ?))
ON CONFLICT(id) DO UPDATE SET
  config_json = json_patch(config_json, ?),
  updated_at = excluded.updated_at
WHERE config_version = excluded.config_version
  AND length(CAST(json_patch(config_json, ?) AS BLOB)) <= ?`,
    bindings: [
      id,
      siteId,
      KIND,
      eventKey,
      patch,
      VERSION,
      now,
      now,
      patch,
      MAX_BYTES,
      id,
      siteId,
      KIND,
      MAX_EVENTS - 1,
      patch,
      patch,
      MAX_BYTES,
    ],
    tag: "event-meaning.save",
  });
  return result.meta.changes > 0;
}

export async function forgetEventMeaning(
  env: Pick<Env, "DB">,
  siteId: string,
  eventKey: string,
) {
  await createDatabaseRuntime(env.DB).run({
    sql: `DELETE FROM analysis_definitions WHERE ${ROW}`,
    bindings: [rowId(siteId, eventKey), siteId, KIND],
    tag: "event-meaning.forget",
  });
}
