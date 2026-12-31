import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import { createDatabaseRuntime } from "@/lib/db";
import type { TypedQueryProviderMiddleware } from "@/lib/edge/analytics/application/provider-registry";
import type {
  FilterDocument,
  FilterExpression,
  QueryContext,
} from "@/lib/edge/analytics/contract";
import {
  eventTargetFromKey,
  type EventTargetInput,
} from "@/lib/edge/analytics/contract/event-identity";
import type { ExploreQuery } from "@/lib/edge/analytics/contract/operations/explore";
import {
  eligibleSmartIndexEventRecord,
  eligibleSmartIndexExplore,
} from "@/lib/edge/analytics/providers/d1/internal/payload-index-query";
import {
  extractPayloadFilterShapes,
  OBSERVATION_LIMITS,
  payloadCandidateKey,
  type PayloadCandidateObservation,
  persistPayloadObservations,
} from "@/lib/edge/events/payload-index-observation";
import { payloadIndexMarker } from "@/lib/edge/events/payload-index-shape";
import {
  currentInvocationLogger,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import {
  type PayloadReadCost,
  withPayloadReadCosts,
} from "@/lib/edge/observability/semantic";
import type { Env } from "@/lib/edge/types";

import { eventTargetField } from "./shared";

interface ObservedInput {
  readonly context: QueryContext;
  readonly filters?: FilterDocument;
  readonly eventName?: unknown;
  readonly eventKey?: unknown;
  readonly eventTargets?: readonly EventTargetInput[];
}

type CandidateAddress = string | number;

function candidateAddress(
  target: EventTargetInput,
): CandidateAddress | undefined {
  return typeof target === "string"
    ? target
    : systemEventRegistry.get(target.name)?.id;
}

function restrictEventNames(
  query: ObservedInput,
  directTargets: readonly EventTargetInput[] | undefined,
): readonly CandidateAddress[] {
  let scoped: Set<CandidateAddress> | undefined;
  function intersect(targets: readonly EventTargetInput[]): void {
    const next = new Set(
      targets
        .map(candidateAddress)
        .filter(
          (address): address is CandidateAddress => address !== undefined,
        ),
    );
    scoped = scoped
      ? new Set([...scoped].filter((address) => next.has(address)))
      : next;
  }
  if (directTargets) intersect(directTargets);

  function visit(node: FilterExpression, depth: number): void {
    if (depth > 32) return;
    if (node.kind === "and") {
      for (const child of node.children) visit(child, depth + 1);
      return;
    }
    if (node.kind !== "condition" || node.target.kind !== "field") return;
    const { field } = node.target;
    if (field !== "event.name" && field !== "event.key") return;
    if (node.operator !== "eq" && node.operator !== "in") return;
    const values = Array.isArray(node.value) ? node.value : [node.value];
    const targets = values.flatMap((value) => {
      if (typeof value !== "string") return [];
      const target =
        field === "event.key" ? eventTargetFromKey(value.trim()) : value.trim();
      return target ? [target] : [];
    });
    intersect(targets);
  }
  if (query.filters?.root) visit(query.filters.root, 0);
  // Truncating a set could wrongly attribute a whole statement's cost to one
  // Event. Large scopes remain valid queries, with no Smart Index observation.
  if (!scoped || scoped.size > OBSERVATION_LIMITS.maxNamesPerQuery) return [];
  return [...scoped];
}

const invocationObservations = new WeakMap<
  InvocationLogger,
  Map<string, PayloadCandidateObservation>
>();

function collectObservation(
  logger: InvocationLogger,
  env: Env,
  candidates: readonly PayloadCandidateObservation[],
): void {
  if (!candidates.length) return;
  let accumulated = invocationObservations.get(logger);
  if (!accumulated) {
    const observations = new Map<string, PayloadCandidateObservation>();
    accumulated = observations;
    invocationObservations.set(logger, observations);
    logger.onComplete(async ({ cache, outcome }) => {
      invocationObservations.delete(logger);
      if (cache !== "HIT" && outcome === "ok") {
        await persistPayloadObservations(
          createDatabaseRuntime(env.DB),
          observations.values(),
          Date.now(),
        );
      }
    });
  }
  for (const candidate of candidates) {
    const key = payloadCandidateKey(candidate);
    const prior = accumulated.get(key);
    if (!prior && accumulated.size >= OBSERVATION_LIMITS.maxShapesPerInvocation)
      continue;
    accumulated.set(key, {
      ...candidate,
      statements: (prior?.statements ?? 0) + candidate.statements,
      rowsRead: (prior?.rowsRead ?? 0) + candidate.rowsRead,
      costedStatements:
        (prior?.costedStatements ?? 0) + candidate.costedStatements,
      rewrittenStatements:
        (prior?.rewrittenStatements ?? 0) +
        (candidate.rewrittenStatements ?? 0),
      managedEligible: prior?.managedEligible || candidate.managedEligible,
    });
  }
}

/**
 * The invocation finalizer sees only executed, compiler-annotated D1 reads.
 * The provider supplies authorized Event identity while the statement supplies
 * actual execution and cost. Cache hits and failed statements contribute zero.
 */
export function payloadObservationMiddleware(
  env: Env,
  siteId: string,
): TypedQueryProviderMiddleware {
  return async (operation, input, next, execution) => {
    const logger = currentInvocationLogger();
    const query = input as ObservedInput;
    if (
      !logger ||
      env.DEMO_MODE === "1" ||
      query.context.subject.kind !== "site" ||
      query.context.subject.siteId !== siteId ||
      query.context.policy.audience === "public-share"
    ) {
      return next(input);
    }
    const shapes = extractPayloadFilterShapes(query.filters);
    if (!shapes.length) return next(input);

    const target = eventTargetField(query);
    const explore =
      operation === "explore" ? (input as ExploreQuery) : undefined;
    const eligible =
      explore?.source === "event"
        ? eligibleSmartIndexExplore(siteId, explore)
        : operation === "event-records" && target !== undefined
          ? eligibleSmartIndexEventRecord(siteId, query.filters)
          : null;
    const managed = new Set(
      eligible?.candidates.map(({ shape }) => payloadIndexMarker(shape)),
    );
    const names = restrictEventNames(
      query,
      operation === "explore"
        ? query.eventTargets
        : target
          ? [target]
          : undefined,
    );
    if (!names.length) return next(input);
    const markers = new Map(
      shapes.map((shape) => [payloadIndexMarker(shape), shape]),
    );
    const costs = new Map<string, PayloadReadCost>(
      [...markers.keys()].map((marker) => [
        marker,
        {
          statements: 0,
          rowsRead: 0,
          costedStatements: 0,
          rewrittenStatements: 0,
          eligibleStatements: 0,
        },
      ]),
    );
    const result = await withPayloadReadCosts(costs, () => next(input));
    if (execution?.signal?.aborted) return result;
    const candidates: PayloadCandidateObservation[] = [];
    for (const [marker, shape] of markers) {
      const cost = costs.get(marker);
      if (!cost?.statements) continue;
      for (const event of names) {
        candidates.push({
          site: siteId,
          event,
          path: shape.path,
          valueType: shape.valueType,
          statements: cost.statements,
          rowsRead: names.length === 1 ? cost.rowsRead : 0,
          costedStatements: names.length === 1 ? cost.costedStatements : 0,
          rewrittenStatements:
            names.length === 1 ? cost.rewrittenStatements : 0,
          managedEligible:
            managed.has(marker) &&
            names.length === 1 &&
            cost.costedStatements > 0 &&
            (operation !== "explore" || cost.eligibleStatements > 0),
        });
      }
    }
    collectObservation(logger, env, candidates);
    return result;
  };
}
