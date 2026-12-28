import { createDatabaseRuntime } from "@/lib/db";
import type {
  FilterDocument,
  QueryWindow,
} from "@/lib/edge/analytics/contract";
import { scopedFilterMetadata } from "@/lib/edge/analytics/contract";
import {
  type EventTargetInput,
  eventTargetIsSystem,
  eventTargetName,
} from "@/lib/edge/analytics/contract/event-identity";
import {
  payloadFilterShape,
  payloadIndexExpressions,
} from "@/lib/edge/events/payload-index-shape";
import {
  currentInvocationLogger,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import type { FilterCondition } from "@/lib/filter-contract/filters";

import { compileExactJsonPointerPredicate } from "./filter-json-pointer";

interface IndexScope {
  readonly sitePk: number;
  readonly eventNameId: number;
}

export const SMART_INDEX_HITS = "smart_index_event_hits";

function scalarComparison(expression: string, condition: FilterCondition) {
  const { operator, value } = condition;
  if (operator === "in" && Array.isArray(value))
    return {
      sql: `${expression} IN (SELECT value FROM json_each(?))`,
      bindings: [JSON.stringify(value)],
    };
  if (operator === "between" && Array.isArray(value))
    return {
      sql: `${expression} BETWEEN ? AND ?`,
      bindings: [...value] as number[],
    };
  const binary: Partial<Record<typeof operator, string>> = {
    eq: "=",
    gt: ">",
    gte: ">=",
    lt: "<",
    lte: "<=",
  };
  return {
    sql: `${expression} ${binary[operator]!} ?`,
    bindings: [value as string | number],
  };
}

/** Every hit is resolved within exactly one authorized site, event and time range. */
export function compileSmartIndexHits(
  scope: IndexScope,
  condition: FilterCondition,
  window: Pick<QueryWindow, "startMs" | "endExclusiveMs">,
) {
  const shape = payloadFilterShape(condition);
  if (
    !shape ||
    !Number.isSafeInteger(scope.sitePk) ||
    scope.sitePk <= 0 ||
    !Number.isSafeInteger(scope.eventNameId) ||
    scope.eventNameId === 0
  )
    return null;
  const { safe, value } = payloadIndexExpressions(shape.path, shape.valueType);
  const scopeSql = `site_pk=${scope.sitePk} AND event_name_id=${scope.eventNameId} AND occurred_at>=? AND occurred_at<?`;
  const scalar = scalarComparison(`(${value})`, condition);
  const exact = compileExactJsonPointerPredicate(condition, "e");
  const bindings = [window.startMs, window.endExclusiveMs];
  return {
    sql: `${SMART_INDEX_HITS} AS MATERIALIZED (
      SELECT event_pk FROM events e
      WHERE ${scopeSql} AND (${safe})=1 AND ${scalar.sql}
      UNION ALL
      SELECT event_pk FROM events e
      WHERE ${scopeSql} AND (${safe})=0 AND (${value}) IS NULL AND ${exact.sql}
    )`,
    bindings: [...bindings, ...scalar.bindings, ...bindings, ...exact.bindings],
  };
}

const resolvedScopes = new WeakMap<
  InvocationLogger,
  Map<string, Promise<IndexScope | null>>
>();

async function resolveIndexScope(
  env: Env,
  siteId: string,
  eventName: EventTargetInput,
  shape: NonNullable<ReturnType<typeof payloadFilterShape>>,
  requireTrimSafety: boolean,
): Promise<IndexScope | null> {
  const bindings = [
    siteId,
    eventTargetName(eventName),
    eventTargetIsSystem(eventName) ? 1 : 0,
    shape.path,
    shape.valueType,
    requireTrimSafety ? 1 : 0,
  ] as const;
  const query = async () => {
    try {
      const { results } = await createDatabaseRuntime(env.DB).all<{
        site_pk: number;
        event_name_id: number;
      }>({
        sql: `SELECT i.site_pk, i.event_name_id FROM event_payload_indexes i
          INNER JOIN site_identities s ON s.site_pk=i.site_pk
          INNER JOIN event_names n ON n.owner_scope=i.name_owner_scope AND n.id=i.event_name_id
          WHERE s.site_id=?1 AND n.name=?2 AND (n.id<0)=?3 AND i.path=?4 AND i.value_type=?5
            AND i.status='effective' AND i.policy<>'disabled' AND i.physical_status='ready'
            AND i.definition_version=1 AND i.physical_index_name IS NOT NULL
            AND (?6=0 OR (
              NOT EXISTS (SELECT 1 FROM event_names limited WHERE limited.owner_scope=n.owner_scope LIMIT 1 OFFSET 512)
              AND NOT EXISTS (SELECT 1 FROM event_names sibling WHERE sibling.owner_scope=n.owner_scope AND sibling.id<>n.id
                AND TRIM(sibling.name)=n.name)
            )) LIMIT 1`,
        bindings,
        tag: "events.payload_index.read_scope",
      });
      const match = results[0];
      return match
        ? { sitePk: match.site_pk, eventNameId: match.event_name_id }
        : null;
    } catch {
      return null;
    }
  };
  const logger = currentInvocationLogger();
  if (!logger) return null;
  let scopes = resolvedScopes.get(logger);
  if (!scopes) {
    scopes = new Map();
    resolvedScopes.set(logger, scopes);
  }
  const key = JSON.stringify(bindings);
  const previous = scopes.get(key);
  if (previous) return previous;
  if (scopes.size >= 4) return null;
  const scoped = query();
  scopes.set(key, scoped);
  return scoped;
}

export function eligibleSmartIndexEventRecord(
  siteId: string,
  filters: FilterDocument | undefined,
) {
  const condition = filters?.root;
  if (
    condition?.kind !== "condition" ||
    condition.target.kind !== "event-payload"
  )
    return null;
  const shape = payloadFilterShape(condition);
  if (!shape) return null;
  const metadata = scopedFilterMetadata(filters);
  if (
    metadata &&
    (metadata.resolvedScope !== "event" ||
      metadata.plan.mode !== "observation" ||
      metadata.plan.expansion !== "matching-observations" ||
      metadata.siteIds.length !== 1 ||
      metadata.siteIds[0] !== siteId ||
      metadata.time.filterRange ||
      metadata.time.filterRangeEmpty ||
      metadata.time.readRange ||
      metadata.time.fullHistory)
  )
    return null;
  return { condition, shape, requireTrimSafety: metadata !== undefined };
}

export async function smartIndexEventRecordSource(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName: EventTargetInput | undefined,
) {
  if (env.INSIGHTFLARE_SMART_INDEX_MODE !== "managed" || !eventName)
    return null;
  const eligible = eligibleSmartIndexEventRecord(siteId, filters);
  if (!eligible) return null;
  const scope = await resolveIndexScope(
    env,
    siteId,
    eventName,
    eligible.shape,
    eligible.requireTrimSafety,
  );
  return scope && compileSmartIndexHits(scope, eligible.condition, window);
}
