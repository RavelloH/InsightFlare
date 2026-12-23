import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import { createDatabaseRuntime } from "@/lib/db";
import type { TypedQueryProviderMiddleware } from "@/lib/edge/analytics/application/provider-registry";
import type {
  FilterDocument,
  FilterExpression,
} from "@/lib/edge/analytics/contract";
import {
  extractPayloadFilterShapes,
  observePayloadFilterShapes,
} from "@/lib/edge/events/payload-index-observation";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

import { eventTargetField } from "./shared";

/**
 * Smart Index observation at the D1 provider boundary (observation only: no
 * DDL, no evaluation). A query is observed when it carries indexable payload
 * predicates and an event name scope, either the addressed event
 * (eventKey/eventName) or `event.name` equality filters. Name resolution and
 * the bounded D1 upsert run after the response through the invocation
 * logger's tracked background work; they can never fail or delay the query.
 */

interface ObservedInput {
  readonly filters?: FilterDocument;
  readonly eventName?: unknown;
  readonly eventKey?: unknown;
}

function eventNameFilters(document: FilterDocument | undefined): string[] {
  const names: string[] = [];
  const visit = (node: FilterExpression | null | undefined, depth: number) => {
    if (!node || depth > 32 || names.length >= 8) return;
    if (node.kind === "and") {
      for (const child of node.children) visit(child, depth + 1);
      return;
    }
    if (
      node.kind !== "condition" ||
      node.target.kind !== "field" ||
      node.target.field !== "event.name"
    )
      return;
    const values: unknown[] =
      node.operator === "eq"
        ? [node.value]
        : node.operator === "in" && Array.isArray(node.value)
          ? node.value
          : [];
    for (const value of values)
      if (typeof value === "string") names.push(value);
  };
  visit(document?.root, 0);
  return names;
}

export function payloadObservationMiddleware(
  env: Env,
  siteId: string,
): TypedQueryProviderMiddleware {
  return async (_operation, input, next) => {
    try {
      const query = input as ObservedInput;
      const logger = currentInvocationLogger();
      if (logger && extractPayloadFilterShapes(query.filters).length > 0) {
        const target = eventTargetField(query);
        const systemIds: number[] = [];
        const ordinary: string[] = eventNameFilters(query.filters);
        if (typeof target === "string") ordinary.push(target);
        else if (target) {
          const id = systemEventRegistry.get(target.name)?.id;
          if (id !== undefined) systemIds.push(id);
        }
        if (ordinary.length || systemIds.length)
          void logger.track(
            observe(env, siteId, ordinary, systemIds, query.filters).catch(() =>
              logger.warn("payload_index_observation.failed"),
            ),
          );
      }
    } catch {
      // Observation never affects the query.
    }
    return next(input);
  };
}

async function observe(
  env: Env,
  siteId: string,
  names: readonly string[],
  systemIds: readonly number[],
  filters: FilterDocument | undefined,
): Promise<void> {
  const db = createDatabaseRuntime(env.DB);
  const unique = [...new Set(names)].slice(0, 8);
  const rows = await db.all<{ site_pk: number; id: number | null }>({
    sql: `SELECT s.site_pk, n.id FROM site_identities s
      LEFT JOIN event_names n ON n.site_pk = s.site_pk
        AND n.name IN (${unique.map(() => "?").join(",") || "NULL"})
      WHERE s.site_id = ?`,
    bindings: [...unique, siteId],
    tag: "events.payload_index.resolve",
  });
  const results = rows.results ?? [];
  if (!results.length) return;
  const ids = [
    ...systemIds,
    ...results.flatMap((row) => (row.id === null ? [] : [row.id])),
  ];
  if (!ids.length) return;
  await observePayloadFilterShapes({
    db,
    sitePk: results[0]!.site_pk,
    eventNameIds: ids,
    filter: filters,
    now: Date.now(),
  });
}
