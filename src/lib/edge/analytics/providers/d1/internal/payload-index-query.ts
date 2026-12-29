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
import type { EventExploreQuery } from "@/lib/edge/analytics/contract/operations/events";
import {
  payloadFilterShape,
  payloadIndexExpressions,
} from "@/lib/edge/events/payload-index-shape";
import {
  currentInvocationLogger,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import { PAYLOAD_REWRITE_MARKER } from "@/lib/edge/observability/semantic";
import type { Env } from "@/lib/edge/types";
import type { FilterCondition } from "@/lib/filter-contract/filters";

import { compileExactJsonPointerPredicate } from "./filter-json-pointer";
import { JSON_EACH_SET_THRESHOLD } from "./filter-sql-set";

interface IndexScope {
  readonly sitePk: number;
  readonly eventNameId: number;
}

export const SMART_INDEX_HITS = "smart_index_event_hits";

function uniqueTrimmedName(owner: string, id: string, name: string): string {
  return `NOT EXISTS (SELECT 1 FROM event_names limited WHERE limited.owner_scope=${owner} LIMIT 1 OFFSET 512)
    AND NOT EXISTS (SELECT 1 FROM event_names sibling WHERE sibling.owner_scope=${owner}
      AND sibling.id<>${id} AND TRIM(sibling.name)=${name})`;
}

function scalarComparison(expression: string, condition: FilterCondition) {
  const { operator, value } = condition;
  if (operator === "in" && Array.isArray(value)) {
    return value.length >= JSON_EACH_SET_THRESHOLD
      ? {
          sql: `${expression} IN (SELECT value FROM json_each(?))`,
          bindings: [JSON.stringify(value)],
        }
      : {
          sql: `${expression} IN (${value.map(() => "?").join(",")})`,
          bindings: value as (string | number)[],
        };
  }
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
  authorizedTarget?: {
    readonly siteId: string;
    readonly event: EventTargetInput;
    /** Prepared Records match all names with the same SQLite TRIM value. */
    readonly trimName?: boolean;
  },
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
  const scopeSql = `e.site_pk=${scope.sitePk} AND e.event_name_id=${scope.eventNameId} AND e.occurred_at>=? AND e.occurred_at<?`;
  const scalar = scalarComparison(`(${value})`, condition);
  const exact = compileExactJsonPointerPredicate(condition, "e");
  const bindings = [window.startMs, window.endExclusiveMs];
  // The primary registry is a hint. A replica may map the same tagged name
  // to different local IDs, so check the identity against the fact snapshot.
  const system =
    authorizedTarget && eventTargetIsSystem(authorizedTarget.event);
  const targetCte = authorizedTarget
    ? `smart_index_target AS MATERIALIZED (
        SELECT s.site_pk AS target_site, n.id AS target_name, n.owner_scope AS target_owner, n.name AS target_text
        FROM site_identities s JOIN event_names n ON n.owner_scope=${system ? "0" : "s.site_pk"}
        WHERE s.site_id=? AND n.name=? AND n.id${system ? "<" : ">"}0
      ),`
    : "";
  const matchingScope = `target_site=${scope.sitePk} AND target_name=${scope.eventNameId}`;
  const trimName = authorizedTarget?.trimName;
  const trimCte = trimName
    ? `smart_index_trim_scope AS MATERIALIZED (
        SELECT 1 FROM smart_index_target t WHERE ${matchingScope} AND ${uniqueTrimmedName("t.target_owner", "t.target_name", "t.target_text")}
      ),`
    : "";
  const trimProof = "EXISTS (SELECT 1 FROM smart_index_trim_scope)";
  const scopeCheck = authorizedTarget
    ? ` AND ${trimName ? trimProof : `EXISTS (SELECT 1 FROM smart_index_target WHERE ${matchingScope})`}`
    : "";
  const fallback = trimName
    ? `UNION ALL
      SELECT e.event_pk FROM site_identities s
      CROSS JOIN events e ON e.site_pk=s.site_pk
      JOIN event_names n ON n.owner_scope=e.name_owner_scope AND n.id=e.event_name_id
      WHERE NOT ${trimProof} AND s.site_id=? AND TRIM(n.name)=? AND n.id${system ? "<" : ">"}0
        AND e.occurred_at>=? AND e.occurred_at<? AND ${exact.sql}`
    : authorizedTarget
      ? `UNION ALL
      SELECT e.event_pk FROM smart_index_target
      CROSS JOIN events e ON e.site_pk=target_site AND e.event_name_id=target_name
      WHERE NOT (${matchingScope}) AND e.occurred_at>=? AND e.occurred_at<? AND ${exact.sql}`
      : "";
  return {
    sql: `${targetCte}${trimCte}${SMART_INDEX_HITS} AS MATERIALIZED (
      ${PAYLOAD_REWRITE_MARKER}
      SELECT event_pk FROM events e
      WHERE ${scopeSql} AND (${safe})=1 AND ${scalar.sql}${scopeCheck}
      UNION ALL
      SELECT event_pk FROM events e
      WHERE ${scopeSql} AND (${safe})=0 AND (${value}) IS NULL AND ${exact.sql}${scopeCheck}
      ${fallback}
    )`,
    bindings: [
      ...(authorizedTarget
        ? [authorizedTarget.siteId, eventTargetName(authorizedTarget.event)]
        : []),
      ...bindings,
      ...scalar.bindings,
      ...bindings,
      ...exact.bindings,
      ...(trimName && authorizedTarget
        ? [authorizedTarget.siteId, eventTargetName(authorizedTarget.event)]
        : []),
      ...(authorizedTarget ? [...bindings, ...exact.bindings] : []),
    ],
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
            AND (?6=0 OR (${uniqueTrimmedName("n.owner_scope", "n.id", "n.name")})) LIMIT 1`,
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

export function eligibleSmartIndexExplore(
  siteId: string,
  input: EventExploreQuery,
) {
  const target = input.eventTargets?.[0];
  if (
    target === undefined ||
    input.eventTargets?.length !== 1 ||
    input.context.subject.kind !== "site" ||
    input.context.subject.siteId !== siteId ||
    input.context.policy.audience === "public-share" ||
    input.grain !== "event" ||
    input.time.filterRange ||
    input.time.filterRangeEmpty ||
    input.time.readRange ||
    input.time.fullHistory ||
    input.statistics?.length ||
    input.measures.some(
      ({ operation }) =>
        operation !== "count" &&
        operation !== "count_present" &&
        operation !== "count_distinct",
    ) ||
    !scopedFilterMetadata(input.filters)
  )
    return null;
  const eligible = eligibleSmartIndexEventRecord(siteId, input.filters);
  return eligible && { ...eligible, target };
}

export async function smartIndexExploreHits(
  env: Env,
  siteId: string,
  window: QueryWindow,
  eligible: NonNullable<ReturnType<typeof eligibleSmartIndexExplore>>,
) {
  if (env.INSIGHTFLARE_SMART_INDEX_MODE !== "managed" || env.DEMO_MODE === "1")
    return null;
  const scope = await resolveIndexScope(
    env,
    siteId,
    eligible.target,
    eligible.shape,
    false,
  );
  return (
    scope &&
    compileSmartIndexHits(scope, eligible.condition, window, {
      siteId,
      event: eligible.target,
    })
  );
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
  return (
    scope &&
    compileSmartIndexHits(scope, eligible.condition, window, {
      siteId,
      event: eventName,
      trimName: eligible.requireTrimSafety,
    })
  );
}
