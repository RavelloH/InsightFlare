import {
  currentInvocationLogger,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

import { queryPrimaryD1All } from "./core-sources";

type DefinitionRow = Record<string, unknown>;
interface Load {
  readonly ids: Set<string>;
  readonly rows: Promise<Map<string, DefinitionRow>>;
}

const COLUMNS =
  "id, site_id, name, config_json, config_version, created_at, updated_at";
const MAX_IDS = 50;
// The definitions one invocation is about to ask for. A definition is never
// kept, so a change is visible to the next read of the same invocation.
const waiting = new WeakMap<InvocationLogger, Map<string, Load>>();

/**
 * The stored goal or funnel with this id. The cards of a dashboard ask for
 * their definitions at the same moment, and one query answers all of them.
 */
export async function queryAnalysisDefinition(
  env: Env,
  siteId: string,
  kind: string,
  id: string,
): Promise<DefinitionRow | undefined> {
  const logger = currentInvocationLogger();
  if (!logger) return (await readDefinitions(env, siteId, kind, [id])).get(id);
  let loads = waiting.get(logger);
  if (!loads) waiting.set(logger, (loads = new Map()));
  const key = JSON.stringify([siteId, kind]);
  let load = loads.get(key);
  if (!load || (load.ids.size >= MAX_IDS && !load.ids.has(id))) {
    const ids = new Set<string>();
    const own: Load = {
      ids,
      rows: new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
        if (loads.get(key) === own) loads.delete(key);
        return readDefinitions(env, siteId, kind, [...ids]);
      }),
    };
    loads.set(key, (load = own));
  }
  load.ids.add(id);
  return (await load.rows).get(id);
}

async function readDefinitions(
  env: Env,
  siteId: string,
  kind: string,
  ids: readonly string[],
): Promise<Map<string, DefinitionRow>> {
  const rows = await queryPrimaryD1All<DefinitionRow>(
    env,
    ids.length === 1
      ? `SELECT ${COLUMNS} FROM analysis_definitions WHERE id = ? AND site_id = ? AND kind = ? AND archived_at IS NULL LIMIT 1`
      : `SELECT ${COLUMNS} FROM analysis_definitions WHERE id IN (${ids.map(() => "?").join(", ")}) AND site_id = ? AND kind = ? AND archived_at IS NULL`,
    [...ids, siteId, kind],
  );
  return new Map(
    ids.length === 1
      ? rows.map((row) => [ids[0]!, row])
      : rows.map((row) => [String(row.id), row]),
  );
}
