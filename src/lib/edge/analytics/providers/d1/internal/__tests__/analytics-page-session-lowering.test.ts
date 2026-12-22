import type { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { OBSERVED_SESSION_PAGE_MOMENT_FIELDS } from "@/lib/analytics/calculation";
import {
  canvasTransformSchema,
  executeInternalScopedMetricDag,
} from "@/lib/analytics/canvas-transforms";
import { datasetValue } from "@/lib/analytics/dataset";
import {
  caseWhen,
  compileD1Query,
  createD1DatabaseClient,
  D1_MAX_BOUND_PARAMETERS,
  D1_MAX_SQL_UTF8_BYTES,
  eq,
  inList,
  param,
  project,
  scan,
} from "@/lib/db";
import { explainQueryPlan } from "@/lib/db/__tests__/query-plan";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { schema } from "@/lib/db/schema";
import type { EventExploreExecution } from "@/lib/edge/analytics/application/event-explore-policy";
import { requireObservedFactReadScope } from "@/lib/edge/analytics/application/query-validation";
import {
  preparePrivateCanvasObservedHistogram,
  preparePrivateCanvasPageEventConversion,
  prepareScopedApiObservedHistogram,
} from "@/lib/edge/analytics/composition/edge-runtime";
import { teamQueryContext } from "@/lib/edge/analytics/contract";
import type {
  EpochMs,
  ObservedFactReadScope,
  QueryContext,
  ReportingTimeZone,
  SiteId,
  TeamId,
} from "@/lib/edge/analytics/contract/types";
import {
  LazyEligibleDataset,
  LogicalPlanBuilder,
  lowerFilterDocumentToScope,
  planSemanticAggregateQuery,
} from "@/lib/edge/analytics/engine";
import type { LogicalPlan } from "@/lib/edge/analytics/engine/logical/plan";
import { validateLogicalPlan } from "@/lib/edge/analytics/engine/logical/validator";
import { resolveAnalyticsScope } from "@/lib/edge/analytics/engine/semantic/entities";
import {
  createSemanticSubjectDomain,
  type SemanticSubjectDomain,
} from "@/lib/edge/analytics/engine/semantic/subject";
import {
  createSemanticTemporalDomains,
  type SemanticTemporalDomains,
} from "@/lib/edge/analytics/engine/semantic/time";
import {
  type AnalyticsPageSessionLoweringInput,
  compileObservedPageEntityHistogramShard,
  compileObservedSessionEvidenceShard,
  compileObservedSessionPageMomentShard,
  lowerAnalyticsFilteredSessionCountPlan,
  lowerAnalyticsFilteredSessionOverviewPairPlan,
  lowerAnalyticsFilteredSessionViewsPlan,
  lowerAnalyticsPagePathSessionPlan,
  lowerAnalyticsPagePathToSessionQuery,
  OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
  type ObservedPagePathEquality,
} from "@/lib/edge/analytics/providers/d1/internal/analytics-page-session-lowering";
import {
  lowerNativePrimitivePredicate,
  type NativePrimitiveFieldId,
} from "@/lib/edge/analytics/providers/d1/internal/analytics-primitive-predicate-lowering";
import { AnalyticsLogicalToDbLowerer } from "@/lib/edge/analytics/providers/d1/internal/analytics-relational-lowering";
import {
  prepareInternalObservedPagePathHistogram as planQualifiedHistogram,
  readObservedSessionEvidenceFacts as readEvidence,
  readObservedSessionFacts as readSessions,
  readObservedVisitorFacts as readVisitors,
  readScopedObservedHistogramPartitionsFromD1 as readHistogramPartitions,
  readScopedObservedSessionPageMomentPartitionsFromD1 as readSessionMoments,
  resolveObservedSessionEvidenceWindow,
} from "@/lib/edge/analytics/providers/d1/internal/team";
import type { Env } from "@/lib/edge/types";
import {
  evaluateFilterDocument,
  type FilterEvaluationEntity,
} from "@/lib/filter-contract/filter-evaluator";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";
import { analyzeFilterDocument } from "@/lib/filter-contract/filter-semantics";
import {
  type FilterDocument,
  type FilterOperator,
  normalizeFilterDocument,
} from "@/lib/filter-contract/filters";

// Staged readers use the same application admission as their production
// counterparts. Keep the SQLite assertions on both sides of that seam.
function withPrivateFactAdmission<Result>(
  read: (
    env: Env,
    scope: ObservedFactReadScope<"private-facts">,
    time: SemanticTemporalDomains,
    execution?: EventExploreExecution,
  ) => Promise<Result>,
) {
  return async (
    env: Env,
    context: QueryContext,
    subject: SemanticSubjectDomain,
    time: SemanticTemporalDomains,
    execution?: EventExploreExecution,
  ) =>
    read(
      env,
      requireObservedFactReadScope("private-facts", context, subject),
      time,
      execution,
    );
}
const readObservedSessionFacts = withPrivateFactAdmission(readSessions);
const readObservedVisitorFacts = withPrivateFactAdmission(readVisitors);
const readObservedSessionEvidenceFacts = withPrivateFactAdmission(readEvidence);

function prepareInternalObservedPagePathHistogram<
  Grain extends "session" | "visitor",
>(
  grain: Grain,
  env: Env,
  subject: SemanticSubjectDomain,
  context: QueryContext,
  time: SemanticTemporalDomains,
  execution: EventExploreExecution,
  equality: ObservedPagePathEquality,
) {
  return planQualifiedHistogram(
    grain,
    env,
    requireObservedFactReadScope("private-histogram", context, subject),
    time,
    execution,
    equality,
  );
}
async function readScopedObservedHistogramPartitionsFromD1(
  grain: "session" | "visitor",
  env: Env,
  context: QueryContext,
  subject: SemanticSubjectDomain,
  time: SemanticTemporalDomains,
  datasetId: string,
  execution?: EventExploreExecution,
) {
  return readHistogramPartitions(
    grain,
    env,
    requireObservedFactReadScope("private-histogram", context, subject),
    time,
    datasetId,
    execution,
  );
}
async function readScopedObservedSessionPageMomentPartitionsFromD1(
  env: Env,
  context: QueryContext,
  subject: SemanticSubjectDomain,
  time: SemanticTemporalDomains,
  datasetId: string,
  execution?: EventExploreExecution,
) {
  return readSessionMoments(
    env,
    requireObservedFactReadScope("private-histogram", context, subject),
    time,
    datasetId,
    execution,
  );
}

const CANDIDATE_RANGE = { startMs: 100, endExclusiveMs: 200 } as const;
const READ_RANGE = { startMs: 0, endExclusiveMs: 100 } as const;
const SITE_A = "site-a";
const SITE_B = "site-b";
const DOCUMENT = {
  version: 1,
  root: {
    kind: "condition",
    target: { kind: "field", field: "page.path" },
    operator: "eq",
    value: "/pricing",
  },
} as FilterDocument;

function pathCondition(path: string) {
  return {
    kind: "condition",
    target: { kind: "field", field: "page.path" },
    operator: "eq",
    value: path,
  } as const;
}

function eventNameCondition(name: string) {
  return {
    kind: "condition",
    target: { kind: "field", field: "event.name" },
    operator: "eq",
    value: name,
  } as const;
}

function fieldCondition(
  field: NativePrimitiveFieldId,
  operator: FilterOperator,
  value?: string | readonly string[],
) {
  return {
    kind: "condition",
    target: { kind: "field", field },
    operator,
    ...(value === undefined ? {} : { value }),
  } as const;
}

function inCondition(field: NativePrimitiveFieldId, values: string[]) {
  return {
    kind: "condition",
    target: { kind: "field", field },
    operator: "in",
    value: values,
  } as const;
}

function filterDocument(root: unknown): FilterDocument {
  return { version: 1, root } as unknown as FilterDocument;
}

function buildDirectSessionPlan(
  input: unknown,
  output: "matches" | "sessions" = "matches",
): LogicalPlan {
  const document = normalizeFilterDocument(input, analyticsFilterRegistry);
  const context = {
    subject: createSemanticSubjectDomain({
      origin: "site",
      siteIds: [SITE_A as never],
    }),
    time: createSemanticTemporalDomains({
      candidate: CANDIDATE_RANGE as never,
      read: { kind: "bounded", range: READ_RANGE as never },
      reportingTimeZone: "UTC" as never,
      capturedAtMs: 200 as never,
    }),
    scope: resolveAnalyticsScope("session"),
  };
  const builder = new LogicalPlanBuilder(context);
  const lowered = lowerFilterDocumentToScope(
    builder,
    analyzeFilterDocument(document, analyticsFilterRegistry),
    {
      targetScope: "session",
      resolveTemporalDomain: () => "read",
    },
  );
  if (lowered.kind !== "supported") {
    throw new Error(
      `Expected a supported Session filter, received ${lowered.kind}.`,
    );
  }
  if (output === "sessions") {
    const dataset = new LazyEligibleDataset({
      subject: context.subject,
      scope: {
        kind: "matching",
        target: "session",
        relation: lowered.selection.relation,
        entitySlotName: "entity",
      },
      resolveRelation(entity) {
        return entity === "session"
          ? lowered.selection.relation
          : builder.source(entity);
      },
      resolveAssociation() {
        throw new Error(
          "An ungrouped sessions count does not use associations.",
        );
      },
    });
    return planSemanticAggregateQuery(
      builder,
      { context, dimensions: [], metrics: ["sessions"], sort: [] },
      dataset,
    );
  }
  builder.output("matches", lowered.selection.relation, [
    { name: "entity", slot: "entity" },
  ]);
  return builder.finish();
}

function buildDirectMetricPlan(
  input: unknown,
  metrics: readonly ("sessions" | "views")[],
): LogicalPlan {
  const document = normalizeFilterDocument(input, analyticsFilterRegistry);
  const context = {
    subject: createSemanticSubjectDomain({
      origin: "site",
      siteIds: [SITE_A as never],
    }),
    time: createSemanticTemporalDomains({
      candidate: CANDIDATE_RANGE as never,
      read: { kind: "bounded", range: READ_RANGE as never },
      reportingTimeZone: "UTC" as never,
      capturedAtMs: 200 as never,
    }),
    scope: resolveAnalyticsScope("session"),
  };
  const builder = new LogicalPlanBuilder(context);
  const lowered = lowerFilterDocumentToScope(
    builder,
    analyzeFilterDocument(document, analyticsFilterRegistry),
    { targetScope: "session", resolveTemporalDomain: () => "read" },
  );
  if (lowered.kind !== "supported") {
    throw new Error(
      `Expected a supported Session filter, received ${lowered.kind}.`,
    );
  }
  const candidatePages = builder.source("page", {
    relationships: ["page.session"],
  });
  const eligiblePages = builder.semiJoin(
    candidatePages,
    lowered.selection.relation,
    [{ left: "relationship:page.session", right: "entity" }],
  );
  const dataset = new LazyEligibleDataset({
    subject: context.subject,
    scope: {
      kind: "matching",
      target: "session",
      relation: lowered.selection.relation,
      entitySlotName: "entity",
    },
    resolveRelation(entity) {
      if (entity === "page") return eligiblePages;
      if (entity === "session") return lowered.selection.relation;
      return builder.source(entity);
    },
    resolveAssociation() {
      throw new Error("An ungrouped aggregate does not use associations.");
    },
  });
  return planSemanticAggregateQuery(
    builder,
    { context, dimensions: [], metrics: [...metrics], sort: [] },
    dataset,
  );
}

const PATH_A = filterDocument(pathCondition("/a"));
const PATH_B = filterDocument(pathCondition("/b"));

interface SiteSeed {
  readonly id: string;
  readonly key: number;
  readonly eventNameId: number;
}

interface PageSeed {
  readonly visitId: string;
  readonly site: SiteSeed;
  readonly sessionId: string;
  readonly startedAt: number;
  readonly pathname: string;
  readonly title?: string;
  readonly query?: string;
  readonly hash?: string;
}

interface EventSeed {
  readonly eventId: string;
  readonly site: SiteSeed;
  readonly visit: PageSeed;
  readonly occurredAt: number;
  readonly eventName?: string;
  readonly eventNameId?: number;
}

function setupSites(db: DatabaseSync): {
  readonly siteA: SiteSeed;
  readonly siteB: SiteSeed;
} {
  const insertSite = db.prepare(
    "INSERT INTO site_identities (site_id) VALUES (?)",
  );
  const insertEventName = db.prepare(
    "INSERT INTO event_names (site_pk, name, created_at) SELECT ?4, ?2, ?3 FROM site_identities WHERE site_id = ?1 AND site_pk = ?4",
  );
  const makeSite = (id: string): SiteSeed => {
    insertSite.run(id);
    const row = db
      .prepare("SELECT site_pk FROM site_identities WHERE site_id = ?")
      .get(id) as { site_pk: number };
    insertEventName.run(id, "activity", 1, row.site_pk);
    const name = db
      .prepare(
        "SELECT n.id FROM event_names n JOIN site_identities s ON s.site_pk = n.site_pk WHERE s.site_id = ?",
      )
      .get(id) as { id: number };
    return { id, key: row.site_pk, eventNameId: name.id };
  };
  return { siteA: makeSite(SITE_A), siteB: makeSite(SITE_B) };
}

function insertPage(db: DatabaseSync, page: PageSeed): void {
  db.prepare(
    `INSERT INTO visits (
      visit_id, site_id, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, site_pk
    ) VALUES (?, ?, ?, ?, 'complete', ?, ?, ?, 'example.test', ?)`,
  ).run(
    page.visitId,
    page.site.id,
    `visitor-${page.visitId}`,
    page.sessionId,
    page.startedAt,
    page.startedAt,
    page.pathname,
    page.site.key,
  );
}

function insertEvent(db: DatabaseSync, event: EventSeed): void {
  db.prepare(
    // ?2 (site_id) is implied by site_pk in the M3 events table.
    `INSERT INTO events (
      event_id, site_pk, visit_id, event_name_id, occurred_at, received_at,
      source, properties_json, node_count, payload_bytes
    ) VALUES (?1, ?3, ?4, ?5, ?6, ?7, 'browser', '{}', 1, 2)`,
  ).run(
    event.eventId,
    event.site.id,
    event.site.key,
    event.visit.visitId,
    event.eventNameId ?? event.site.eventNameId,
    event.occurredAt,
    event.occurredAt,
  );
}

function pageEntity(page: PageSeed): FilterEvaluationEntity {
  return {
    kind: "page",
    id: page.visitId,
    visitId: page.visitId,
    sessionId: page.sessionId,
    visitorId: `visitor-${page.visitId}`,
    time: page.startedAt,
    fields: {
      "page.path": page.pathname,
      "page.title": page.title ?? "",
      "page.query": page.query ?? "",
      "page.hash": page.hash ?? "",
    },
  };
}

function eventEntity(event: EventSeed): FilterEvaluationEntity {
  return {
    kind: "event",
    id: event.eventId,
    visitId: event.visit.visitId,
    sessionId: event.visit.sessionId,
    visitorId: `visitor-${event.visit.visitId}`,
    time: event.occurredAt,
    fields: { "event.name": event.eventName ?? "activity" },
    payload: {},
  };
}

function ensureEventNameId(
  db: DatabaseSync,
  site: SiteSeed,
  name: string,
): number {
  db.prepare(
    "INSERT INTO event_names (site_pk, name, created_at) SELECT ?4, ?2, ?3 FROM site_identities WHERE site_id = ?1 AND site_pk = ?4 ON CONFLICT(owner_scope, name) DO NOTHING",
  ).run(site.id, name, 1, site.key);
  const row = db
    .prepare("SELECT id FROM event_names WHERE owner_scope = ? AND name = ?")
    .get(site.key, name) as { readonly id: number };
  return row.id;
}

function addPage(
  db: DatabaseSync,
  site: SiteSeed,
  visitId: string,
  sessionId: string,
  startedAt: number,
  pathname: string,
): PageSeed {
  const page = { visitId, site, sessionId, startedAt, pathname };
  insertPage(db, page);
  return page;
}

function withPageAttributes(
  db: DatabaseSync,
  page: PageSeed,
  attributes: {
    readonly title?: string;
    readonly query?: string;
    readonly hash?: string;
  },
): PageSeed {
  const title = attributes.title ?? "";
  const query = attributes.query ?? "";
  const hash = attributes.hash ?? "";
  db.prepare(
    "UPDATE visits SET title = ?, query_string = ?, hash_fragment = ? WHERE visit_id = ?",
  ).run(title, query, hash, page.visitId);
  return { ...page, title, query, hash };
}

function lower(
  document: unknown = DOCUMENT,
  siteIds: readonly string[] = [SITE_A],
  candidateRange: AnalyticsPageSessionLoweringInput["candidateRange"] = CANDIDATE_RANGE as never,
  readRange: AnalyticsPageSessionLoweringInput["readRange"] = READ_RANGE as never,
) {
  return lowerAnalyticsPagePathToSessionQuery({
    document,
    siteIds: siteIds as never,
    candidateRange: candidateRange as never,
    readRange: readRange as never,
    reportingTimeZone: "UTC" as never,
    capturedAtMs: 200 as never,
  });
}

interface MutablePlanForTest {
  readonly nodes: Array<Record<string, unknown>>;
  readonly slots: Array<Record<string, unknown>>;
  readonly outputs: Array<{
    readonly relation: number;
    readonly fields: Array<Record<string, unknown>>;
  }>;
}

function mutablePlan(plan: LogicalPlan): MutablePlanForTest {
  return structuredClone(plan) as unknown as MutablePlanForTest;
}

function asLogicalPlan(plan: MutablePlanForTest): LogicalPlan {
  return plan as unknown as LogicalPlan;
}

function reverseEvidenceLeftIntersections(input: LogicalPlan): {
  readonly plan: LogicalPlan;
  readonly reversed: number;
} {
  const plan = mutablePlan(input);
  const nodeAt = (id: unknown) => plan.nodes.find((node) => node.id === id);
  const setInputKind = (id: unknown): "candidate" | "evidence" | undefined => {
    const distinct = nodeAt(id);
    if (distinct?.kind !== "distinct") return undefined;
    const inputNode = nodeAt(distinct.input);
    if (
      inputNode?.kind === "source" &&
      inputNode.temporalDomain === "candidate"
    ) {
      return "candidate";
    }
    if (inputNode?.kind === "project") return "evidence";
    return undefined;
  };

  let reversed = 0;
  for (const node of plan.nodes) {
    if (
      node.kind !== "set-operation" ||
      node.operation !== "intersect" ||
      !Array.isArray(node.inputs) ||
      node.inputs.length !== 2
    ) {
      continue;
    }
    const [leftId, rightId] = node.inputs;
    if (
      setInputKind(leftId) !== "candidate" ||
      setInputKind(rightId) !== "evidence"
    ) {
      continue;
    }
    node.inputs = [rightId, leftId];
    const left = nodeAt(rightId);
    const right = nodeAt(leftId);
    const output = Array.isArray(node.output) ? node.output[0] : undefined;
    const outputSlot = plan.slots.find((slot) => slot.id === output);
    const lineage = outputSlot?.lineage as Record<string, unknown> | undefined;
    if (
      left &&
      right &&
      Array.isArray(left.output) &&
      Array.isArray(right.output) &&
      lineage?.kind === "derived" &&
      lineage.operation === "set:intersect"
    ) {
      lineage.inputs = [left.output[0], right.output[0]];
      reversed += 1;
    }
  }
  return { plan: asLogicalPlan(plan), reversed };
}

function countConditionLeaves(expression: unknown): number {
  if (!expression || typeof expression !== "object") return 0;
  const node = expression as Record<string, unknown>;
  if (node.kind === "condition") return 1;
  if (node.kind === "not") return countConditionLeaves(node.child);
  if (node.kind === "and" || node.kind === "or") {
    return Array.isArray(node.children)
      ? node.children.reduce<number>(
          (sum, child) => sum + countConditionLeaves(child),
          0,
        )
      : 0;
  }
  return 0;
}

function cteDefinitionCount(sql: string): number {
  return [
    ...sql.matchAll(/(?:\bWITH|,)\s*(?:"[^"]+"|[A-Za-z_]\w*)\s+AS\s*\(/giu),
  ].length;
}

function evaluateCandidateRestrictedSets(
  expression: unknown,
  dataset: {
    readonly pages: readonly FilterEvaluationEntity[];
    readonly events: readonly FilterEvaluationEntity[];
    readonly coverageRange: {
      readonly startMs: number;
      readonly endExclusiveMs: number;
    };
  },
  candidateIds: ReadonlySet<string>,
): ReadonlySet<string> {
  // With an explicit filterRange, Filter Evaluator enumerates Sessions from
  // the filter evidence. Session filtering defines NOT over the bounded
  // candidate set, so evaluate each leaf first and apply set algebra there.
  const evaluate = (input: unknown): Set<string> => {
    if (!input || typeof input !== "object") {
      throw new Error("Expected a normalized page.path/event.name expression.");
    }
    const node = input as Record<string, unknown>;
    if (node.kind === "condition") {
      const leafMatches = evaluateFilterDocument(
        filterDocument(node),
        dataset,
        {
          scope: "session",
          candidateRange: CANDIDATE_RANGE,
          filterRange: READ_RANGE,
          readRange: READ_RANGE,
          reportingTimeZone: "UTC",
          capturedAtMs: 200,
        },
      ).matchingScopeEntityIds;
      return new Set([...leafMatches].filter((id) => candidateIds.has(id)));
    }
    if (node.kind === "not") {
      const child = evaluate(node.child);
      return new Set([...candidateIds].filter((id) => !child.has(id)));
    }
    if (node.kind === "and" || node.kind === "or") {
      if (!Array.isArray(node.children)) {
        throw new Error("Expected Boolean child expressions.");
      }
      const children = node.children.map(evaluate);
      if (node.kind === "and") {
        return new Set(
          [...(children[0] ?? [])].filter((id) =>
            children.slice(1).every((child) => child.has(id)),
          ),
        );
      }
      return new Set(children.flatMap((child) => [...child]));
    }
    throw new Error(`Unsupported test expression '${String(node.kind)}'.`);
  };
  return evaluate(expression);
}

describe("Analytics native Page/Event primitive → Session D1 lowering", () => {
  it("compares complete entity identities in filters and rejects nullable identity equality", async () => {
    const db = createMigratedDatabase();
    try {
      const { siteA, siteB } = setupSites(db);
      addPage(db, siteA, "identity-a", "shared-session", 10, "/a");
      addPage(db, siteA, "identity-b", "", 11, "/b");
      addPage(db, siteB, "identity-other-site", "shared-session", 12, "/other");
      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };
      for (const operator of ["eq", "neq"] as const) {
        const builder = new LogicalPlanBuilder(context);
        const pages = builder.source("page", { temporalDomain: "read" });
        const filtered = builder.filter(
          pages,
          builder.compare(
            operator,
            builder.slot(pages, "entity"),
            builder.slot(pages, "entity"),
          ),
        );
        builder.output("identity", filtered, [
          { name: "page", slot: "entity" },
        ]);
        const plan = builder.finish();
        const lowerer = new AnalyticsLogicalToDbLowerer(plan, {
          siteId: SITE_A,
          time: plan.context.time,
        });
        const lowered = lowerer.lower(plan.outputs[0]!);
        const query = compileD1Query(
          lowerer.projectOutput(lowered, [
            {
              name: "siteId",
              slot: plan.outputs[0]!.fields[0]!.slot,
              component: 0,
            },
            {
              name: "visitId",
              slot: plan.outputs[0]!.fields[0]!.slot,
              component: 1,
            },
          ]),
        );
        const rows = (
          await createD1DatabaseClient(createSqliteD1Database(db)).all(query)
        ).results;
        expect(rows).toEqual(
          operator === "eq"
            ? [
                { siteId: siteA.key, visitId: "identity-a" },
                { siteId: siteA.key, visitId: "identity-b" },
              ]
            : [],
        );
      }
      const builder = new LogicalPlanBuilder(context);
      const pages = builder.source("page", {
        temporalDomain: "read",
        relationships: ["page.session"],
      });
      const session = builder.slot(pages, "relationship:page.session");
      const filtered = builder.filter(
        pages,
        builder.compare("eq", session, session),
      );
      builder.output("nullableIdentity", filtered, [
        { name: "page", slot: "entity" },
      ]);
      const plan = builder.finish();
      expect(() =>
        new AnalyticsLogicalToDbLowerer(plan, {
          siteId: SITE_A,
          time: plan.context.time,
        }).lower(plan.outputs[0]!),
      ).toThrow(/Only matching non-null composite entity keys are comparable/u);
    } finally {
      db.close();
    }
  });

  it("rejects sorted and limited logical outputs before emitting SQL", () => {
    for (const kind of ["sort", "limit"] as const) {
      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };
      const builder = new LogicalPlanBuilder(context);
      const pages = builder.source("page", {
        temporalDomain: "read",
        attributes: ["page.path"],
      });
      const output =
        kind === "sort"
          ? builder.sort(pages, [
              { slot: "attribute:page.path", direction: "asc", nulls: "last" },
            ])
          : builder.limit(pages, 1);
      builder.output("unsupported", output, [{ name: "page", slot: "entity" }]);
      const plan = builder.finish();
      expect(() =>
        new AnalyticsLogicalToDbLowerer(plan, {
          siteId: SITE_A,
          time: plan.context.time,
        }).lower(plan.outputs[0]!),
      ).toThrow(`Logical ${kind} is outside the current D1 capability set.`);
    }
  });

  it("rejects inconsistent slot metadata and malformed predicates at the DB lowering boundary", () => {
    const context = {
      subject: createSemanticSubjectDomain({
        origin: "site",
        siteIds: [SITE_A as never],
      }),
      time: createSemanticTemporalDomains({
        candidate: CANDIDATE_RANGE as never,
        read: { kind: "bounded", range: READ_RANGE as never },
        reportingTimeZone: "UTC" as never,
        capturedAtMs: 200 as never,
      }),
      scope: resolveAnalyticsScope("session"),
    };
    const builder = new LogicalPlanBuilder(context);
    const pages = builder.source("page", {
      temporalDomain: "read",
      attributes: ["page.path"],
    });
    const path = builder.slot(pages, "attribute:page.path");
    const filtered = builder.filter(
      pages,
      builder.compare(
        "eq",
        path,
        builder.literal("/a", { kind: "scalar", scalar: "string" }),
      ),
    );
    const projected = builder.project(filtered, {
      path: builder.slot(filtered, "attribute:page.path"),
      page: builder.slot(filtered, "entity"),
    });
    builder.output("boundary", projected, [
      { name: "path", slot: "path" },
      { name: "page", slot: "page" },
    ]);
    const base = builder.finish();
    const sourcePath = pages.slots["attribute:page.path"]!;
    const sourceEntity = pages.slots.entity!;
    const outputPath = projected.slots.path!;
    const outputEntity = projected.slots.page!;
    const text = {
      kind: "literal",
      value: "constant",
      valueType: { kind: "scalar", scalar: "string" },
    };
    const slot = (id: unknown) => ({ kind: "slot", slot: id });
    const cases: Array<{
      change: (plan: MutablePlanForTest) => void;
      reason: RegExp;
    }> = [
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate = {
            kind: "set-membership",
            input: {
              kind: "literal",
              value: 1,
              valueType: { kind: "scalar", scalar: "number" },
            },
            values: [],
            negated: false,
            stringNormalization: "trim",
          };
        },
        reason: /Trim normalization is supported only for string values/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate =
            slot(999_999);
        },
        reason: /is not visible in this relation/u,
      },
      {
        change: (plan) => {
          const source = plan.nodes.find((node) => node.kind === "source")!;
          source.values = (source.values as Array<{ slot: unknown }>).map(
            (item) =>
              item.slot === sourcePath
                ? { kind: "occurrence-time", slot: sourcePath }
                : item,
          );
        },
        reason:
          /Source value lineage for page differs from its declared binding/u,
      },
      {
        change: (plan) => {
          const source = plan.nodes.find((node) => node.kind === "source")!;
          source.values = (source.values as Array<{ slot: unknown }>).map(
            (item) =>
              item.slot === sourcePath
                ? {
                    kind: "attribute",
                    slot: sourcePath,
                    attribute: "event.name",
                  }
                : item,
          );
        },
        reason: /A Page source cannot bind Event fields/u,
      },
      {
        change: (plan) => {
          plan.slots.find((item) => item.id === sourcePath)!.type = {
            kind: "entity",
            entity: "page",
          };
        },
        reason: /A source attribute cannot bind an entity slot/u,
      },
      {
        change: (plan) => {
          plan.slots.find((item) => item.id === sourceEntity)!.nullable = true;
        },
        reason: /differs from its registered Logical metadata/u,
      },
      {
        change: (plan) => {
          const source = plan.nodes.find((node) => node.kind === "source")!;
          source.values = (source.values as Array<{ slot: unknown }>).filter(
            (item) => item.slot !== sourcePath,
          );
        },
        reason: /The source does not bind slot/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate = text;
        },
        reason: /A relational predicate must lower to an integer expression/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate =
            slot(sourceEntity);
        },
        reason: /requires a scalar Logical value/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate = {
            kind: "comparison",
            operator: "eq",
            left: slot(sourceEntity),
            right: text,
          };
        },
        reason: /Entity comparison requires two entity identities/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate = {
            kind: "comparison",
            operator: "eq",
            left: slot(sourceEntity),
            right: slot(sourceEntity),
            stringNormalization: "trim",
          };
        },
        reason: /Entity comparisons do not use string normalization/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate = {
            kind: "comparison",
            operator: "gt",
            left: slot(sourceEntity),
            right: slot(sourceEntity),
          };
        },
        reason: /Entity identities support equality only/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate = {
            kind: "set-membership",
            input: slot(sourcePath),
            values: [text],
            negated: false,
            stringNormalization: "trim-case-fold",
          };
        },
        reason: /does not support case-fold normalization/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate = {
            kind: "set-membership",
            input: slot(sourcePath),
            values: [slot(sourcePath)],
            negated: false,
          };
        },
        reason: /Membership values must be literals/u,
      },
      {
        change: (plan) => {
          plan.nodes.find((node) => node.kind === "filter")!.predicate = {
            kind: "comparison",
            operator: "eq",
            left: { kind: "coalesce", values: [] },
            right: text,
          };
        },
        reason: /COALESCE requires at least one value/u,
      },
      {
        change: (plan) => {
          const projections = plan.nodes.find(
            (node) => node.kind === "project",
          )!.projections as Array<{ slot: unknown; expression: unknown }>;
          projections.find((item) => item.slot === outputPath)!.expression =
            text;
          plan.slots.find((item) => item.id === outputPath)!.type = {
            kind: "entity",
            entity: "page",
          };
        },
        reason: /An entity slot cannot be mapped from a scalar expression/u,
      },
      {
        change: (plan) => {
          const projections = plan.nodes.find(
            (node) => node.kind === "project",
          )!.projections as Array<{ slot: unknown; expression: unknown }>;
          projections.find((item) => item.slot === outputPath)!.expression = {
            ...text,
            value: null,
          };
          plan.slots.find((item) => item.id === outputPath)!.nullable = false;
        },
        reason: /lowered scalar can be NULL but the Logical slot cannot/u,
      },
      {
        change: (plan) => {
          plan.slots.find((item) => item.id === outputEntity)!.type = {
            kind: "entity",
            entity: "event",
          };
        },
        reason: /lowered entity key does not match its Logical slot/u,
      },
    ];
    for (const { change, reason } of cases) {
      const changed = mutablePlan(base);
      change(changed);
      const plan = asLogicalPlan(changed);
      expect(() =>
        // Deliberately bypass the validation brand to exercise defensive
        // adapter checks against corrupted plans; production callers validate.
        new AnalyticsLogicalToDbLowerer(plan as typeof base, {
          siteId: SITE_A,
          time: plan.context.time,
        }).lower(plan.outputs[0]!),
      ).toThrow(reason);
    }
  });

  it("preserves NULL, membership, coalesce, and entity-presence semantics in Project", async () => {
    const db = createMigratedDatabase();
    try {
      const { siteA } = setupSites(db);
      const first = withPageAttributes(
        db,
        addPage(db, siteA, "expression-a", "s-a", 10, "/a"),
        { title: "A", query: "q-a", hash: "#a" },
      );
      const emptySession = withPageAttributes(
        db,
        addPage(db, siteA, "expression-empty-session", "", 11, "/b"),
        { title: "B", query: "q-b", hash: "#b" },
      );
      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };
      const builder = new LogicalPlanBuilder(context);
      const pages = builder.source("page", {
        temporalDomain: "read",
        relationships: ["page.session"],
        attributes: ["page.path", "page.title", "page.query", "page.hash"],
      });
      const path = builder.slot(pages, "attribute:page.path");
      const session = builder.slot(pages, "relationship:page.session");
      const title = builder.slot(pages, "attribute:page.title");
      const text = (value: string | null) =>
        builder.literal(value, { kind: "scalar", scalar: "string" });
      const nullComparison = builder.compare("eq", path, text(null));
      const pathMembership = builder.in(path, [text(" /a ")], true, "trim");
      const nullableMembership = builder.in(path, [text(null), text("/a")]);
      const comparisons = {
        eq: builder.compare("eq", path, text("/a")),
        neq: builder.compare("neq", path, text("/a")),
        gt: builder.compare("gt", path, text("/a")),
        gte: builder.compare("gte", path, text("/a")),
        lt: builder.compare("lt", path, text("/a")),
        lte: builder.compare("lte", path, text("/a")),
      };
      const projected = builder.project(pages, {
        path,
        title,
        query: builder.slot(pages, "attribute:page.query"),
        hash: builder.slot(pages, "attribute:page.hash"),
        trimmedColumnComparison: builder.compare("eq", path, title, "trim"),
        nullComparison,
        negatedNullComparison: builder.not(nullComparison),
        pathMembership,
        nullableMembership,
        emptyMembership: builder.in(path, []),
        emptyNotMembership: builder.in(path, [], true),
        nullPath: builder.isNull(path),
        nullLiteral: builder.isNull(text(null)),
        ...comparisons,
        fallback: builder.coalesce(text(null), text(null), text("fallback")),
        emptySession: builder.isNull(session),
        nonEmptySession: builder.isNull(session, true),
      });
      builder.output("expressions", projected, [
        { name: "path", slot: "path" },
        { name: "title", slot: "title" },
        { name: "query", slot: "query" },
        { name: "hash", slot: "hash" },
        { name: "trimmedColumnComparison", slot: "trimmedColumnComparison" },
        { name: "nullComparison", slot: "nullComparison" },
        { name: "negatedNullComparison", slot: "negatedNullComparison" },
        { name: "pathMembership", slot: "pathMembership" },
        { name: "nullableMembership", slot: "nullableMembership" },
        { name: "emptyMembership", slot: "emptyMembership" },
        { name: "emptyNotMembership", slot: "emptyNotMembership" },
        { name: "nullPath", slot: "nullPath" },
        { name: "nullLiteral", slot: "nullLiteral" },
        ...Object.keys(comparisons).map((name) => ({ name, slot: name })),
        { name: "fallback", slot: "fallback" },
        { name: "emptySession", slot: "emptySession" },
        { name: "nonEmptySession", slot: "nonEmptySession" },
      ]);
      const plan = builder.finish();
      const lowerer = new AnalyticsLogicalToDbLowerer(plan, {
        siteId: SITE_A,
        time: plan.context.time,
      });
      const lowered = lowerer.lower(plan.outputs[0]!);
      const query = compileD1Query(
        lowerer.projectOutput(
          lowered,
          plan.outputs[0]!.fields.map(({ name, slot }) => ({ name, slot })),
        ),
      );
      const rows = (
        await createD1DatabaseClient(createSqliteD1Database(db)).all(query)
      ).results as Array<{
        readonly path: string;
        readonly title: string;
        readonly query: string;
        readonly hash: string;
        readonly trimmedColumnComparison: number;
        readonly nullComparison: number | null;
        readonly negatedNullComparison: number | null;
        readonly pathMembership: number | null;
        readonly nullableMembership: number | null;
        readonly emptyMembership: number;
        readonly emptyNotMembership: number;
        readonly nullPath: number;
        readonly nullLiteral: number;
        readonly eq: number;
        readonly neq: number;
        readonly gt: number;
        readonly gte: number;
        readonly lt: number;
        readonly lte: number;
        readonly fallback: string | null;
        readonly emptySession: number;
        readonly nonEmptySession: number;
      }>;
      rows.sort((left, right) => left.path.localeCompare(right.path));
      expect(rows).toEqual([
        {
          path: "/a",
          title: first.title,
          query: first.query,
          hash: first.hash,
          trimmedColumnComparison: 0,
          nullComparison: null,
          negatedNullComparison: null,
          pathMembership: 0,
          nullableMembership: 1,
          emptyMembership: 0,
          emptyNotMembership: 1,
          nullPath: 0,
          nullLiteral: 1,
          eq: 1,
          neq: 0,
          gt: 0,
          gte: 1,
          lt: 0,
          lte: 1,
          fallback: "fallback",
          emptySession: 0,
          nonEmptySession: 1,
        },
        {
          path: "/b",
          title: emptySession.title,
          query: emptySession.query,
          hash: emptySession.hash,
          trimmedColumnComparison: 0,
          nullComparison: null,
          negatedNullComparison: null,
          pathMembership: 1,
          nullableMembership: null,
          emptyMembership: 0,
          emptyNotMembership: 1,
          nullPath: 0,
          nullLiteral: 1,
          eq: 0,
          neq: 1,
          gt: 1,
          gte: 1,
          lt: 0,
          lte: 0,
          fallback: "fallback",
          emptySession: 1,
          nonEmptySession: 0,
        },
      ]);
      const pathSlot = plan.outputs[0]!.fields[0]!.slot;
      expect(() =>
        lowerer.projectOutput(lowered, [
          { name: "duplicate", slot: pathSlot },
          { name: "duplicate", slot: pathSlot },
        ]),
      ).toThrow(/Output column "duplicate" is duplicated/u);
      expect(() =>
        lowerer.projectOutput(lowered, [
          { name: "scalarComponent", slot: pathSlot, component: 0 },
        ]),
      ).toThrow(/has no key component/u);

      const caseBuilder = new LogicalPlanBuilder(context);
      const casePages = caseBuilder.source("page", {
        temporalDomain: "read",
        attributes: ["page.path"],
      });
      const caseProjection = caseBuilder.project(casePages, {
        label: caseBuilder.caseWhen(
          [
            {
              when: caseBuilder.compare(
                "eq",
                caseBuilder.slot(casePages, "attribute:page.path"),
                caseBuilder.literal("/a", {
                  kind: "scalar",
                  scalar: "string",
                }),
              ),
              then: caseBuilder.literal("A", {
                kind: "scalar",
                scalar: "string",
              }),
            },
          ],
          caseBuilder.literal("other", {
            kind: "scalar",
            scalar: "string",
          }),
        ),
      });
      caseBuilder.output("case", caseProjection, [
        { name: "label", slot: "label" },
      ]);
      const casePlan = caseBuilder.finish();
      expect(() =>
        new AnalyticsLogicalToDbLowerer(casePlan, {
          siteId: SITE_A,
          time: casePlan.context.time,
        }).lower(casePlan.outputs[0]!),
      ).toThrow(
        /Expression kind case is outside the current D1 capability set/u,
      );
    } finally {
      db.close();
    }
  });

  it("keeps candidate Observation identity bags and never bounds an AntiJoin by its right side", async () => {
    const db = createMigratedDatabase();
    try {
      const { siteA } = setupSites(db);
      const pageA = addPage(
        db,
        siteA,
        "candidate-page-a",
        "s-shared",
        110,
        "/a",
      );
      addPage(db, siteA, "candidate-page-b", "s-shared", 120, "/b");
      insertEvent(db, {
        eventId: "candidate-event",
        site: siteA,
        visit: pageA,
        occurredAt: 130,
      });
      addPage(db, siteA, "candidate-empty-session", "", 140, "/empty");
      addPage(db, siteA, "historical-page", "s-historical", 10, "/old");
      addPage(db, siteA, "current-page", "s-current", 110, "/current");

      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };

      const observationBuilder = new LogicalPlanBuilder(context);
      const observations = observationBuilder.source("observation", {
        temporalDomain: "candidate",
        relationships: ["observation.session"],
      });
      const projectedObservations = observationBuilder.project(observations, {
        observation: observationBuilder.slot(observations, "entity"),
        session: observationBuilder.slot(
          observations,
          "relationship:observation.session",
        ),
      });
      observationBuilder.output("observations", projectedObservations, [
        { name: "observation", slot: "observation" },
        { name: "session", slot: "session" },
      ]);
      const observationPlan = observationBuilder.finish();
      const observationLowerer = new AnalyticsLogicalToDbLowerer(
        observationPlan,
        { siteId: SITE_A, time: observationPlan.context.time },
      );
      const observationOutput = observationPlan.outputs[0]!;
      const loweredObservations = observationLowerer.lower(observationOutput);
      expect(() =>
        observationLowerer.projectOutput(loweredObservations, [
          {
            name: "invalidObservationKey",
            slot: observationOutput.fields[0]!.slot,
            component: 3,
          },
        ]),
      ).toThrow(/requires a valid key component/u);
      const observationQuery = compileD1Query(
        observationLowerer.projectOutput(loweredObservations, [
          {
            name: "kind",
            slot: observationOutput.fields[0]!.slot,
            component: 1,
          },
          {
            name: "activityId",
            slot: observationOutput.fields[0]!.slot,
            component: 2,
          },
          {
            name: "sessionId",
            slot: observationOutput.fields[1]!.slot,
            component: 1,
          },
        ]),
      );
      const activityRows = (
        await createD1DatabaseClient(createSqliteD1Database(db)).all(
          observationQuery,
        )
      ).results as Array<{
        readonly kind: string;
        readonly activityId: string;
        readonly sessionId: string;
      }>;
      activityRows.sort((left, right) =>
        left.activityId.localeCompare(right.activityId),
      );
      expect(activityRows).toEqual([
        { kind: "page", activityId: "candidate-empty-session", sessionId: "" },
        { kind: "event", activityId: "candidate-event", sessionId: "s-shared" },
        { kind: "page", activityId: "candidate-page-a", sessionId: "s-shared" },
        { kind: "page", activityId: "candidate-page-b", sessionId: "s-shared" },
        { kind: "page", activityId: "current-page", sessionId: "s-current" },
      ]);
      expect(observationLowerer.candidateActivity(observations.id)).toBe(
        "observation",
      );

      const antiBuilder = new LogicalPlanBuilder(context);
      const historicalPages = antiBuilder.source("page", {
        temporalDomain: "read",
        relationships: ["page.session"],
      });
      const candidatePages = antiBuilder.source("page", {
        temporalDomain: "candidate",
        relationships: ["page.session"],
      });
      const candidateSessions = antiBuilder.distinctEntity(
        candidatePages,
        "relationship:page.session",
        "session",
      );
      const historicalOnly = antiBuilder.antiJoin(
        historicalPages,
        candidateSessions,
        [{ left: "relationship:page.session", right: "session" }],
      );
      antiBuilder.output("historicalOnly", historicalOnly, [
        { name: "session", slot: "relationship:page.session" },
      ]);
      const antiPlan = antiBuilder.finish();
      const antiLowerer = new AnalyticsLogicalToDbLowerer(antiPlan, {
        siteId: SITE_A,
        time: antiPlan.context.time,
      });
      const antiOutput = antiPlan.outputs[0]!;
      const loweredAnti = antiLowerer.lower(antiOutput);
      expect(
        antiLowerer.isCandidateBoundedSlot(
          historicalOnly.id,
          historicalOnly.slots["relationship:page.session"]!,
        ),
      ).toBe(false);
      expect(
        antiLowerer.candidateActivitySessionRelation(historicalOnly.id),
      ).toBeUndefined();
      expect(
        antiLowerer.isCandidateActivitySessionRestricted(historicalOnly.id),
      ).toBe(false);
      const antiQuery = compileD1Query(
        antiLowerer.projectOutput(loweredAnti, [
          { name: "sessionId", slot: antiOutput.fields[0]!.slot, component: 1 },
        ]),
      );
      expect(
        (
          await createD1DatabaseClient(createSqliteD1Database(db)).all(
            antiQuery,
          )
        ).results,
      ).toEqual([{ sessionId: "s-historical" }]);

      const membershipBuilder = new LogicalPlanBuilder(context);
      const membershipLeft = membershipBuilder.source("page", {
        temporalDomain: "candidate",
        relationships: ["page.session"],
        attributes: ["page.path"],
      });
      const membershipRight = membershipBuilder.source("page", {
        temporalDomain: "candidate",
        relationships: ["page.session"],
      });
      const matchedPages = membershipBuilder.semiJoin(
        membershipLeft,
        membershipRight,
        [
          {
            left: "relationship:page.session",
            right: "relationship:page.session",
          },
        ],
      );
      membershipBuilder.output("matchedPages", matchedPages, [
        { name: "path", slot: "attribute:page.path" },
        { name: "session", slot: "relationship:page.session" },
      ]);
      const membershipPlan = membershipBuilder.finish();
      const membershipLowerer = new AnalyticsLogicalToDbLowerer(
        membershipPlan,
        { siteId: SITE_A, time: membershipPlan.context.time },
      );
      const membershipOutput = membershipPlan.outputs[0]!;
      const membershipQuery = compileD1Query(
        membershipLowerer.projectOutput(
          membershipLowerer.lower(membershipOutput),
          [
            { name: "path", slot: membershipOutput.fields[0]!.slot },
            {
              name: "sessionId",
              slot: membershipOutput.fields[1]!.slot,
              component: 1,
            },
          ],
        ),
      );
      const matchingRows = (
        await createD1DatabaseClient(createSqliteD1Database(db)).all(
          membershipQuery,
        )
      ).results as Array<{ readonly path: string; readonly sessionId: string }>;
      expect(
        membershipLowerer.isCandidateBoundedSlot(
          matchedPages.id,
          membershipOutput.fields[1]!.slot,
        ),
      ).toBe(true);
      expect(
        membershipLowerer.candidateActivitySessionRelation(matchedPages.id),
      ).toBe(membershipRight.id);
      expect(
        membershipLowerer.isCandidateActivitySessionRestricted(matchedPages.id),
      ).toBe(true);
      matchingRows.sort((left, right) =>
        String(left.path).localeCompare(String(right.path)),
      );
      expect(matchingRows).toEqual([
        { path: "/a", sessionId: "s-shared" },
        { path: "/b", sessionId: "s-shared" },
        { path: "/current", sessionId: "s-current" },
      ]);

      const scalarMembershipBuilder = new LogicalPlanBuilder(context);
      const scalarLeft = scalarMembershipBuilder.source("page", {
        temporalDomain: "candidate",
        attributes: ["page.path"],
      });
      const scalarRight = scalarMembershipBuilder.source("page", {
        temporalDomain: "candidate",
        attributes: ["page.path"],
      });
      const matchingPaths = scalarMembershipBuilder.semiJoin(
        scalarLeft,
        scalarRight,
        [{ left: "attribute:page.path", right: "attribute:page.path" }],
      );
      scalarMembershipBuilder.output("matchingPaths", matchingPaths, [
        { name: "path", slot: "attribute:page.path" },
      ]);
      const scalarMembershipPlan = scalarMembershipBuilder.finish();
      const scalarMembershipLowerer = new AnalyticsLogicalToDbLowerer(
        scalarMembershipPlan,
        { siteId: SITE_A, time: scalarMembershipPlan.context.time },
      );
      const scalarMembershipOutput = scalarMembershipPlan.outputs[0]!;
      const scalarMembershipQuery = compileD1Query(
        scalarMembershipLowerer.projectOutput(
          scalarMembershipLowerer.lower(scalarMembershipOutput),
          [{ name: "path", slot: scalarMembershipOutput.fields[0]!.slot }],
        ),
      );
      const matchedPaths = (
        await createD1DatabaseClient(createSqliteD1Database(db)).all(
          scalarMembershipQuery,
        )
      ).results as Array<{ readonly path: string }>;
      matchedPaths.sort((left, right) => left.path.localeCompare(right.path));
      expect(matchedPaths).toEqual([
        { path: "/a" },
        { path: "/b" },
        { path: "/current" },
        { path: "/empty" },
      ]);
    } finally {
      db.close();
    }
  });

  it("lowers registered Page and Event Observation carriers and proves identity through AntiJoin", async () => {
    const db = createMigratedDatabase();
    try {
      const { siteA } = setupSites(db);
      const pageOwner = addPage(
        db,
        siteA,
        "observation-carrier-page",
        "s-page",
        10,
        "/carrier-page",
      );
      const oldOwner = addPage(
        db,
        siteA,
        "observation-carrier-old-owner",
        "s-old",
        20,
        "/old-owner",
      );
      const newOwner = addPage(
        db,
        siteA,
        "observation-carrier-new-owner",
        "s-new",
        110,
        "/new-owner",
      );
      insertEvent(db, {
        eventId: "observation-carrier-event",
        site: siteA,
        visit: pageOwner,
        occurredAt: 30,
      });
      insertEvent(db, {
        eventId: "observation-carrier-old-event",
        site: siteA,
        visit: oldOwner,
        occurredAt: 40,
      });
      insertEvent(db, {
        eventId: "observation-carrier-new-event",
        site: siteA,
        visit: newOwner,
        occurredAt: 120,
      });
      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };

      const pageBuilder = new LogicalPlanBuilder(context);
      const pageObservation = pageBuilder.source("observation", {
        temporalDomain: "read",
        relationships: ["observation.session"],
        attributes: ["page.path"],
      });
      pageBuilder.output("pageObservation", pageObservation, [
        { name: "observation", slot: "entity" },
        { name: "path", slot: "attribute:page.path" },
        { name: "session", slot: "relationship:observation.session" },
      ]);
      const pagePlan = pageBuilder.finish();
      const pageLowerer = new AnalyticsLogicalToDbLowerer(pagePlan, {
        siteId: SITE_A,
        time: pagePlan.context.time,
      });
      const pageOutput = pagePlan.outputs[0]!;
      const pageQuery = compileD1Query(
        pageLowerer.projectOutput(pageLowerer.lower(pageOutput), [
          {
            name: "activityId",
            slot: pageOutput.fields[0]!.slot,
            component: 2,
          },
          { name: "path", slot: pageOutput.fields[1]!.slot },
          {
            name: "sessionId",
            slot: pageOutput.fields[2]!.slot,
            component: 1,
          },
        ]),
      );
      expect(
        (
          await createD1DatabaseClient(createSqliteD1Database(db)).all(
            pageQuery,
          )
        ).results,
      ).toEqual([
        {
          activityId: "observation-carrier-page",
          path: "/carrier-page",
          sessionId: "s-page",
        },
        {
          activityId: "observation-carrier-old-owner",
          path: "/old-owner",
          sessionId: "s-old",
        },
      ]);

      const eventBuilder = new LogicalPlanBuilder(context);
      const eventObservation = eventBuilder.source("observation", {
        temporalDomain: "read",
        relationships: ["observation.session"],
        attributes: ["event.name"],
      });
      eventBuilder.output("eventObservation", eventObservation, [
        { name: "observation", slot: "entity" },
        { name: "name", slot: "attribute:event.name" },
        { name: "session", slot: "relationship:observation.session" },
      ]);
      const eventPlan = eventBuilder.finish();
      const eventLowerer = new AnalyticsLogicalToDbLowerer(eventPlan, {
        siteId: SITE_A,
        time: eventPlan.context.time,
      });
      const eventOutput = eventPlan.outputs[0]!;
      const eventQuery = compileD1Query(
        eventLowerer.projectOutput(eventLowerer.lower(eventOutput), [
          {
            name: "activityId",
            slot: eventOutput.fields[0]!.slot,
            component: 2,
          },
          { name: "name", slot: eventOutput.fields[1]!.slot },
          {
            name: "sessionId",
            slot: eventOutput.fields[2]!.slot,
            component: 1,
          },
        ]),
      );
      expect(
        (
          await createD1DatabaseClient(createSqliteD1Database(db)).all(
            eventQuery,
          )
        ).results,
      ).toEqual([
        {
          activityId: "observation-carrier-event",
          name: "activity",
          sessionId: "s-page",
        },
        {
          activityId: "observation-carrier-old-event",
          name: "activity",
          sessionId: "s-old",
        },
      ]);

      const forwardingBuilder = new LogicalPlanBuilder(context);
      const forwardingEvents = forwardingBuilder.source("event", {
        temporalDomain: "read",
        relationships: ["event.observation"],
      });
      const forwardingObservations = forwardingBuilder.distinctEntity(
        forwardingEvents,
        "relationship:event.observation",
        "observation",
      );
      const forwardedLookup = forwardingBuilder.relationshipLookup(
        forwardingObservations,
        "observation.session",
      );
      forwardingBuilder.output("forwarded", forwardedLookup, [
        { name: "observation", slot: "observation" },
      ]);
      const forwardingPlan = forwardingBuilder.finish();
      const forwardingLowerer = new AnalyticsLogicalToDbLowerer(
        forwardingPlan,
        { siteId: SITE_A, time: forwardingPlan.context.time },
      );
      const forwardingOutput = forwardingPlan.outputs[0]!;
      const forwardingQuery = compileD1Query(
        forwardingLowerer.projectOutput(
          forwardingLowerer.lower(forwardingOutput),
          [
            {
              name: "eventId",
              slot: forwardingOutput.fields[0]!.slot,
              component: 2,
            },
          ],
        ),
      );
      const forwardedRows = (
        await createD1DatabaseClient(createSqliteD1Database(db)).all(
          forwardingQuery,
        )
      ).results as Array<{ readonly eventId: string }>;
      expect(forwardedRows.map((row) => row.eventId).sort()).toEqual([
        "observation-carrier-event",
        "observation-carrier-old-event",
      ]);

      const identityBuilder = new LogicalPlanBuilder(context);
      const historicalEvents = identityBuilder.source("event", {
        temporalDomain: "read",
        relationships: ["event.observation"],
      });
      const historicalObservations = identityBuilder.distinctEntity(
        historicalEvents,
        "relationship:event.observation",
        "observation",
      );
      const candidateEvents = identityBuilder.source("event", {
        temporalDomain: "candidate",
        relationships: ["event.observation"],
      });
      const candidateObservations = identityBuilder.distinctEntity(
        candidateEvents,
        "relationship:event.observation",
        "observation",
      );
      const remainingObservations = identityBuilder.antiJoin(
        historicalObservations,
        candidateObservations,
        [{ left: "observation", right: "observation" }],
      );
      const lookedUp = identityBuilder.relationshipLookup(
        remainingObservations,
        "observation.session",
      );
      identityBuilder.output("remaining", lookedUp, [
        { name: "observation", slot: "observation" },
        { name: "session", slot: "relationship:observation.session" },
      ]);
      const identityPlan = identityBuilder.finish();
      const identityLowerer = new AnalyticsLogicalToDbLowerer(identityPlan, {
        siteId: SITE_A,
        time: identityPlan.context.time,
      });
      const identityOutput = identityPlan.outputs[0]!;
      const identityQuery = compileD1Query(
        identityLowerer.projectOutput(identityLowerer.lower(identityOutput), [
          {
            name: "eventId",
            slot: identityOutput.fields[0]!.slot,
            component: 2,
          },
          {
            name: "sessionId",
            slot: identityOutput.fields[1]!.slot,
            component: 1,
          },
        ]),
      );
      expect(
        (
          await createD1DatabaseClient(createSqliteD1Database(db)).all(
            identityQuery,
          )
        ).results,
      ).toEqual([
        { eventId: "observation-carrier-event", sessionId: "s-page" },
        { eventId: "observation-carrier-old-event", sessionId: "s-old" },
      ]);
    } finally {
      db.close();
    }
  });

  it("rejects nullable or scalar set inputs and refuses unbounded D1 source ranges", () => {
    const db = createMigratedDatabase();
    try {
      const { siteA } = setupSites(db);
      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };

      const nullableBuilder = new LogicalPlanBuilder(context);
      const nullablePages = nullableBuilder.source("page", {
        temporalDomain: "candidate",
        relationships: ["page.session"],
      });
      const nullableLeft = nullableBuilder.distinct(nullablePages, [
        { input: "relationship:page.session" },
      ]);
      const nullableRight = nullableBuilder.distinct(nullablePages, [
        { input: "relationship:page.session" },
      ]);
      const nullableUnion = nullableBuilder.setOperation("union", [
        nullableLeft,
        nullableRight,
      ]);
      nullableBuilder.output("nullableUnion", nullableUnion, [
        { name: "session", slot: "relationship:page.session" },
      ]);
      const nullablePlan = nullableBuilder.finish();
      expect(() =>
        new AnalyticsLogicalToDbLowerer(nullablePlan, {
          siteId: SITE_A,
          time: nullablePlan.context.time,
        }).lower(nullablePlan.outputs[0]!),
      ).toThrow(/Set operations require a non-null composite Session key/u);

      const scalarBuilder = new LogicalPlanBuilder(context);
      const scalarPages = scalarBuilder.source("page", {
        temporalDomain: "candidate",
      });
      const counts = [0, 1].map(() =>
        scalarBuilder.aggregate(scalarPages, {}, [
          { name: "rows", kind: "count-rows" },
        ]),
      );
      const scalarUnion = scalarBuilder.setOperation("union", counts);
      scalarBuilder.output("scalarUnion", scalarUnion, [
        { name: "rows", slot: "rows" },
      ]);
      const scalarPlan = scalarBuilder.finish();
      expect(() =>
        new AnalyticsLogicalToDbLowerer(scalarPlan, {
          siteId: SITE_A,
          time: scalarPlan.context.time,
        }).lower(scalarPlan.outputs[0]!),
      ).toThrow(/Set operations require a non-null composite Session key/u);

      const unboundedContext = {
        ...context,
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "retained-history" },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
      };
      const unboundedBuilder = new LogicalPlanBuilder(unboundedContext);
      const unboundedPages = unboundedBuilder.source("page", {
        temporalDomain: "read",
      });
      unboundedBuilder.output("unbounded", unboundedPages, [
        { name: "page", slot: "entity" },
      ]);
      const unboundedPlan = unboundedBuilder.finish();
      expect(() =>
        new AnalyticsLogicalToDbLowerer(unboundedPlan, {
          siteId: SITE_A,
          time: unboundedPlan.context.time,
        }).lower(unboundedPlan.outputs[0]!),
      ).toThrow(/not a safe bounded D1 range/u);

      const observationBuilder = new LogicalPlanBuilder(context);
      const historicalObservations = observationBuilder.source("observation", {
        temporalDomain: "read",
        relationships: ["observation.session"],
      });
      observationBuilder.output(
        "historicalObservations",
        historicalObservations,
        [{ name: "session", slot: "relationship:observation.session" }],
      );
      const observationPlan = observationBuilder.finish();
      expect(() =>
        new AnalyticsLogicalToDbLowerer(observationPlan, {
          siteId: SITE_A,
          time: observationPlan.context.time,
        }).lower(observationPlan.outputs[0]!),
      ).toThrow(
        /unqualified Observation source is supported only for the candidate Page\/Event union/u,
      );

      expect(siteA.id).toBe(SITE_A);
    } finally {
      db.close();
    }
  });

  it("lowers keyless scalar COUNT_ROWS joins and rejects keyed entity joins", async () => {
    const db = createMigratedDatabase();
    try {
      const { siteA } = setupSites(db);
      addPage(db, siteA, "scalar-join-a", "s-a", 110, "/a");
      addPage(db, siteA, "scalar-join-b", "s-b", 120, "/b");
      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };
      const builder = new LogicalPlanBuilder(context);
      const pages = builder.source("page", { temporalDomain: "candidate" });
      const counts = ["leftRows", "rightRows"].map((name) =>
        builder.aggregate(pages, {}, [{ name, kind: "count-rows" }]),
      );
      const joinedCounts = builder.join(counts[0]!, counts[1]!, []);
      builder.output("counts", joinedCounts, [
        { name: "leftRows", slot: "leftRows" },
        { name: "rightRows", slot: "right.rightRows" },
      ]);
      const plan = builder.finish();
      const lowerer = new AnalyticsLogicalToDbLowerer(plan, {
        siteId: SITE_A,
        time: plan.context.time,
      });
      const output = plan.outputs[0]!;
      const query = compileD1Query(
        lowerer.projectOutput(lowerer.lower(output), [
          { name: "leftRows", slot: output.fields[0]!.slot },
          { name: "rightRows", slot: output.fields[1]!.slot },
        ]),
      );
      expect(
        (await createD1DatabaseClient(createSqliteD1Database(db)).all(query))
          .results,
      ).toEqual([{ leftRows: 2, rightRows: 2 }]);

      const keyedBuilder = new LogicalPlanBuilder(context);
      const leftPages = keyedBuilder.source("page", {
        temporalDomain: "candidate",
      });
      const rightPages = keyedBuilder.source("page", {
        temporalDomain: "candidate",
      });
      const keyedJoin = keyedBuilder.join(leftPages, rightPages, [
        { left: "entity", right: "entity" },
      ]);
      keyedBuilder.output("keyedJoin", keyedJoin, [
        { name: "page", slot: "entity" },
      ]);
      const keyedPlan = keyedBuilder.finish();
      expect(() =>
        new AnalyticsLogicalToDbLowerer(keyedPlan, {
          siteId: SITE_A,
          time: keyedPlan.context.time,
        }).lower(keyedPlan.outputs[0]!),
      ).toThrow(/Only a keyless inner join of scalar relations is supported/u);
    } finally {
      db.close();
    }
  });

  it("rejects unsupported entity, payload, and mixed-activity Source contracts", () => {
    const context = {
      subject: createSemanticSubjectDomain({
        origin: "site",
        siteIds: [SITE_A as never],
      }),
      time: createSemanticTemporalDomains({
        candidate: CANDIDATE_RANGE as never,
        read: { kind: "bounded", range: READ_RANGE as never },
        reportingTimeZone: "UTC" as never,
        capturedAtMs: 200 as never,
      }),
      scope: resolveAnalyticsScope("session"),
    };

    const sessionBuilder = new LogicalPlanBuilder(context);
    const sessions = sessionBuilder.source("session");
    sessionBuilder.output("session", sessions, [
      { name: "session", slot: "entity" },
    ]);
    const sessionPlan = sessionBuilder.finish();
    expect(() =>
      new AnalyticsLogicalToDbLowerer(sessionPlan, {
        siteId: SITE_A,
        time: sessionPlan.context.time,
      }).lower(sessionPlan.outputs[0]!),
    ).toThrow(/supports Page, Event, and Observation carriers only/u);

    const payloadBuilder = new LogicalPlanBuilder(context);
    const payloadEvents = payloadBuilder.source("event", {
      temporalDomain: "read",
      attributes: ["event.payload"],
    });
    payloadBuilder.output("payload", payloadEvents, [
      { name: "payload", slot: "attribute:event.payload" },
    ]);
    const payloadPlan = payloadBuilder.finish();
    expect(() =>
      new AnalyticsLogicalToDbLowerer(payloadPlan, {
        siteId: SITE_A,
        time: payloadPlan.context.time,
      }).lower(payloadPlan.outputs[0]!),
    ).toThrow(
      /No registered D1 primitive storage mapping exists for event\.payload/u,
    );

    const mixedBuilder = new LogicalPlanBuilder(context);
    const mixedObservations = mixedBuilder.source("observation", {
      temporalDomain: "candidate",
      relationships: ["observation.session"],
      attributes: ["page.path", "event.name"],
    });
    mixedBuilder.output("mixed", mixedObservations, [
      { name: "pagePath", slot: "attribute:page.path" },
      { name: "eventName", slot: "attribute:event.name" },
    ]);
    const mixedPlan = mixedBuilder.finish();
    expect(() =>
      new AnalyticsLogicalToDbLowerer(mixedPlan, {
        siteId: SITE_A,
        time: mixedPlan.context.time,
      }).lower(mixedPlan.outputs[0]!),
    ).toThrow(
      /Mixed Page\/Event bindings do not define one native Observation carrier/u,
    );
  });

  it("preserves observation bag rows and declared Event carrier row domains through Project", async () => {
    const db = createMigratedDatabase();
    try {
      const { siteA, siteB } = setupSites(db);
      const ownerA = addPage(
        db,
        siteA,
        "project-owner-a",
        "s-shared",
        110,
        "/a",
      );
      addPage(db, siteA, "project-owner-b", "s-shared", 120, "/b");
      insertEvent(db, {
        eventId: "project-shared-event",
        site: siteA,
        visit: ownerA,
        occurredAt: 130,
      });

      // An Event referencing another site's name is rejected by the M3
      // composite owner foreign key, so cross-site dictionary rows cannot
      // exist; the page remains as a same-site row without events.
      addPage(
        db,
        siteA,
        "project-dictionary-owner",
        "s-dictionary",
        30,
        "/dictionary",
      );
      expect(() =>
        insertEvent(db, {
          eventId: "project-cross-site-name",
          site: siteA,
          visit: { visitId: "project-dictionary-owner" } as never,
          occurredAt: 30,
          eventNameId: siteB.eventNameId,
        }),
      ).toThrow(/FOREIGN KEY/);

      // The event is site A data whose FK points at a site B visit. Projecting
      // away observation.session must not remove the declared owner carrier
      // join and silently widen this source's row domain.
      const ownerB = addPage(
        db,
        siteB,
        "project-cross-site-owner",
        "s-owner-b",
        31,
        "/owner",
      );
      insertEvent(db, {
        eventId: "project-cross-site-owner-event",
        site: siteA,
        visit: ownerB,
        occurredAt: 31,
      });

      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };
      const lowerProjection = async (
        attributes: readonly string[],
        projectedSlot:
          "relationship:observation.session" | "attribute:event.name",
        outputComponent?: number,
      ) => {
        const builder = new LogicalPlanBuilder(context);
        const observations = builder.source("observation", {
          temporalDomain: attributes.length === 0 ? "candidate" : "read",
          relationships: ["observation.session"],
          attributes,
        });
        const projected = builder.project(observations, {
          value: builder.slot(observations, projectedSlot),
        });
        builder.output("projected", projected, [
          { name: "value", slot: "value" },
        ]);
        const plan = builder.finish();
        const lowerer = new AnalyticsLogicalToDbLowerer(plan, {
          siteId: SITE_A,
          time: plan.context.time,
        });
        const lowered = lowerer.lower(plan.outputs[0]!);
        const slot = plan.outputs[0]!.fields[0]!.slot;
        const relation = lowerer.projectOutput(lowered, [
          {
            name: "value",
            slot,
            ...(outputComponent === undefined
              ? {}
              : { component: outputComponent }),
          },
        ]);
        const result = await createD1DatabaseClient(
          createSqliteD1Database(db),
        ).all(compileD1Query(relation));
        return result.results;
      };

      const projectedSessions = (await lowerProjection(
        [],
        "relationship:observation.session",
        1,
      )) as Array<{ readonly value: string | null }>;
      expect(projectedSessions.map(({ value }) => value)).toEqual([
        "s-shared",
        "s-shared",
        "s-shared",
      ]);

      const projectedSessionAfterDeadName = await lowerProjection(
        ["event.name"],
        "relationship:observation.session",
        1,
      );
      expect(projectedSessionAfterDeadName).toEqual([]);

      const projectedNameAfterDeadOwner = await lowerProjection(
        ["event.name"],
        "attribute:event.name",
      );
      expect(projectedNameAfterDeadOwner).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps Event identity rows when the same-site Session owner is absent", async () => {
    const db = createMigratedDatabase();
    try {
      const { siteA, siteB } = setupSites(db);
      // This Page and Event deliberately share a local ID, while the Event
      // belongs to a different Page. Event identity lookup must use the
      // Observation kind instead of treating the shared ID as a Page key.
      addPage(db, siteA, "shared-page-event-id", "s-page-owner", 10, "/page");
      const eventOwner = addPage(
        db,
        siteA,
        "event-owner",
        "s-event-owner",
        11,
        "/event-owner",
      );
      const emptyOwner = addPage(
        db,
        siteA,
        "empty-owner",
        "",
        12,
        "/empty-owner",
      );
      // visits.session_id is NOT NULL in the persisted schema, so exercise
      // the absent/null key through the cross-site owner below and use an
      // empty same-site Session ID for the stored-but-not-present case.
      const crossSiteOwner = addPage(
        db,
        siteB,
        "cross-site-owner",
        "s-cross-site",
        14,
        "/cross-site-owner",
      );
      for (const row of [
        {
          eventId: "shared-page-event-id",
          visit: eventOwner,
          occurredAt: 20,
        },
        { eventId: "second-event", visit: eventOwner, occurredAt: 21 },
        { eventId: "empty-event", visit: emptyOwner, occurredAt: 22 },
        {
          eventId: "cross-site-event",
          visit: crossSiteOwner,
          occurredAt: 23,
        },
      ]) {
        insertEvent(db, { ...row, site: siteA });
      }

      const context = {
        subject: createSemanticSubjectDomain({
          origin: "site",
          siteIds: [SITE_A as never],
        }),
        time: createSemanticTemporalDomains({
          candidate: CANDIDATE_RANGE as never,
          read: { kind: "bounded", range: READ_RANGE as never },
          reportingTimeZone: "UTC" as never,
          capturedAtMs: 200 as never,
        }),
        scope: resolveAnalyticsScope("session"),
      };
      const buildPlan = (output: "lookup" | "count") => {
        const builder = new LogicalPlanBuilder(context);
        const events = builder.source("event", {
          temporalDomain: "read",
          relationships: ["event.observation"],
        });
        const observations = builder.distinctEntity(
          events,
          "relationship:event.observation",
          "observation",
        );
        const lookedUp = builder.relationshipLookup(
          observations,
          "observation.session",
        );
        if (output === "lookup") {
          const projected = builder.project(lookedUp, {
            observation: builder.slot(lookedUp, "observation"),
            session: builder.slot(lookedUp, "relationship:observation.session"),
          });
          builder.output("lookup", projected, [
            { name: "observation", slot: "observation" },
            { name: "session", slot: "session" },
          ]);
        } else {
          // Two Events share one Session. Projecting only that Session key
          // must retain both Observation rows for COUNT_ROWS.
          const sessionRows = builder.project(lookedUp, {
            session: builder.slot(lookedUp, "relationship:observation.session"),
          });
          const counted = builder.aggregate(sessionRows, {}, [
            { name: "rows", kind: "count-rows" },
          ]);
          builder.output("count", counted, [{ name: "rows", slot: "rows" }]);
        }
        return builder.finish();
      };
      const lookupPlan = buildPlan("lookup");
      const lookupLowerer = new AnalyticsLogicalToDbLowerer(lookupPlan, {
        siteId: SITE_A,
        time: lookupPlan.context.time,
      });
      const lookupOutput = lookupPlan.outputs[0]!;
      const loweredLookup = lookupLowerer.lower(lookupOutput);
      const observation = lookupLowerer.lowerSourceValue(
        loweredLookup,
        lookupOutput.fields.find((field) => field.name === "observation")!.slot,
        "test.observation",
      );
      const session = lookupLowerer.lowerSourceValue(
        loweredLookup,
        lookupOutput.fields.find((field) => field.name === "session")!.slot,
        "test.session",
      );
      if (observation.kind !== "entity" || session.kind !== "entity") {
        throw new Error("Expected Observation and Session entity outputs.");
      }
      const rows = await createD1DatabaseClient(createSqliteD1Database(db)).all(
        compileD1Query(
          project(loweredLookup.relation, {
            eventId: observation.keys[2]!,
            sessionSitePk: session.keys[0]!,
            sessionId: session.keys[1]!,
            present: session.present,
          }),
        ),
      );
      const actualRows = rows.results.map((row) => ({
        ...row,
        present: Number(row.present),
      })) as unknown as Array<{
        readonly eventId: string;
        readonly sessionSitePk: number | null;
        readonly sessionId: string | null;
        readonly present: number;
      }>;
      actualRows.sort((a, b) => a.eventId.localeCompare(b.eventId));
      const expectedByEvent: Record<
        string,
        {
          readonly sessionSitePk: number | null;
          readonly sessionId: string | null;
          readonly present: number;
        }
      > = {
        "shared-page-event-id": {
          sessionSitePk: siteA.key,
          sessionId: "s-event-owner",
          present: 1,
        },
        "second-event": {
          sessionSitePk: siteA.key,
          sessionId: "s-event-owner",
          present: 1,
        },
        "empty-event": {
          sessionSitePk: siteA.key,
          sessionId: "",
          present: 0,
        },
        "cross-site-event": {
          sessionSitePk: null,
          sessionId: null,
          present: 0,
        },
      };
      expect(actualRows).toHaveLength(4);
      for (const [eventId, expected] of Object.entries(expectedByEvent)) {
        expect(actualRows.filter((row) => row.eventId === eventId)).toEqual([
          { eventId, ...expected },
        ]);
      }

      const countPlan = buildPlan("count");
      const countLowerer = new AnalyticsLogicalToDbLowerer(countPlan, {
        siteId: SITE_A,
        time: countPlan.context.time,
      });
      const countOutput = countPlan.outputs[0]!;
      const loweredCount = countLowerer.lower(countOutput);
      const countQuery = compileD1Query(
        countLowerer.projectOutput(loweredCount, [
          { name: "rows", slot: countOutput.fields[0]!.slot },
        ]),
      );
      expect(
        (
          await createD1DatabaseClient(createSqliteD1Database(db)).all(
            countQuery,
          )
        ).results,
      ).toEqual([{ rows: 4 }]);
    } finally {
      db.close();
    }
  });

  it("keeps nullable SQL expression truth distinct inside native primitive lowering", async () => {
    const db = createMigratedDatabase();
    try {
      const { siteA } = setupSites(db);
      const visitNullability = db
        .prepare("PRAGMA table_info(visits)")
        .all() as Array<{ readonly name: string; readonly notnull: number }>;
      const eventNameNullability = db
        .prepare("PRAGMA table_info(event_names)")
        .all() as Array<{ readonly name: string; readonly notnull: number }>;
      for (const [column, schemaColumn] of [
        ["pathname", schema.visits.columns.pathname],
        ["title", schema.visits.columns.title],
        ["query_string", schema.visits.columns.query_string],
        ["hash_fragment", schema.visits.columns.hash_fragment],
      ] as const) {
        expect(schemaColumn.nullable, `${column} typed nullability`).toBe(
          false,
        );
        expect(
          visitNullability.find((item) => item.name === column)?.notnull,
          `${column} migrated nullability`,
        ).toBe(1);
      }
      expect(schema.event_names.columns.name.nullable).toBe(false);
      expect(
        eventNameNullability.find((item) => item.name === "name")?.notnull,
      ).toBe(1);
      addPage(db, siteA, "nullable-probe", "s-nullable", 10, "/probe");
      addPage(db, siteA, "value-probe", "s-value", 11, "/probe");

      const visits = scan(schema.visits);
      const maybeNull = caseWhen(
        [
          {
            when: eq(visits.columns.visit_id, param("nullable-probe")),
            then: param(null),
          },
        ],
        param(" Match "),
      );
      const projected = project(visits, {
        visitId: visits.columns.visit_id,
        eqValue: lowerNativePrimitivePredicate(maybeNull, {
          operator: "eq",
          value: "Match",
        }),
        neqValue: lowerNativePrimitivePredicate(maybeNull, {
          operator: "neq",
          value: "Match",
        }),
        inValue: lowerNativePrimitivePredicate(maybeNull, {
          operator: "in",
          values: ["Other", "Match"],
        }),
        notInValue: lowerNativePrimitivePredicate(maybeNull, {
          operator: "notIn",
          values: ["Other"],
        }),
        isNullValue: lowerNativePrimitivePredicate(maybeNull, {
          operator: "isNull",
        }),
        notNullValue: lowerNativePrimitivePredicate(maybeNull, {
          operator: "notNull",
        }),
      });
      const client = createD1DatabaseClient(createSqliteD1Database(db));
      const query = compileD1Query(projected);
      const result = await client.all(query);
      const rows = result.results as Array<{
        readonly visitId: string;
        readonly eqValue: number | null;
        readonly neqValue: number | null;
        readonly inValue: number | null;
        readonly notInValue: number | null;
        readonly isNullValue: number | null;
        readonly notNullValue: number | null;
      }>;
      const byId = new Map(rows.map((row) => [row.visitId, row]));
      expect(byId.get("nullable-probe")).toMatchObject({
        eqValue: null,
        neqValue: 0,
        inValue: null,
        notInValue: 0,
        isNullValue: 1,
        notNullValue: 0,
      });
      expect(byId.get("value-probe")).toMatchObject({
        eqValue: 1,
        neqValue: 0,
        inValue: 1,
        notInValue: 1,
        isNullValue: 0,
        notNullValue: 1,
      });
    } finally {
      db.close();
    }
  });

  it("executes the verified slice as one composite-key D1 query", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const { siteA, siteB } = setupSites(db);
      const evaluatorPages: FilterEvaluationEntity[] = [];
      const evaluatorEvents: FilterEvaluationEntity[] = [];
      const page = (
        site: SiteSeed,
        visitId: string,
        sessionId: string,
        startedAt: number,
        pathname: string,
      ) => {
        const row = addPage(db, site, visitId, sessionId, startedAt, pathname);
        if (site.id === SITE_A && sessionId !== "") {
          evaluatorPages.push(pageEntity(row));
        }
        return row;
      };
      const event = (
        eventId: string,
        site: SiteSeed,
        owner: PageSeed,
        occurredAt: number,
      ) => {
        const row = { eventId, site, visit: owner, occurredAt };
        insertEvent(db, row);
        // The evaluator has no site-key dimension; keep its parity fixture to
        // observations whose persisted owner relation is site-consistent.
        if (site.id === SITE_A && owner.site.key === site.key) {
          evaluatorEvents.push(eventEntity(row));
        }
      };

      const good = page(siteA, "good-history", "s-good", 0, "/pricing");
      event("good-candidate-event", siteA, good, 100);
      page(siteA, "history-only", "s-history-only", 10, "/pricing");
      page(siteA, "both-history-1", "s-page-event", 11, "/pricing");
      page(siteA, "both-history-2", "s-page-event", 12, "/pricing");
      const bothCandidate = page(
        siteA,
        "both-candidate-page",
        "s-page-event",
        100,
        "/other",
      );
      event("both-candidate-event", siteA, bothCandidate, 199);

      page(siteA, "start-history", "s-start-page", 0, "/pricing");
      page(siteA, "start-candidate", "s-start-page", 100, "/else");

      const eventEndHistory = page(
        siteA,
        "event-end-history",
        "s-event-end",
        30,
        "/pricing",
      );
      event("candidate-event-at-end", siteA, eventEndHistory, 200);

      page(siteA, "page-end-history", "s-page-end", 31, "/pricing");
      page(siteA, "candidate-page-at-end", "s-page-end", 200, "/other");

      page(siteA, "read-end-history", "s-read-end", 100, "/pricing");
      page(siteA, "read-end-candidate", "s-read-end", 110, "/other");

      const whitespaceCodes = [
        0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000,
        0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009,
        0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
      ];
      whitespaceCodes.forEach((codePoint, index) => {
        const character = String.fromCodePoint(codePoint);
        const sessionId = `s-whitespace-${index}`;
        const history = page(
          siteA,
          `whitespace-history-${index}`,
          sessionId,
          40 + index,
          `${character}/pricing${character}`,
        );
        event(`whitespace-event-${index}`, siteA, history, 100 + index);
      });

      const wrongCase = page(siteA, "case-history", "s-case", 70, "/Pricing");
      event("case-candidate-event", siteA, wrongCase, 170);

      page(siteB, "site-b-shared-history", "s-shared", 71, "/pricing");
      const siteASharedOwner = page(
        siteA,
        "site-a-shared-owner",
        "s-shared",
        72,
        "/other",
      );
      event("site-a-shared-candidate", siteA, siteASharedOwner, 171);

      page(siteA, "site-a-corrupt-history", "s-bad-owner", 73, "/pricing");
      const siteBCorruptOwner = page(
        siteB,
        "site-b-corrupt-owner",
        "s-bad-owner",
        74,
        "/other",
      );
      event("site-a-event-to-site-b-owner", siteA, siteBCorruptOwner, 172);

      const emptyHistory = page(siteA, "empty-history", "", 75, "/pricing");
      page(siteA, "empty-candidate", "", 150, "/other");
      event("empty-session-event", siteA, emptyHistory, 151);

      const lowered = lower();
      expect(lowered.kind).toBe("supported");
      if (lowered.kind !== "supported") {
        throw new Error("Expected the page.path slice to be supported.");
      }
      const planLowered = lowerAnalyticsPagePathSessionPlan(
        lowered.logicalPlan,
      );
      expect(planLowered.kind).toBe("supported");
      if (planLowered.kind !== "supported") {
        throw new Error("Expected the validated plan to lower directly.");
      }
      expect(planLowered.query.sql).toBe(lowered.query.sql);
      expect(planLowered.query.bindings).toEqual(lowered.query.bindings);
      expect(lowered.logicalPlan.context.scope.logicalScope).toBe("session");
      expect(lowered.logicalPlan.context.subject.siteIds).toEqual([SITE_A]);

      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const client = createD1DatabaseClient(createSqliteD1Database(db, trace));
      const result = await client.all(lowered.query);
      const actualRows = result.results as Array<{
        site_pk: number;
        session_id: string;
      }>;
      const actualSessions = new Set(actualRows.map((row) => row.session_id));
      const evaluated = evaluateFilterDocument(
        DOCUMENT,
        {
          pages: evaluatorPages,
          events: evaluatorEvents,
          coverageRange: { startMs: 0, endExclusiveMs: 250 },
        },
        {
          scope: "session",
          candidateRange: CANDIDATE_RANGE,
          filterRange: READ_RANGE,
          readRange: READ_RANGE,
          reportingTimeZone: "UTC",
          capturedAtMs: 200,
        },
      );
      const candidateSessionIds = new Set(
        [
          ...evaluatorPages
            .filter(
              (entity) =>
                entity.time !== undefined &&
                entity.time >= CANDIDATE_RANGE.startMs &&
                entity.time < CANDIDATE_RANGE.endExclusiveMs,
            )
            .map((entity) => entity.sessionId),
          ...evaluatorEvents
            .filter(
              (entity) =>
                entity.time !== undefined &&
                entity.time >= CANDIDATE_RANGE.startMs &&
                entity.time < CANDIDATE_RANGE.endExclusiveMs,
            )
            .map((entity) => entity.sessionId),
        ].filter((sessionId): sessionId is string => Boolean(sessionId)),
      );
      const evaluatorCandidateSessions = new Set(
        [...evaluated.matchingScopeEntityIds].filter((sessionId) =>
          candidateSessionIds.has(sessionId),
        ),
      );

      expect(actualSessions).toEqual(evaluatorCandidateSessions);
      expect(actualRows.every((row) => row.site_pk === siteA.key)).toBe(true);
      expect(actualRows).toHaveLength(
        new Set(actualRows.map((row) => row.session_id)).size,
      );
      expect(actualSessions.has("s-good")).toBe(true);
      expect(actualSessions.has("s-history-only")).toBe(false);
      expect(actualSessions.has("s-event-end")).toBe(false);
      expect(actualSessions.has("s-page-end")).toBe(false);
      expect(actualSessions.has("s-read-end")).toBe(false);
      expect(actualSessions.has("s-case")).toBe(false);
      expect(actualSessions.has("s-shared")).toBe(false);
      expect(actualSessions.has("s-bad-owner")).toBe(false);
      expect(actualSessions.has("")).toBe(false);
      for (let index = 0; index < whitespaceCodes.length; index++) {
        expect(actualSessions.has(`s-whitespace-${index}`)).toBe(true);
      }

      expect(trace.preparedSql).toHaveLength(1);
      expect(trace.bindings).toHaveLength(1);
      expect(trace.bindings[0]).toHaveLength(
        lowered.query.bindings?.length ?? 0,
      );
      expect(lowered.query.bindings).toHaveLength(16);
      expect(lowered.query.sql).toContain("UNION");
      expect(lowered.query.sql).toContain("TRIM(");
      expect(lowered.query.sql).toContain("EXISTS (");
      expect(lowered.query.bindings).toContain(SITE_A);

      const plan = explainQueryPlan(db, lowered.query);
      expect(plan.length).toBeGreaterThan(0);
      const explain = plan.join("\n");
      expect(explain).toMatch(
        /SEARCH \w+ USING INDEX idx_visits_site_pk_started_at \(site_pk=\? AND started_at>\? AND started_at<\?\)/u,
      );
      expect(explain).toMatch(
        /SEARCH \w+ USING INDEX idx_events_site_time \(site_pk=\? AND occurred_at>\? AND occurred_at<\?\)/u,
      );
      expect(explain).toMatch(
        /SEARCH \w+ USING INDEX sqlite_autoindex_visits_1 \(visit_id=\?\)/u,
      );
    } finally {
      db.close();
    }
  });

  it("rejects a direct-plan union that escapes the candidate Session universe", async () => {
    const documentLowering = lower(DOCUMENT);
    expect(documentLowering.kind).toBe("supported");
    if (documentLowering.kind !== "supported") {
      throw new Error("Expected the page.path document to lower.");
    }

    const db = createMigratedDatabase();
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const { siteA } = setupSites(db);
      addPage(db, siteA, "history-only", "s-history-only", 10, "/pricing");

      const candidatePages = db
        .prepare(
          "SELECT COUNT(*) AS count FROM visits WHERE site_pk = ? AND started_at >= ? AND started_at < ?",
        )
        .get(
          siteA.key,
          CANDIDATE_RANGE.startMs,
          CANDIDATE_RANGE.endExclusiveMs,
        ) as {
        readonly count: number;
      };
      expect(candidatePages.count).toBe(0);
      const historyMatch = db
        .prepare(
          "SELECT COUNT(*) AS count FROM visits WHERE site_pk = ? AND started_at >= ? AND started_at < ? AND pathname = ?",
        )
        .get(
          siteA.key,
          READ_RANGE.startMs,
          READ_RANGE.endExclusiveMs,
          "/pricing",
        ) as {
        readonly count: number;
      };
      expect(historyMatch.count).toBe(1);

      const client = createD1DatabaseClient(createSqliteD1Database(db));
      const documentResult = await client.all(documentLowering.query);
      expect(documentResult.results).toEqual([]);

      const mutatedPlan = mutablePlan(documentLowering.logicalPlan);
      const rootRelation = mutatedPlan.outputs[0]!.relation;
      const root = mutatedPlan.nodes.find((node) => node.id === rootRelation);
      if (root?.kind !== "set-operation") {
        throw new Error("Expected the candidate-scoped set-operation root.");
      }
      expect(root.operation).toBe("intersect");
      root.operation = "union";

      const directPlanResult = lowerAnalyticsPagePathSessionPlan(
        asLogicalPlan(mutatedPlan),
      );
      expect(directPlanResult).toMatchObject({
        kind: "unsupported",
        capability: "session-boolean-plan-shape",
        node: `nodes[${rootRelation}]`,
        reason: expect.stringContaining("candidate Session universe"),
      });
      expect("query" in directPlanResult).toBe(false);
    } finally {
      db.close();
    }
  });

  it("deduplicates historical evidence on the left of intersections before later set operations", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const { siteA } = setupSites(db);
      const firstHistory = addPage(
        db,
        siteA,
        "repeat-history-1",
        "s-repeat",
        10,
        "/repeat",
      );
      addPage(db, siteA, "repeat-history-2", "s-repeat", 11, "/repeat");
      const eventOwner = addPage(
        db,
        siteA,
        "repeat-event-owner",
        "s-repeat",
        20,
        "/ignored",
      );
      insertEvent(db, {
        eventId: "repeat-event-1",
        site: siteA,
        visit: eventOwner,
        occurredAt: 30,
      });
      insertEvent(db, {
        eventId: "repeat-event-2",
        site: siteA,
        visit: eventOwner,
        occurredAt: 31,
      });
      const candidate = addPage(
        db,
        siteA,
        "repeat-candidate",
        "s-repeat",
        110,
        "/candidate",
      );
      insertEvent(db, {
        eventId: "repeat-candidate-event",
        site: siteA,
        visit: candidate,
        occurredAt: 120,
      });

      const direct = createD1DatabaseClient(createSqliteD1Database(db));
      const simpleFilter = filterDocument(pathCondition("/repeat"));
      const simple = lower(simpleFilter);
      expect(simple.kind).toBe("supported");
      if (simple.kind !== "supported") {
        throw new Error("Expected the duplicate-evidence filter to lower.");
      }
      const reversedSimple = reverseEvidenceLeftIntersections(
        simple.logicalPlan,
      );
      expect(reversedSimple.reversed).toBe(1);
      const reversedSimpleLowering = lowerAnalyticsPagePathSessionPlan(
        reversedSimple.plan,
      );
      expect(reversedSimpleLowering.kind).toBe("supported");
      if (reversedSimpleLowering.kind !== "supported") {
        throw new Error("Expected the reversed intersection to remain legal.");
      }
      const canonicalRows = (await direct.all(simple.query)).results;
      const reversedRows = (await direct.all(reversedSimpleLowering.query))
        .results as Array<{
        readonly site_pk: number;
        readonly session_id: string;
      }>;
      expect(canonicalRows).toHaveLength(1);
      expect(reversedRows).toEqual([
        { site_pk: siteA.key, session_id: "s-repeat" },
      ]);

      const canonicalSimpleCount = lowerAnalyticsFilteredSessionCountPlan(
        buildDirectSessionPlan(simpleFilter, "sessions"),
      );
      const reversedSimpleCountPlan = reverseEvidenceLeftIntersections(
        buildDirectSessionPlan(simpleFilter, "sessions"),
      );
      expect(reversedSimpleCountPlan.reversed).toBe(1);
      const reversedSimpleCount = lowerAnalyticsFilteredSessionCountPlan(
        reversedSimpleCountPlan.plan,
      );
      expect(canonicalSimpleCount.kind).toBe("supported");
      expect(reversedSimpleCount.kind).toBe("supported");
      if (
        canonicalSimpleCount.kind !== "supported" ||
        reversedSimpleCount.kind !== "supported"
      ) {
        throw new Error("Expected both simple filtered counts to lower.");
      }
      expect((await direct.all(canonicalSimpleCount.query)).results).toEqual([
        { sessions: 1 },
      ]);
      expect((await direct.all(reversedSimpleCount.query)).results).toEqual([
        { sessions: 1 },
      ]);

      const compositeFilter = filterDocument({
        kind: "and",
        children: [
          filterDocument({
            kind: "or",
            children: [
              pathCondition("/repeat"),
              eventNameCondition("activity"),
              filterDocument({
                kind: "and",
                children: [
                  pathCondition("/repeat"),
                  eventNameCondition("activity"),
                ],
              }).root,
            ],
          }).root,
          pathCondition("/repeat"),
          { kind: "not", child: eventNameCondition("missing") },
        ],
      });
      const composite = lower(compositeFilter);
      expect(composite.kind).toBe("supported");
      if (composite.kind !== "supported") {
        throw new Error("Expected the composite evidence filter to lower.");
      }
      const reversedComposite = reverseEvidenceLeftIntersections(
        composite.logicalPlan,
      );
      expect(reversedComposite.reversed).toBeGreaterThan(1);
      const compositeOperations = composite.logicalPlan.nodes
        .filter((node) => node.kind === "set-operation")
        .map((node) => node.operation);
      expect(compositeOperations).toContain("union");
      expect(compositeOperations).toContain("intersect");
      expect(compositeOperations).toContain("difference");
      const reversedCompositeLowering = lowerAnalyticsPagePathSessionPlan(
        reversedComposite.plan,
      );
      expect(reversedCompositeLowering.kind).toBe("supported");
      if (reversedCompositeLowering.kind !== "supported") {
        throw new Error("Expected the composite reordered plan to be legal.");
      }
      const compositeRows = (await direct.all(reversedCompositeLowering.query))
        .results as Array<{
        readonly site_pk: number;
        readonly session_id: string;
      }>;
      expect(compositeRows).toEqual([
        { site_pk: siteA.key, session_id: "s-repeat" },
      ]);
      expect(compositeRows).toHaveLength(
        new Set(compositeRows.map((row) => `${row.site_pk}:${row.session_id}`))
          .size,
      );

      const canonicalCompositeCount = lowerAnalyticsFilteredSessionCountPlan(
        buildDirectSessionPlan(compositeFilter, "sessions"),
      );
      const reversedCompositeCountPlan = reverseEvidenceLeftIntersections(
        buildDirectSessionPlan(compositeFilter, "sessions"),
      );
      expect(reversedCompositeCountPlan.reversed).toBeGreaterThan(1);
      const reversedCompositeCount = lowerAnalyticsFilteredSessionCountPlan(
        reversedCompositeCountPlan.plan,
      );
      expect(canonicalCompositeCount.kind).toBe("supported");
      expect(reversedCompositeCount.kind).toBe("supported");
      if (
        canonicalCompositeCount.kind !== "supported" ||
        reversedCompositeCount.kind !== "supported"
      ) {
        throw new Error("Expected both composite filtered counts to lower.");
      }
      expect((await direct.all(canonicalCompositeCount.query)).results).toEqual(
        [{ sessions: 1 }],
      );
      expect((await direct.all(reversedCompositeCount.query)).results).toEqual([
        { sessions: 1 },
      ]);
      expect(firstHistory.sessionId).toBe("s-repeat");
    } finally {
      db.close();
    }
  });

  it("lowers the supplied plan expression and rejects unsupported node or output changes", async () => {
    const base = lower();
    expect(base.kind).toBe("supported");
    if (base.kind !== "supported") {
      throw new Error("Expected the source document to build a plan.");
    }

    const changedLiteral = mutablePlan(base.logicalPlan);
    const filterNode = changedLiteral.nodes.find(
      (node) => node.kind === "filter",
    );
    const predicate = filterNode?.predicate as
      Record<string, unknown> | undefined;
    const right = predicate?.right as Record<string, unknown> | undefined;
    if (!right) throw new Error("Expected a comparison literal in the plan.");
    right.value = " \u00a0/about\t";

    const changed = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(changedLiteral),
    );
    expect(changed.kind).toBe("supported");
    if (changed.kind !== "supported") {
      throw new Error("Expected a supported page path literal change.");
    }
    expect(changed.query.bindings).toContain("/about");
    expect(changed.query.bindings).not.toContain(" \u00a0/about\t");

    const db = createMigratedDatabase();
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const { siteA } = setupSites(db);
      addPage(db, siteA, "about-history", "s-about", 10, "/about");
      addPage(db, siteA, "about-candidate", "s-about", 100, "/other");
      const client = createD1DatabaseClient(createSqliteD1Database(db));
      const result = await client.all(changed.query);
      expect(
        (result.results as Array<{ readonly session_id: string }>).map(
          (row) => row.session_id,
        ),
      ).toEqual(["s-about"]);
    } finally {
      db.close();
    }

    const changedDomain = mutablePlan(base.logicalPlan);
    const candidateSource = changedDomain.nodes.find(
      (node) => node.kind === "source" && node.temporalDomain === "candidate",
    );
    if (!candidateSource) {
      throw new Error("Expected the candidate Source node in the plan.");
    }
    candidateSource.temporalDomain = "read";
    const unsupportedDomain = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(changedDomain),
    );
    expect(unsupportedDomain).toMatchObject({
      kind: "unsupported",
      capability: "session-boolean-plan-shape",
      node: expect.stringContaining("temporalDomain"),
    });
    expect("query" in unsupportedDomain).toBe(false);

    const changedOutput = mutablePlan(base.logicalPlan);
    changedOutput.outputs[0]!.fields[0]!.name = "other";
    const unsupportedOutput = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(changedOutput),
    );
    expect(unsupportedOutput).toMatchObject({
      kind: "unsupported",
      capability: "session-boolean-plan-shape",
      node: "outputs",
    });
    expect("query" in unsupportedOutput).toBe(false);

    const changedExpression = mutablePlan(base.logicalPlan);
    const changedFilter = changedExpression.nodes.find(
      (node) => node.kind === "filter",
    );
    if (!changedFilter?.predicate) {
      throw new Error("Expected a Filter predicate in the plan.");
    }
    changedFilter.predicate = {
      kind: "boolean",
      operator: "and",
      terms: [changedFilter.predicate],
    };
    const redundantBoolean = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(changedExpression),
    );
    expect(redundantBoolean.kind).toBe("supported");
    if (redundantBoolean.kind !== "supported")
      throw new Error("Expected the one-term Boolean AND to be supported.");
    expect(redundantBoolean.query.sql).toBe(base.query.sql);
    expect(redundantBoolean.query.bindings).toEqual(base.query.bindings);

    const wrongSlot = mutablePlan(base.logicalPlan);
    const wrongSlotFilter = wrongSlot.nodes.find(
      (node) => node.kind === "filter",
    );
    const wrongSlotPredicate = wrongSlotFilter?.predicate as
      Record<string, unknown> | undefined;
    const wrongSlotLeft = wrongSlotPredicate?.left as
      Record<string, unknown> | undefined;
    if (typeof wrongSlotLeft?.slot !== "number") {
      throw new Error("Expected a slot reference in the Filter predicate.");
    }
    wrongSlotLeft.slot = -1;
    const unsupportedSlot = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(wrongSlot),
    );
    expect(unsupportedSlot).toMatchObject({
      kind: "unsupported",
      capability: "valid-analytics-plan-required",
      node: "plan",
    });
    expect("query" in unsupportedSlot).toBe(false);

    const titlePlan = lower(
      filterDocument(fieldCondition("page.title", "eq", "Checkout")),
    );
    expect(titlePlan.kind).toBe("supported");
    if (titlePlan.kind !== "supported") {
      throw new Error("Expected a native page.title plan.");
    }
    const wrongTitleLineage = mutablePlan(titlePlan.logicalPlan);
    const titleSource = wrongTitleLineage.nodes.find(
      (node) =>
        node.kind === "source" &&
        Array.isArray(node.values) &&
        (node.values as Array<Record<string, unknown>>).some(
          (binding) =>
            binding.kind === "attribute" && binding.attribute === "page.title",
        ),
    );
    const titleBindings = titleSource?.values as
      Array<Record<string, unknown>> | undefined;
    const titleBinding = titleBindings?.find(
      (binding) => binding.kind === "attribute",
    );
    const titleSlotId = titleBinding?.slot;
    const titleSlot = wrongTitleLineage.slots.find(
      (slot) => slot.id === titleSlotId,
    );
    if (!titleSlot || typeof titleSlot.lineage !== "object") {
      throw new Error("Expected the page.title slot lineage.");
    }
    (titleSlot.lineage as Record<string, unknown>).attribute = "page.path";
    const unsupportedWrongTitleLineage = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(wrongTitleLineage),
    );
    expect(unsupportedWrongTitleLineage).toMatchObject({
      kind: "unsupported",
      capability: "session-boolean-plan-shape",
      reason: expect.stringContaining("page.title"),
    });
    expect("query" in unsupportedWrongTitleLineage).toBe(false);

    const wrongTitleNormalization = mutablePlan(titlePlan.logicalPlan);
    const wrongNormalizationFilter = wrongTitleNormalization.nodes.find(
      (node) => node.kind === "filter",
    );
    const wrongNormalizationPredicate = wrongNormalizationFilter?.predicate as
      Record<string, unknown> | undefined;
    if (!wrongNormalizationPredicate) {
      throw new Error("Expected the page.title primitive predicate.");
    }
    wrongNormalizationPredicate.stringNormalization = "trim-case-fold";
    const unsupportedWrongNormalization = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(wrongTitleNormalization),
    );
    expect(unsupportedWrongNormalization.kind).toBe("unsupported");
    expect("query" in unsupportedWrongNormalization).toBe(false);

    const wrongTitleLiteralType = mutablePlan(titlePlan.logicalPlan);
    const wrongLiteralFilter = wrongTitleLiteralType.nodes.find(
      (node) => node.kind === "filter",
    );
    const wrongLiteralPredicate = wrongLiteralFilter?.predicate as
      Record<string, unknown> | undefined;
    const wrongLiteral = wrongLiteralPredicate?.right as
      Record<string, unknown> | undefined;
    const wrongLiteralValueType = wrongLiteral?.valueType as
      Record<string, unknown> | undefined;
    if (!wrongLiteralValueType) {
      throw new Error("Expected the page.title string literal type.");
    }
    wrongLiteralValueType.scalar = "number";
    const unsupportedWrongLiteralType = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(wrongTitleLiteralType),
    );
    expect(unsupportedWrongLiteralType.kind).toBe("unsupported");
    expect("query" in unsupportedWrongLiteralType).toBe(false);

    const unreachablePlan = mutablePlan(base.logicalPlan);
    const sourceTemplate = unreachablePlan.nodes.find(
      (node) => node.kind === "source",
    );
    const sourceValues = sourceTemplate?.values as
      Array<Record<string, unknown>> | undefined;
    const selfBinding = sourceValues?.find(
      (binding) => binding.kind === "self",
    );
    if (
      !sourceTemplate ||
      typeof selfBinding?.slot !== "number" ||
      typeof sourceTemplate.entity !== "string"
    ) {
      throw new Error("Expected a self-bound Source node to clone.");
    }
    const sourceSlot = unreachablePlan.slots.find(
      (slot) => slot.id === selfBinding.slot,
    );
    if (!sourceSlot) throw new Error("Expected the Source slot definition.");
    const orphanSlotId =
      Math.max(...unreachablePlan.slots.map((slot) => Number(slot.id))) + 1;
    const orphanRelationId =
      Math.max(...unreachablePlan.nodes.map((node) => Number(node.id))) + 1;
    unreachablePlan.slots.push({ ...sourceSlot, id: orphanSlotId });
    unreachablePlan.nodes.push({
      kind: "source",
      id: orphanRelationId,
      entity: sourceTemplate.entity,
      temporalDomain: sourceTemplate.temporalDomain,
      values: [{ kind: "self", slot: orphanSlotId }],
      output: [orphanSlotId],
      grain: {
        kind: "entity",
        entity: sourceTemplate.entity,
        key: orphanSlotId,
      },
    });
    const unsupportedUnreachable = lowerAnalyticsPagePathSessionPlan(
      asLogicalPlan(unreachablePlan),
    );
    expect(unsupportedUnreachable).toMatchObject({
      kind: "unsupported",
      capability: "session-boolean-plan-shape",
      node: expect.stringContaining("nodes["),
    });
    expect("query" in unsupportedUnreachable).toBe(false);

    const invalidPlan = lowerAnalyticsPagePathSessionPlan({} as LogicalPlan);
    expect(invalidPlan).toMatchObject({
      kind: "unsupported",
      capability: "valid-analytics-plan-required",
      node: "plan",
    });
    expect("query" in invalidPlan).toBe(false);
  });

  it("executes composable Session AND/OR/NOT sets and locks D1 cost baselines", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const { siteA, siteB } = setupSites(db);
      const evaluatorPages: FilterEvaluationEntity[] = [];
      const evaluatorEvents: FilterEvaluationEntity[] = [];
      const page = (
        site: SiteSeed,
        visitId: string,
        sessionId: string,
        startedAt: number,
        pathname: string,
      ) => {
        const row = addPage(db, site, visitId, sessionId, startedAt, pathname);
        if (site.id === SITE_A) evaluatorPages.push(pageEntity(row));
        return row;
      };
      const event = (
        eventId: string,
        site: SiteSeed,
        owner: PageSeed,
        occurredAt: number,
      ) => {
        const row = { eventId, site, visit: owner, occurredAt };
        insertEvent(db, row);
        if (site.id === SITE_A && owner.site.key === site.key) {
          evaluatorEvents.push(eventEntity(row));
        }
      };

      // A and B are separate historical Pages in one Session. Candidate
      // membership for this Session comes from Events only.
      page(siteA, "ab-history-a", "s-ab", 10, "/a");
      page(siteA, "ab-history-b", "s-ab", 11, "/b");
      const abOwner = page(siteA, "ab-event-owner", "s-ab", 20, "/other");
      event("ab-history-event-1", siteA, abOwner, 30);
      event("ab-history-event-2", siteA, abOwner, 31);
      event("ab-candidate-event-1", siteA, abOwner, 100);
      event("ab-candidate-event-2", siteA, abOwner, 101);

      page(siteA, "a-history-1", "s-a", 21, "/a");
      page(siteA, "a-history-duplicate", "s-a", 22, "/a");
      const aCandidate = page(siteA, "a-candidate", "s-a", 110, "/other");
      page(siteA, "a-candidate-duplicate", "s-a", 111, "/other");
      event("a-history-event-1", siteA, aCandidate, 35);
      event("a-history-event-2", siteA, aCandidate, 36);
      event("a-candidate-event", siteA, aCandidate, 112);

      page(siteA, "b-history", "s-b", 23, "/b");
      page(siteA, "b-candidate", "s-b", 120, "/other");
      page(siteA, "neither-history", "s-neither", 24, "/other");
      page(siteA, "neither-candidate", "s-neither", 130, "/other");
      page(siteA, "history-only", "s-history-only", 25, "/a");
      page(siteA, "candidate-only", "s-candidate-only", 140, "/other");

      page(siteA, "trim-history", "s-trim", 26, " \u00a0/a\t");
      const trimOwner = page(siteA, "trim-event-owner", "s-trim", 27, "/other");
      event("trim-candidate-event", siteA, trimOwner, 150);
      page(siteA, "case-history", "s-case", 28, "/A");
      page(siteA, "case-candidate", "s-case", 160, "/other");

      const readEnd = page(siteA, "read-end", "s-read-end", 100, "/a");
      event("read-end-candidate-event", siteA, readEnd, 170);
      page(siteA, "candidate-end-history", "s-candidate-end", 29, "/a");
      const candidateEndOwner = page(
        siteA,
        "candidate-end-owner",
        "s-candidate-end",
        30,
        "/other",
      );
      event("candidate-event-at-end", siteA, candidateEndOwner, 200);
      page(siteA, "candidate-start-history", "s-start", 31, "/b");
      const startOwner = page(
        siteA,
        "candidate-start-owner",
        "s-start",
        32,
        "/other",
      );
      event("candidate-event-at-start", siteA, startOwner, 100);

      // The same Session string exists on another site; B there cannot satisfy
      // the site A predicate or change its NOT result.
      page(siteA, "shared-history-a", "s-shared", 33, "/a");
      page(siteA, "shared-candidate-a", "s-shared", 150, "/other");
      page(siteB, "shared-history-b", "s-shared", 34, "/b");
      page(siteB, "shared-candidate-b", "s-shared", 151, "/other");

      const documentA = PATH_A;
      const documentB = PATH_B;
      const cases = [
        {
          name: "and",
          document: filterDocument({
            kind: "and",
            children: [documentA.root, documentB.root],
          }),
          expected: ["s-ab"],
        },
        {
          name: "or",
          document: filterDocument({
            kind: "or",
            children: [documentA.root, documentB.root],
          }),
          expected: ["s-ab", "s-a", "s-b", "s-trim", "s-start", "s-shared"],
        },
        {
          name: "not",
          document: filterDocument({ kind: "not", child: documentA.root }),
          expected: [
            "s-b",
            "s-neither",
            "s-candidate-only",
            "s-case",
            "s-read-end",
            "s-start",
          ],
        },
        {
          name: "nested-and-not",
          document: filterDocument({
            kind: "and",
            children: [documentA.root, { kind: "not", child: documentB.root }],
          }),
          expected: ["s-a", "s-trim", "s-shared"],
        },
        {
          name: "or-set-operation",
          document: filterDocument({
            kind: "or",
            children: [{ kind: "not", child: documentA.root }, documentB.root],
          }),
          expected: [
            "s-ab",
            "s-b",
            "s-neither",
            "s-candidate-only",
            "s-case",
            "s-read-end",
            "s-start",
          ],
        },
        {
          name: "nary-union",
          document: filterDocument({
            kind: "or",
            children: [
              documentA.root,
              eventNameCondition("activity"),
              filterDocument({
                kind: "and",
                children: [documentB.root, eventNameCondition("activity")],
              }).root,
            ],
          }),
        },
        {
          name: "nary-intersect",
          document: filterDocument({
            kind: "and",
            children: [
              documentA.root,
              eventNameCondition("activity"),
              filterDocument({
                kind: "or",
                children: [documentB.root, eventNameCondition("missing")],
              }).root,
            ],
          }),
        },
        {
          name: "six-leaf-mixed",
          document: filterDocument({
            kind: "and",
            children: [
              documentA.root,
              documentB.root,
              eventNameCondition("activity"),
              { kind: "not", child: eventNameCondition("missing") },
              filterDocument({
                kind: "or",
                children: [documentA.root, eventNameCondition("signup")],
              }).root,
            ],
          }),
        },
        {
          name: "three-path-or",
          document: filterDocument({
            kind: "or",
            children: [
              documentA.root,
              documentB.root,
              pathCondition("/not-seen"),
            ],
          }),
          expected: ["s-ab", "s-a", "s-b", "s-trim", "s-start", "s-shared"],
        },
        {
          name: "three-leaf-page-event-and-not",
          document: filterDocument({
            kind: "and",
            children: [
              documentA.root,
              eventNameCondition("activity"),
              { kind: "not", child: eventNameCondition("missing") },
            ],
          }),
        },
        {
          name: "positive-in-trim-and-deduplicate",
          document: filterDocument(
            inCondition("page.path", [" /a ", "\t/b\t", "/b"]),
          ),
          expected: ["s-ab", "s-a", "s-b", "s-trim", "s-start", "s-shared"],
        },
        {
          name: "positive-singleton-in",
          document: filterDocument(inCondition("page.path", ["/a"])),
        },
        {
          name: "32-value-supported-in",
          document: filterDocument(
            inCondition("page.path", [
              "/a",
              ...Array.from({ length: 31 }, (_, index) => `/unused-${index}`),
            ]),
          ),
          expected: ["s-ab", "s-a", "s-trim", "s-shared"],
        },
        {
          name: "no-candidate-match",
          document: filterDocument(
            inCondition("page.path", ["/unseen-a", "/unseen-b"]),
          ),
          expected: [],
        },
      ] as const;

      const normalizedThreePathOr = normalizeFilterDocument(
        cases.find((item) => item.name === "three-path-or")!.document,
        analyticsFilterRegistry,
      );
      expect(normalizedThreePathOr.root).toMatchObject({
        kind: "condition",
        operator: "in",
        value: ["/a", "/b", "/not-seen"],
      });
      const normalizedPositiveIn = normalizeFilterDocument(
        cases.find((item) => item.name === "positive-in-trim-and-deduplicate")!
          .document,
        analyticsFilterRegistry,
      );
      expect(normalizedPositiveIn.root).toMatchObject({
        kind: "condition",
        operator: "in",
        value: ["/a", "/b"],
      });

      const costs: Record<
        string,
        {
          readonly statements: number;
          readonly bindings: number;
          readonly sqlBytes: number;
          readonly cteCount: number;
          readonly conditionLeaves: number;
          readonly explain: {
            readonly operations: number;
            readonly pageRangeIndexSearches: number;
            readonly eventRangeIndexSearches: number;
            readonly visitPrimaryKeyLookups: number;
            readonly unionTempTrees: number;
          };
        }
      > = {};
      for (const item of cases) {
        const lowered = lower(item.document);
        expect(lowered.kind, item.name).toBe("supported");
        if (lowered.kind !== "supported") {
          throw new Error(`Expected ${item.name} to lower.`);
        }
        const directlyLowered = lowerAnalyticsPagePathSessionPlan(
          lowered.logicalPlan,
        );
        expect(directlyLowered.kind, `${item.name} direct plan`).toBe(
          "supported",
        );
        if (directlyLowered.kind !== "supported") {
          throw new Error(`Expected ${item.name} plan to lower directly.`);
        }
        expect(directlyLowered.query.sql).toBe(lowered.query.sql);
        expect(directlyLowered.query.bindings).toEqual(lowered.query.bindings);

        const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
        const client = createD1DatabaseClient(
          createSqliteD1Database(db, trace),
        );
        const result = await client.all(lowered.query);
        const actualRows = result.results as Array<{
          readonly site_pk: number;
          readonly session_id: string;
        }>;
        const actual = new Set(actualRows.map((row) => row.session_id));
        const evaluatorDataset = {
          pages: evaluatorPages,
          events: evaluatorEvents,
          coverageRange: { startMs: 0, endExclusiveMs: 250 },
        };
        const candidateSessionIds = new Set(
          [
            ...evaluatorPages
              .filter(
                (entity) =>
                  entity.time !== undefined &&
                  entity.time >= CANDIDATE_RANGE.startMs &&
                  entity.time < CANDIDATE_RANGE.endExclusiveMs,
              )
              .map((entity) => entity.sessionId),
            ...evaluatorEvents
              .filter(
                (entity) =>
                  entity.time !== undefined &&
                  entity.time >= CANDIDATE_RANGE.startMs &&
                  entity.time < CANDIDATE_RANGE.endExclusiveMs,
              )
              .map((entity) => entity.sessionId),
          ].filter((sessionId): sessionId is string => Boolean(sessionId)),
        );
        const evaluatorSessions = evaluateCandidateRestrictedSets(
          item.document.root,
          evaluatorDataset,
          candidateSessionIds,
        );
        expect(actual).toEqual(evaluatorSessions);
        if ("expected" in item) {
          expect([...actual].sort()).toEqual([...item.expected].sort());
        }
        expect(actualRows.every((row) => row.site_pk === siteA.key)).toBe(true);
        expect(actualRows).toHaveLength(actual.size);
        expect(trace.preparedSql).toHaveLength(1);
        expect(trace.bindings).toHaveLength(1);
        const sqlBytes = new TextEncoder().encode(lowered.query.sql).length;
        expect(sqlBytes).toBeLessThanOrEqual(D1_MAX_SQL_UTF8_BYTES);
        expect(lowered.query.bindings?.length ?? 0).toBeLessThanOrEqual(
          D1_MAX_BOUND_PARAMETERS,
        );
        if (item.name === "nary-union" || item.name === "nary-intersect") {
          const expectedOperation =
            item.name === "nary-union" ? "union" : "intersect";
          expect(
            lowered.logicalPlan.nodes.some(
              (node) =>
                node.kind === "set-operation" &&
                node.operation === expectedOperation &&
                node.inputs.length === 3,
            ),
          ).toBe(true);
        }

        const explain = explainQueryPlan(db, lowered.query);
        const explainText = explain.join("\n");
        expect(explain.some((line) => /^SCAN t\d+\b/u.test(line))).toBe(false);
        expect(explainText).toMatch(
          /SEARCH \w+ USING INDEX idx_visits_site_pk_started_at \(site_pk=\? AND started_at>\? AND started_at<\?\)/u,
        );
        expect(explainText).toMatch(
          /SEARCH \w+ USING INDEX idx_events_site_time \(site_pk=\? AND occurred_at>\? AND occurred_at<\?\)/u,
        );
        const countExplain = (pattern: RegExp) =>
          explain.filter((line) => pattern.test(line)).length;
        costs[item.name] = {
          statements: trace.preparedSql.length,
          bindings: lowered.query.bindings?.length ?? 0,
          sqlBytes,
          cteCount: cteDefinitionCount(lowered.query.sql),
          conditionLeaves: countConditionLeaves(item.document.root),
          explain: {
            operations: explain.length,
            pageRangeIndexSearches: countExplain(
              /SEARCH \w+ USING INDEX idx_visits_site_pk_started_at \(site_pk=\? AND started_at>\? AND started_at<\?\)/u,
            ),
            eventRangeIndexSearches: countExplain(
              /SEARCH \w+ USING INDEX idx_events_site_time \(site_pk=\? AND occurred_at>\? AND occurred_at<\?\)/u,
            ),
            visitPrimaryKeyLookups: countExplain(
              /SEARCH \w+ USING INTEGER PRIMARY KEY \(rowid=\?\)/u,
            ),
            unionTempTrees: countExplain(/UNION USING TEMP B-TREE/u),
          },
        };
      }
      const boundaryCosts = [];
      const boundaryClient = createD1DatabaseClient(createSqliteD1Database(db));
      for (const leafCount of [8, 12] as const) {
        const document = filterDocument({
          kind: "and",
          children: Array.from({ length: leafCount }, (_, index) =>
            index % 2 === 0
              ? pathCondition(`/boundary-page-${leafCount}-${index}`)
              : eventNameCondition(`boundary-event-${leafCount}-${index}`),
          ),
        });
        const normalized = normalizeFilterDocument(
          document,
          analyticsFilterRegistry,
        );
        expect(countConditionLeaves(normalized.root)).toBe(leafCount);
        const lowered = lower(document);
        if (lowered.kind === "unsupported") {
          expect(lowered).toMatchObject({
            capability: "d1-query-budget-exceeded",
            node: "compiled-query",
          });
          boundaryCosts.push({
            leafCount,
            kind: lowered.kind,
            reason: lowered.reason,
          });
          continue;
        }
        const sqlBytes = new TextEncoder().encode(lowered.query.sql).length;
        const bindings = lowered.query.bindings?.length ?? 0;
        expect(sqlBytes).toBeLessThanOrEqual(D1_MAX_SQL_UTF8_BYTES);
        expect(bindings).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
        const explain = explainQueryPlan(db, lowered.query);
        const count = (pattern: RegExp) =>
          explain.filter((line) => pattern.test(line)).length;
        expect(count(/^SCAN t\d+\b/u)).toBe(0);
        const boundaryRows = (await boundaryClient.all(lowered.query))
          .results as Array<{
          readonly site_pk: number;
          readonly session_id: string;
        }>;
        const candidateSessionIds = new Set(
          [
            ...evaluatorPages
              .filter(
                (entity) =>
                  entity.time !== undefined &&
                  entity.time >= CANDIDATE_RANGE.startMs &&
                  entity.time < CANDIDATE_RANGE.endExclusiveMs,
              )
              .map((entity) => entity.sessionId),
            ...evaluatorEvents
              .filter(
                (entity) =>
                  entity.time !== undefined &&
                  entity.time >= CANDIDATE_RANGE.startMs &&
                  entity.time < CANDIDATE_RANGE.endExclusiveMs,
              )
              .map((entity) => entity.sessionId),
          ].filter((sessionId): sessionId is string => Boolean(sessionId)),
        );
        const expectedBoundarySessions = evaluateCandidateRestrictedSets(
          document.root,
          {
            pages: evaluatorPages,
            events: evaluatorEvents,
            coverageRange: { startMs: 0, endExclusiveMs: 250 },
          },
          candidateSessionIds,
        );
        expect(new Set(boundaryRows.map((row) => row.session_id))).toEqual(
          expectedBoundarySessions,
        );
        expect(boundaryRows.every((row) => row.site_pk === siteA.key)).toBe(
          true,
        );
        boundaryCosts.push({
          leafCount,
          kind: lowered.kind,
          sqlBytes,
          bindings,
          cteCount: cteDefinitionCount(lowered.query.sql),
          explain: {
            operations: explain.length,
            pageRangeIndexSearches: count(
              /idx_visits_site_pk_started_at \(site_pk=\? AND started_at>\? AND started_at<\?\)/u,
            ),
            // Name-bounded branches may seek the (site, name, time) index.
            eventRangeIndexSearches: count(
              /idx_events_site_(?:name_)?time \(site_pk=\? AND (?:event_name_id=\? AND )?occurred_at>\? AND occurred_at<\?\)/u,
            ),
            visitIdUniqueIndexSearches: count(
              /sqlite_autoindex_visits_1 \(visit_id=\?\)/u,
            ),
            eventIdUniqueIndexSearches: count(
              /sqlite_autoindex_events_1 \(site_pk=\? AND event_id=\?\)/u,
            ),
          },
        });
      }
      // SQLite versions can represent the same UNION plan with different
      // EXPLAIN rows. Require bounded Page/Event source searches, then keep
      // statement, binding, SQL size, and owner lookup costs visible below.
      for (const cost of Object.values(costs)) {
        expect(cost.explain.pageRangeIndexSearches).toBeGreaterThan(0);
        expect(cost.explain.eventRangeIndexSearches).toBeGreaterThan(0);
      }
      expect(
        boundaryCosts.map(({ leafCount, kind }) => ({ leafCount, kind })),
      ).toEqual([
        { leafCount: 8, kind: "supported" },
        { leafCount: 12, kind: "supported" },
      ]);
      expect(boundaryCosts[0]).toMatchObject({
        // M3 baseline: shorter events/event_names SQL; the uniqueness lookup
        // is now (site_pk, event_id). Without ANALYZE statistics SQLite seeks
        // some set-operation carriers by the (site_pk, event_id) unique prefix
        // (already sorted for the set operation) instead of the time range;
        // they stay site-bounded (no SCAN). No production caller uses this.
        sqlBytes: 49_370,
        bindings: 54,
        cteCount: 12,
        explain: {
          pageRangeIndexSearches: 5,
          eventRangeIndexSearches: 4,
          visitIdUniqueIndexSearches: 17,
          eventIdUniqueIndexSearches: 8,
        },
      });
      expect(boundaryCosts[1]).toMatchObject({
        sqlBytes: 67_116,
        bindings: 74,
        cteCount: 16,
        explain: {
          pageRangeIndexSearches: 7,
          eventRangeIndexSearches: 4,
          visitIdUniqueIndexSearches: 25,
          eventIdUniqueIndexSearches: 12,
        },
      });
      expect(boundaryCosts[0]!.explain!.operations).toBeLessThanOrEqual(260);
      expect(boundaryCosts[1]!.explain!.operations).toBeLessThanOrEqual(380);
      expect(costs).toMatchObject({
        and: {
          statements: 1,
          bindings: 21,
          sqlBytes: 20_486,
          explain: {
            visitPrimaryKeyLookups: 1,
          },
        },
        or: {
          statements: 1,
          bindings: 17,
          sqlBytes: 16_063,
          explain: {
            visitPrimaryKeyLookups: 1,
          },
        },
        not: {
          statements: 1,
          bindings: 16,
          sqlBytes: 16_684,
          explain: {
            visitPrimaryKeyLookups: 1,
          },
        },
        "nested-and-not": {
          statements: 1,
          bindings: 21,
          sqlBytes: 21_016,
          explain: {
            visitPrimaryKeyLookups: 1,
          },
        },
        "or-set-operation": {
          statements: 1,
          bindings: 21,
          sqlBytes: 20_839,
          explain: {
            visitPrimaryKeyLookups: 1,
          },
        },
      });
      expect(costs["six-leaf-mixed"]).toMatchObject({
        statements: 1,
        bindings: 44,
        sqlBytes: 40_942,
        cteCount: 10,
        explain: {
          pageRangeIndexSearches: 4,
          eventRangeIndexSearches: 4,
          visitPrimaryKeyLookups: 7,
        },
      });
      // SQLite versions emit different bookkeeping rows for the same accesses
      // (196 locally, 198 in CI). Keep accesses exact and bound total plan size.
      expect(costs["six-leaf-mixed"].explain.operations).toBeLessThanOrEqual(
        198,
      );
      for (const [name, maxOperations, maxUnionTempTrees] of [
        ["and", 70, 2],
        ["or", 40, 1],
        ["not", 50, 2],
        ["nested-and-not", 80, 3],
        ["or-set-operation", 80, 4],
      ] as const) {
        expect(costs[name].explain.operations, name).toBeLessThanOrEqual(
          maxOperations,
        );
        expect(costs[name].explain.unionTempTrees, name).toBeLessThanOrEqual(
          maxUnionTempTrees,
        );
      }
      const packedMembershipFilter = filterDocument(
        inCondition("page.path", [
          "/a",
          ...Array.from({ length: 127 }, (_, index) => `/budget-${index}`),
        ]),
      );
      const packedMembership = lower(packedMembershipFilter);
      expect(packedMembership.kind).toBe("supported");
      if (packedMembership.kind !== "supported")
        throw new Error(
          `Unexpected membership refusal: ${packedMembership.reason}`,
        );
      expect(packedMembership.query.sql).toContain("json_each(?)");
      expect(packedMembership.query.bindings?.length ?? 0).toBeLessThanOrEqual(
        D1_MAX_BOUND_PARAMETERS,
      );
      const directPlanMembership = lowerAnalyticsPagePathSessionPlan(
        buildDirectSessionPlan(packedMembershipFilter),
      );
      expect(directPlanMembership.kind).toBe("supported");
      if (directPlanMembership.kind !== "supported")
        throw new Error(
          `Unexpected direct membership refusal: ${directPlanMembership.reason}`,
        );
      expect(directPlanMembership.query.sql).toBe(packedMembership.query.sql);
      expect(directPlanMembership.query.bindings).toEqual(
        packedMembership.query.bindings,
      );

      const membershipTrace: SqliteD1Trace = {
        preparedSql: [],
        bindings: [],
      };
      const membershipClient = createD1DatabaseClient(
        createSqliteD1Database(db, membershipTrace),
      );
      const membershipResult = await membershipClient.all(
        packedMembership.query,
      );
      const actualMembershipRows = membershipResult.results as Array<{
        readonly site_pk: number;
        readonly session_id: string;
      }>;
      const membershipCandidateIds = new Set(
        [
          ...evaluatorPages
            .filter(
              (entity) =>
                entity.time !== undefined &&
                entity.time >= CANDIDATE_RANGE.startMs &&
                entity.time < CANDIDATE_RANGE.endExclusiveMs,
            )
            .map((entity) => entity.sessionId),
          ...evaluatorEvents
            .filter(
              (entity) =>
                entity.time !== undefined &&
                entity.time >= CANDIDATE_RANGE.startMs &&
                entity.time < CANDIDATE_RANGE.endExclusiveMs,
            )
            .map((entity) => entity.sessionId),
        ].filter((sessionId): sessionId is string => Boolean(sessionId)),
      );
      const expectedMembership = evaluateCandidateRestrictedSets(
        packedMembershipFilter.root,
        {
          pages: evaluatorPages,
          events: evaluatorEvents,
          coverageRange: { startMs: 0, endExclusiveMs: 250 },
        },
        membershipCandidateIds,
      );
      expect(
        new Set(actualMembershipRows.map((row) => row.session_id)),
      ).toEqual(expectedMembership);
      expect(
        actualMembershipRows.every((row) => row.site_pk === siteA.key),
      ).toBe(true);
      expect(membershipTrace.preparedSql).toHaveLength(1);
      expect(membershipTrace.bindings[0]).toHaveLength(
        packedMembership.query.bindings?.length ?? 0,
      );
    } finally {
      db.close();
    }
  });

  it("lowers event.name evidence across distinct activity records and preserves D1 boundaries", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const { siteA, siteB } = setupSites(db);
      const evaluatorPages: FilterEvaluationEntity[] = [];
      const evaluatorEvents: FilterEvaluationEntity[] = [];
      const page = (
        site: SiteSeed,
        visitId: string,
        sessionId: string,
        startedAt: number,
        pathname: string,
      ) => {
        const row = addPage(db, site, visitId, sessionId, startedAt, pathname);
        if (site.id === SITE_A) evaluatorPages.push(pageEntity(row));
        return row;
      };
      const event = (
        eventId: string,
        site: SiteSeed,
        owner: PageSeed,
        occurredAt: number,
        eventName = "activity",
        eventNameId = ensureEventNameId(db, site, eventName),
      ) => {
        const row = {
          eventId,
          site,
          visit: owner,
          occurredAt,
          eventName,
          eventNameId,
        };
        insertEvent(db, row);
        if (
          site.id === SITE_A &&
          owner.site.key === site.key &&
          eventNameId === ensureEventNameId(db, site, eventName)
        ) {
          evaluatorEvents.push(eventEntity(row));
        }
        return row;
      };

      // Each Event's owner visit is outside both activity windows. Its own
      // occurred_at decides whether the Event is read evidence or candidate
      // membership, while its persisted site/session supplies the identity.
      page(siteA, "event-owner-both-1", "s-page-event", 350, "/owner");
      event(
        "read-purchase-both-1",
        siteA,
        {
          visitId: "event-owner-both-1",
          site: siteA,
          sessionId: "s-page-event",
          startedAt: 350,
          pathname: "/owner",
        },
        20,
        "purchase",
      );
      page(siteA, "read-page-both-1", "s-page-event", 10, "/pricing");
      page(siteA, "candidate-page-both-1", "s-page-event", 110, "/other");

      const eventOnlyOwner = page(
        siteA,
        "event-owner-only",
        "s-event-only",
        360,
        "/owner",
      );
      event("read-purchase-event-only", siteA, eventOnlyOwner, 30, "purchase");
      page(siteA, "candidate-page-event-only", "s-event-only", 120, "/other");

      page(siteA, "read-page-only", "s-page-only", 12, "/pricing");
      page(siteA, "candidate-page-only", "s-page-only", 130, "/other");
      page(siteA, "candidate-neither", "s-neither", 140, "/other");
      page(siteA, "candidate-only", "s-candidate-only", 150, "/other");

      const secondEventOwner = page(
        siteA,
        "event-owner-both-2",
        "s-event-page",
        370,
        "/owner",
      );
      event(
        "read-purchase-event-page",
        siteA,
        secondEventOwner,
        40,
        "purchase",
      );
      const candidateEventOwner = page(
        siteA,
        "candidate-event-owner",
        "s-event-page",
        380,
        "/owner",
      );
      event(
        "candidate-event-membership",
        siteA,
        candidateEventOwner,
        130,
        "other-event",
      );

      const readStartOwner = page(
        siteA,
        "read-start-owner",
        "s-read-start",
        390,
        "/owner",
      );
      // M3 requires occurred_at > 0: the earliest representable read-range instant.
      event("purchase-at-read-start", siteA, readStartOwner, 1, "purchase");
      page(siteA, "read-start-candidate", "s-read-start", 160, "/other");

      const readEndOwner = page(
        siteA,
        "read-end-owner",
        "s-read-end",
        391,
        "/owner",
      );
      event("purchase-at-read-end", siteA, readEndOwner, 100, "purchase");

      page(siteA, "duplicate-event-owner", "s-duplicate-event", 392, "/owner");
      const duplicateOwner = {
        visitId: "duplicate-event-owner",
        site: siteA,
        sessionId: "s-duplicate-event",
        startedAt: 392,
        pathname: "/owner",
      };
      event("purchase-duplicate-1", siteA, duplicateOwner, 50, "purchase");
      event("purchase-duplicate-2", siteA, duplicateOwner, 51, "purchase");
      page(siteA, "duplicate-candidate", "s-duplicate-event", 170, "/other");

      const whitespaceOwner = page(
        siteA,
        "whitespace-event-owner",
        "s-whitespace-event",
        393,
        "/owner",
      );
      event(
        "purchase-with-unicode-whitespace",
        siteA,
        whitespaceOwner,
        60,
        " \u00a0purchase\t",
      );
      page(siteA, "whitespace-candidate", "s-whitespace-event", 171, "/other");

      const caseOwner = page(
        siteA,
        "case-event-owner",
        "s-case-event",
        394,
        "/owner",
      );
      event("case-sensitive-event", siteA, caseOwner, 61, "Purchase");
      page(siteA, "case-candidate", "s-case-event", 172, "/other");

      const sharedCandidate = page(
        siteA,
        "shared-candidate-a",
        "s-shared",
        173,
        "/other",
      );
      const siteBPurchaseId = ensureEventNameId(db, siteB, "purchase");
      const sharedSiteBOwner = page(
        siteB,
        "shared-event-owner-b",
        "s-shared",
        395,
        "/owner",
      );
      event(
        "site-b-purchase-shared",
        siteB,
        sharedSiteBOwner,
        62,
        "purchase",
        siteBPurchaseId,
      );
      void sharedCandidate;

      const crossNameCandidate = page(
        siteA,
        "cross-name-candidate",
        "s-cross-name",
        174,
        "/other",
      );
      const crossNameOwner = page(
        siteA,
        "cross-name-owner",
        "s-cross-name",
        396,
        "/owner",
      );
      // M3 composite owner FK: a site A Event cannot reference a site B name.
      expect(() =>
        event(
          "site-a-event-with-site-b-name-id",
          siteA,
          crossNameOwner,
          63,
          "purchase",
          siteBPurchaseId,
        ),
      ).toThrow(/FOREIGN KEY/);
      void crossNameCandidate;

      page(siteA, "cross-owner-candidate", "s-cross-owner", 175, "/other");
      const crossSiteOwner = page(
        siteB,
        "cross-owner-b",
        "s-cross-owner",
        397,
        "/owner",
      );
      event(
        "site-a-event-with-site-b-owner",
        siteA,
        crossSiteOwner,
        64,
        "purchase",
      );

      const emptyOwner = page(siteA, "empty-session-owner", "", 398, "/owner");
      event("empty-session-purchase", siteA, emptyOwner, 65, "purchase");
      page(siteA, "empty-session-candidate", "", 176, "/other");

      const candidateEndOwner = page(
        siteA,
        "candidate-end-owner",
        "s-candidate-end",
        399,
        "/owner",
      );
      event(
        "event-at-candidate-end",
        siteA,
        candidateEndOwner,
        200,
        "purchase",
      );

      const pageA = filterDocument(pathCondition("/pricing"));
      const eventPurchase = filterDocument(
        eventNameCondition(" \u00a0purchase\t"),
      );
      const eventPurchaseNormalized = filterDocument(
        eventNameCondition("purchase"),
      );
      const cases = [
        {
          name: "event-only",
          document: eventPurchase,
          expected: [
            "s-page-event",
            "s-event-only",
            "s-event-page",
            "s-read-start",
            "s-duplicate-event",
            "s-whitespace-event",
          ],
        },
        {
          name: "page-and-event",
          document: filterDocument({
            kind: "and",
            children: [pageA.root, eventPurchase.root],
          }),
          expected: ["s-page-event"],
        },
        {
          name: "page-or-event",
          document: filterDocument({
            kind: "or",
            children: [pageA.root, eventPurchase.root],
          }),
          expected: [
            "s-page-event",
            "s-event-only",
            "s-event-page",
            "s-page-only",
            "s-read-start",
            "s-duplicate-event",
            "s-whitespace-event",
          ],
        },
        {
          name: "not-event",
          document: filterDocument({
            kind: "not",
            child: eventPurchaseNormalized.root,
          }),
          expected: [
            "s-page-only",
            "s-neither",
            "s-candidate-only",
            "s-read-end",
            "s-case-event",
            "s-shared",
            "s-cross-name",
            "s-cross-owner",
          ],
        },
        {
          name: "page-and-not-event",
          document: filterDocument({
            kind: "and",
            children: [
              pageA.root,
              { kind: "not", child: eventPurchaseNormalized.root },
            ],
          }),
          expected: ["s-page-only"],
        },
      ] as const;

      const evaluatorDataset = {
        pages: evaluatorPages,
        events: evaluatorEvents,
        coverageRange: { startMs: 0, endExclusiveMs: 400 },
      };
      const candidateSessionIds = new Set(
        [
          ...evaluatorPages
            .filter(
              (entity) =>
                entity.time !== undefined &&
                entity.time >= CANDIDATE_RANGE.startMs &&
                entity.time < CANDIDATE_RANGE.endExclusiveMs,
            )
            .map((entity) => entity.sessionId),
          ...evaluatorEvents
            .filter(
              (entity) =>
                entity.time !== undefined &&
                entity.time >= CANDIDATE_RANGE.startMs &&
                entity.time < CANDIDATE_RANGE.endExclusiveMs,
            )
            .map((entity) => entity.sessionId),
        ].filter((sessionId): sessionId is string => Boolean(sessionId)),
      );
      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const client = createD1DatabaseClient(createSqliteD1Database(db, trace));
      const observedCosts: Record<
        string,
        {
          statements: number;
          bindings: number;
          sqlLength: number;
          explain: {
            operations: number;
            pageRangeIndexSearches: number;
            eventRangeIndexSearches: number;
            eventTimeRangeSearches: number;
            integerPrimaryKeyLookups: number;
            ownerVisitIndexLookups: number;
            unionTempTrees: number;
          };
        }
      > = {};

      for (const item of cases) {
        const lowered = lower(item.document);
        expect(lowered.kind, item.name).toBe("supported");
        if (lowered.kind !== "supported")
          throw new Error(`Expected ${item.name} to lower.`);
        const direct = lowerAnalyticsPagePathSessionPlan(lowered.logicalPlan);
        expect(direct.kind, `${item.name} direct plan`).toBe("supported");
        if (direct.kind !== "supported")
          throw new Error(`Expected ${item.name} plan to lower directly.`);
        expect(direct.query.sql).toBe(lowered.query.sql);
        expect(direct.query.bindings).toEqual(lowered.query.bindings);

        const result = await client.all(lowered.query);
        const rows = result.results as Array<{
          readonly site_pk: number;
          readonly session_id: string;
        }>;
        const actual = new Set(rows.map((row) => row.session_id));
        const evaluated = evaluateCandidateRestrictedSets(
          item.document.root,
          evaluatorDataset,
          candidateSessionIds,
        );
        expect(actual, item.name).toEqual(evaluated);
        expect([...actual].sort(), item.name).toEqual(
          [...item.expected].sort(),
        );
        expect(rows.every((row) => row.site_pk === siteA.key)).toBe(true);
        expect(rows).toHaveLength(actual.size);
        expect(trace.preparedSql).toHaveLength(cases.indexOf(item) + 1);

        if (item.name === "event-only") {
          const explainLines = explainQueryPlan(db, lowered.query);
          const explain = explainLines.join("\n");
          const countExplain = (pattern: RegExp) =>
            explainLines.filter((line) => pattern.test(line)).length;
          observedCosts[item.name] = {
            statements: 1,
            bindings: lowered.query.bindings?.length ?? 0,
            sqlLength: lowered.query.sql.length,
            explain: {
              operations: explainLines.length,
              pageRangeIndexSearches: countExplain(
                /SEARCH \w+ USING INDEX idx_visits_site_pk_started_at \(site_pk=\? AND started_at>\? AND started_at<\?\)/u,
              ),
              eventRangeIndexSearches: countExplain(
                /SEARCH \w+ USING INDEX idx_events_site_time \(site_pk=\? AND occurred_at>\? AND occurred_at<\?\)/u,
              ),
              eventTimeRangeSearches: countExplain(
                /SEARCH \w+ USING INDEX idx_events_site_time \(site_pk=\? AND occurred_at>\? AND occurred_at<\?\)/u,
              ),
              integerPrimaryKeyLookups: countExplain(
                /USING INTEGER PRIMARY KEY \(rowid=\?\)/u,
              ),
              ownerVisitIndexLookups: countExplain(
                /sqlite_autoindex_visits_1 \(visit_id=\?\)/u,
              ),
              unionTempTrees: countExplain(/UNION USING TEMP B-TREE/u),
            },
          };
          expect(lowered.query.bindings).toContain("purchase");
          expect(lowered.query.sql).toContain(
            "char(9, 10, 11, 12, 13, 32, 160",
          );
          expect(explain).toMatch(
            /SEARCH \w+ USING INDEX idx_events_site_time \(site_pk=\? AND occurred_at>\? AND occurred_at<\?\)/u,
          );
          expect(
            countExplain(/USING INTEGER PRIMARY KEY \(rowid=\?\)/u),
          ).toBeGreaterThanOrEqual(2);
          expect(explain).toMatch(/sqlite_autoindex_visits_1/u);
          expect(
            countExplain(/sqlite_autoindex_visits_1 \(visit_id=\?\)/u),
          ).toBe(3);
        }
      }

      expect(observedCosts["event-only"]).toMatchObject({
        statements: 1,
        bindings: 16,
        sqlLength: 13_730,
        explain: {
          eventTimeRangeSearches: 2,
          integerPrimaryKeyLookups: 3,
          ownerVisitIndexLookups: 3,
        },
      });
      expect(
        observedCosts["event-only"].explain.operations,
      ).toBeLessThanOrEqual(45);
      expect(
        observedCosts["event-only"].explain.unionTempTrees,
      ).toBeLessThanOrEqual(1);
      expect(trace.preparedSql).toHaveLength(cases.length);

      const eventLowering = lower(eventPurchaseNormalized);
      expect(eventLowering.kind).toBe("supported");
      if (eventLowering.kind !== "supported")
        throw new Error("Expected event.name plan.");
      const eventPlan = mutablePlan(eventLowering.logicalPlan);
      const eventSource = eventPlan.nodes.find(
        (node) => node.kind === "source" && node.entity === "event",
      );
      const eventBindings = eventSource?.values as
        Array<Record<string, unknown>> | undefined;
      const observationBinding = eventBindings?.find(
        (binding) => binding.kind === "related-entity",
      );
      if (!observationBinding)
        throw new Error("Expected event.observation source binding.");
      observationBinding.relationship = "observation.session";
      const unsupportedEventRelationship = lowerAnalyticsPagePathSessionPlan(
        asLogicalPlan(eventPlan),
      );
      expect(unsupportedEventRelationship).toMatchObject({
        kind: "unsupported",
      });
      expect("query" in unsupportedEventRelationship).toBe(false);

      const eventUnion = mutablePlan(eventLowering.logicalPlan);
      const root = eventUnion.nodes.find(
        (node) => node.id === eventUnion.outputs[0]!.relation,
      );
      if (root?.kind !== "set-operation")
        throw new Error("Expected candidate-scoped set operation.");
      root.operation = "union";
      const unsupportedUnion = lowerAnalyticsPagePathSessionPlan(
        asLogicalPlan(eventUnion),
      );
      expect(unsupportedUnion).toMatchObject({
        kind: "unsupported",
        capability: "session-boolean-plan-shape",
        node: `nodes[${String(root.id)}]`,
        reason: expect.stringContaining("candidate Session universe"),
      });
      expect("query" in unsupportedUnion).toBe(false);

      const eventDomain = mutablePlan(eventLowering.logicalPlan);
      const eventDomainSource = eventDomain.nodes.find(
        (node) => node.kind === "source" && node.entity === "event",
      );
      if (!eventDomainSource)
        throw new Error("Expected the read Event Source node.");
      eventDomainSource.temporalDomain = "candidate";
      const candidateEventDomain = lowerAnalyticsPagePathSessionPlan(
        asLogicalPlan(eventDomain),
      );
      expect(candidateEventDomain.kind).toBe("supported");
      if (candidateEventDomain.kind !== "supported")
        throw new Error("Expected a candidate-domain Event plan to lower.");
      expect(candidateEventDomain.query.bindings).not.toEqual(
        eventLowering.query.bindings,
      );
    } finally {
      db.close();
    }
  });

  it("lowers native Page primitives, keeps Event evidence separate, and shares them across adapters", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const { siteA } = setupSites(db);
      const evaluatorPages: FilterEvaluationEntity[] = [];
      const evaluatorEvents: FilterEvaluationEntity[] = [];
      const page = (
        visitId: string,
        sessionId: string,
        startedAt: number,
        attributes: {
          readonly title?: string;
          readonly query?: string;
          readonly hash?: string;
        } = {},
      ) => {
        const inserted = addPage(
          db,
          siteA,
          visitId,
          sessionId,
          startedAt,
          "/same-path",
        );
        const row = withPageAttributes(db, inserted, attributes);
        evaluatorPages.push(pageEntity(row));
        return row;
      };
      const event = (
        eventId: string,
        owner: PageSeed,
        occurredAt: number,
        eventName: string,
      ) => {
        const row = {
          eventId,
          site: siteA,
          visit: owner,
          occurredAt,
          eventName,
          eventNameId: ensureEventNameId(db, siteA, eventName),
        };
        insertEvent(db, row);
        evaluatorEvents.push(eventEntity(row));
      };

      page("title-match-read", "s-title-match", 10, {
        title: " \u00a0Checkout\t",
        query: "title-query",
        hash: "title-hash",
      });
      page("title-match-candidate", "s-title-match", 100);
      page("title-conflict-read-1", "s-title-conflict", 11, {
        title: "Checkout",
      });
      page("title-conflict-read-2", "s-title-conflict", 12, {
        title: "Pricing",
      });
      page("title-conflict-candidate", "s-title-conflict", 101);
      page("title-negative-read", "s-title-negative", 13, {
        title: "Other",
      });
      page("title-negative-candidate", "s-title-negative", 102);
      page("title-empty-read", "s-title-empty", 14, { title: "" });
      page("title-empty-candidate", "s-title-empty", 103);
      page("title-whitespace-read", "s-title-whitespace", 15, {
        title: "\u00a0 \t",
      });
      page("title-whitespace-candidate", "s-title-whitespace", 104);
      page("query-map-read", "s-query-map", 16, {
        title: "Else",
        query: "campaign=gold",
        hash: "query-only-hash",
      });
      page("query-map-candidate", "s-query-map", 105);
      page("hash-map-read", "s-hash-map", 17, {
        title: "Else",
        query: "hash-only-query",
        hash: "section-setup",
      });
      page("hash-map-candidate", "s-hash-map", 106);
      page("no-read-candidate", "s-no-read", 107);

      page("mixed-title-read", "s-mixed", 18, { title: "Checkout" });
      page("mixed-candidate-1", "s-mixed", 108);
      page("mixed-candidate-2", "s-mixed", 109);
      const mixedEventOwner = page("mixed-event-owner", "s-mixed", 350, {
        title: "Checkout",
      });
      event("mixed-purchase-read", mixedEventOwner, 50, "purchase");
      event("mixed-other-read", mixedEventOwner, 51, "other");

      page("page-only-title-read", "s-page-only", 19, { title: "Checkout" });
      page("page-only-candidate", "s-page-only", 110);
      const pageOnlyEventOwner = page(
        "page-only-event-owner",
        "s-page-only",
        351,
      );
      event("page-only-other-read", pageOnlyEventOwner, 52, "other");

      page("event-only-candidate", "s-event-only", 111, { title: "Other" });
      const eventOnlyOwner = page("event-only-owner", "s-event-only", 352, {
        title: "Checkout",
      });
      event("event-only-purchase-read", eventOnlyOwner, 53, "purchase");

      const evaluatorDataset = {
        pages: evaluatorPages,
        events: evaluatorEvents,
        coverageRange: { startMs: 0, endExclusiveMs: 400 },
      };
      const candidateSessionIds = new Set(
        evaluatorPages
          .filter(
            (entity) =>
              entity.time !== undefined &&
              entity.time >= CANDIDATE_RANGE.startMs &&
              entity.time < CANDIDATE_RANGE.endExclusiveMs,
          )
          .map((entity) => entity.sessionId)
          .filter((sessionId): sessionId is string => Boolean(sessionId)),
      );
      const largeTitleMembership = [
        "Checkout",
        ...Array.from(
          { length: 127 },
          (_, index) => `title-distractor-${index}`,
        ),
      ];
      const pageEq = fieldCondition("page.title", "eq", "Checkout");
      const eventEq = eventNameCondition("purchase");
      const cases = [
        {
          name: "title-eq-trim",
          document: filterDocument(pageEq),
          expected: [
            "s-title-match",
            "s-title-conflict",
            "s-mixed",
            "s-page-only",
          ],
        },
        {
          name: "title-neq-primitive",
          document: filterDocument(
            fieldCondition("page.title", "neq", "Checkout"),
          ),
          expected: [
            "s-title-conflict",
            "s-title-negative",
            "s-title-empty",
            "s-title-whitespace",
            "s-query-map",
            "s-hash-map",
          ],
        },
        {
          name: "title-in",
          document: filterDocument(
            inCondition("page.title", ["Checkout", "Pricing"]),
          ),
          expected: [
            "s-title-match",
            "s-title-conflict",
            "s-mixed",
            "s-page-only",
          ],
        },
        {
          name: "title-not-in-primitive",
          document: filterDocument(
            fieldCondition("page.title", "notIn", ["Checkout"]),
          ),
          expected: [
            "s-title-conflict",
            "s-title-negative",
            "s-title-empty",
            "s-title-whitespace",
            "s-query-map",
            "s-hash-map",
          ],
        },
        {
          name: "title-not-in-128-preserves-read-page-guard",
          document: filterDocument(
            fieldCondition("page.title", "notIn", largeTitleMembership),
          ),
          expected: [
            "s-title-conflict",
            "s-title-negative",
            "s-title-empty",
            "s-title-whitespace",
            "s-query-map",
            "s-hash-map",
          ],
        },
        {
          name: "title-is-null-on-non-null-storage",
          document: filterDocument(fieldCondition("page.title", "isNull")),
          expected: [],
        },
        {
          name: "title-not-null-includes-empty-values",
          document: filterDocument(fieldCondition("page.title", "notNull")),
          expected: [
            "s-title-match",
            "s-title-conflict",
            "s-title-negative",
            "s-title-empty",
            "s-title-whitespace",
            "s-query-map",
            "s-hash-map",
            "s-mixed",
            "s-page-only",
          ],
        },
        {
          name: "root-not-title-eq-includes-no-read-candidates",
          document: filterDocument({ kind: "not", child: pageEq }),
          expected: [
            "s-title-negative",
            "s-title-empty",
            "s-title-whitespace",
            "s-query-map",
            "s-hash-map",
            "s-no-read",
            "s-event-only",
          ],
        },
        {
          name: "root-not-title-includes-no-read-candidates",
          document: filterDocument({
            kind: "not",
            child: inCondition("page.title", largeTitleMembership),
          }),
          expected: [
            "s-title-negative",
            "s-title-empty",
            "s-title-whitespace",
            "s-query-map",
            "s-hash-map",
            "s-no-read",
            "s-event-only",
          ],
        },
        {
          name: "query-maps-query-string-column",
          document: filterDocument(
            fieldCondition("page.query", "eq", "campaign=gold"),
          ),
          expected: ["s-query-map"],
        },
        {
          name: "query-in",
          document: filterDocument(
            inCondition("page.query", ["unused", "campaign=gold"]),
          ),
          expected: ["s-query-map"],
        },
        {
          name: "hash-maps-hash-fragment-column",
          document: filterDocument(
            fieldCondition("page.hash", "eq", "section-setup"),
          ),
          expected: ["s-hash-map"],
        },
        {
          name: "hash-in",
          document: filterDocument(
            inCondition("page.hash", ["unused", "section-setup"]),
          ),
          expected: ["s-hash-map"],
        },
        {
          name: "nary-page-field-or",
          document: filterDocument({
            kind: "or",
            children: [
              pageEq,
              fieldCondition("page.query", "eq", "campaign=gold"),
              fieldCondition("page.hash", "eq", "section-setup"),
            ],
          }),
          expected: [
            "s-title-match",
            "s-title-conflict",
            "s-query-map",
            "s-hash-map",
            "s-mixed",
            "s-page-only",
          ],
        },
        {
          name: "event-neq-uses-matching-event-evidence",
          document: filterDocument(
            fieldCondition("event.name", "neq", "purchase"),
          ),
          expected: ["s-mixed", "s-page-only"],
        },
        {
          name: "event-not-in-uses-matching-event-evidence",
          document: filterDocument(
            fieldCondition("event.name", "notIn", ["purchase"]),
          ),
          expected: ["s-mixed", "s-page-only"],
        },
        {
          name: "event-is-null-does-not-invent-event-evidence",
          document: filterDocument(fieldCondition("event.name", "isNull")),
          expected: [],
        },
        {
          name: "event-not-null-requires-a-read-event",
          document: filterDocument(fieldCondition("event.name", "notNull")),
          expected: ["s-mixed", "s-page-only", "s-event-only"],
        },
        {
          name: "root-not-event-eq-includes-sessions-without-read-event",
          document: filterDocument({ kind: "not", child: eventEq }),
          expected: [
            "s-title-match",
            "s-title-conflict",
            "s-title-negative",
            "s-title-empty",
            "s-title-whitespace",
            "s-query-map",
            "s-hash-map",
            "s-no-read",
            "s-page-only",
          ],
        },
        {
          name: "page-title-and-event-name-use-separate-native-domains",
          document: filterDocument({
            kind: "and",
            children: [pageEq, eventEq],
          }),
          expected: ["s-mixed"],
        },
      ] as const;

      const primitiveNotInExpected = cases.find(
        (item) => item.name === "title-not-in-128-preserves-read-page-guard",
      )!.expected;
      const rootNotExpected = cases.find(
        (item) => item.name === "root-not-title-includes-no-read-candidates",
      )!.expected;
      expect(primitiveNotInExpected).not.toContain("s-no-read");
      expect(primitiveNotInExpected).not.toContain("s-event-only");
      expect(rootNotExpected).toContain("s-no-read");
      expect(rootNotExpected).toContain("s-event-only");
      expect(rootNotExpected).not.toEqual(primitiveNotInExpected);

      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const client = createD1DatabaseClient(createSqliteD1Database(db, trace));
      for (const item of cases) {
        const lowered = lower(item.document);
        expect(lowered.kind, item.name).toBe("supported");
        if (lowered.kind !== "supported") {
          throw new Error(`Expected ${item.name} to lower.`);
        }
        const direct = lowerAnalyticsPagePathSessionPlan(lowered.logicalPlan);
        expect(direct.kind, `${item.name} direct plan`).toBe("supported");
        if (direct.kind !== "supported") {
          throw new Error(`Expected ${item.name} direct plan to lower.`);
        }
        expect(direct.query.sql).toBe(lowered.query.sql);
        const result = await client.all(lowered.query);
        const rows = result.results as Array<{
          readonly site_pk: number;
          readonly session_id: string;
        }>;
        const actual = new Set(rows.map((row) => row.session_id));
        // The generic evaluator treats a missing cross-domain field as NULL.
        // A bare Page/Event condition is anchored to its native activity, so
        // null tests use only that activity's evidence for the leaf oracle.
        const leafDataset =
          item.name === "title-is-null-on-non-null-storage"
            ? { ...evaluatorDataset, events: [] }
            : item.name === "event-is-null-does-not-invent-event-evidence"
              ? { ...evaluatorDataset, pages: [] }
              : evaluatorDataset;
        const evaluated = evaluateCandidateRestrictedSets(
          item.document.root,
          leafDataset,
          candidateSessionIds,
        );
        expect(actual, item.name).toEqual(evaluated);
        expect([...actual].sort(), item.name).toEqual(
          [...item.expected].sort(),
        );
        expect(rows.every((row) => row.site_pk === siteA.key)).toBe(true);
        expect(rows).toHaveLength(actual.size);
      }

      const mixedDocument = cases.find(
        (item) =>
          item.name === "page-title-and-event-name-use-separate-native-domains",
      )!.document;
      const mixedIdentity = lower(mixedDocument);
      if (mixedIdentity.kind !== "supported") {
        throw new Error("Expected mixed Page/Event identity query.");
      }
      const identityStart = trace.preparedSql.length;
      const identityResult = await client.all(mixedIdentity.query);
      expect(identityResult.results).toEqual([
        { site_pk: siteA.key, session_id: "s-mixed" },
      ]);
      expect(trace.preparedSql).toHaveLength(identityStart + 1);

      const countLowering = lowerAnalyticsFilteredSessionCountPlan(
        buildDirectSessionPlan(mixedDocument, "sessions"),
      );
      expect(countLowering.kind).toBe("supported");
      if (countLowering.kind !== "supported") {
        throw new Error("Expected mixed Page/Event sessions count query.");
      }
      const countStart = trace.preparedSql.length;
      expect((await client.all(countLowering.query)).results).toEqual([
        { sessions: 1 },
      ]);
      expect(trace.preparedSql).toHaveLength(countStart + 1);

      const expectedContext = {
        siteId: SITE_A,
        candidateRange: CANDIDATE_RANGE as never,
        readRange: READ_RANGE as never,
      };
      const viewsLowering = lowerAnalyticsFilteredSessionViewsPlan(
        buildDirectMetricPlan(mixedDocument, ["views"]),
        expectedContext,
      );
      expect(viewsLowering.kind).toBe("supported");
      if (viewsLowering.kind !== "supported") {
        throw new Error("Expected mixed Page/Event views query.");
      }
      const viewsStart = trace.preparedSql.length;
      expect((await client.all(viewsLowering.query)).results).toEqual([
        { views: 2 },
      ]);
      expect(trace.preparedSql).toHaveLength(viewsStart + 1);

      const overviewLowering = lowerAnalyticsFilteredSessionOverviewPairPlan(
        buildDirectMetricPlan(mixedDocument, ["sessions", "views"]),
        expectedContext,
      );
      expect(overviewLowering.kind).toBe("supported");
      if (overviewLowering.kind !== "supported") {
        throw new Error("Expected mixed Page/Event overview pair query.");
      }
      const overviewStart = trace.preparedSql.length;
      expect((await client.all(overviewLowering.query)).results).toEqual([
        { sessions: 1, views: 2 },
      ]);
      expect(trace.preparedSql).toHaveLength(overviewStart + 1);

      const costs = Object.fromEntries(
        Object.entries({
          identity: mixedIdentity.query,
          count: countLowering.query,
          views: viewsLowering.query,
          overviewPair: overviewLowering.query,
        }).map(([name, query]) => {
          const sqlBytes = new TextEncoder().encode(query.sql).length;
          expect(sqlBytes, `${name} SQL bytes`).toBeLessThanOrEqual(
            D1_MAX_SQL_UTF8_BYTES,
          );
          expect(
            query.bindings?.length ?? 0,
            `${name} binding count`,
          ).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
          return [
            name,
            {
              statements: 1,
              sqlBytes,
              bindings: query.bindings?.length ?? 0,
              sharedCtes: cteDefinitionCount(query.sql),
            },
          ];
        }),
      );
      expect(trace.preparedSql).toHaveLength(cases.length + 4);
    } finally {
      db.close();
    }
  });

  it("rejects unsupported fields and multiple site identities before building DB SQL", () => {
    const unsupportedField = lower(
      filterDocument({
        kind: "condition",
        target: { kind: "field", field: "page.hostname" },
        operator: "eq",
        value: "example.test",
      }),
    );
    expect(unsupportedField).toMatchObject({
      kind: "unsupported",
      capability: "session-equality-leaf-only",
    });
    expect("query" in unsupportedField).toBe(false);

    const unsupportedEventPayload = lower(
      filterDocument({
        kind: "condition",
        target: { kind: "field", field: "event.payload" },
        operator: "eq",
        value: "purchase",
      }),
    );
    expect(unsupportedEventPayload).toMatchObject({
      kind: "unsupported",
      capability: "valid-filter-document-required",
    });
    expect("query" in unsupportedEventPayload).toBe(false);

    const contractLimitExceeded = lower(
      filterDocument({
        kind: "or",
        children: Array.from({ length: 129 }, (_, index) =>
          pathCondition(`/condition-${index}`),
        ),
      }),
    );
    expect(contractLimitExceeded).toMatchObject({
      kind: "unsupported",
      capability: "valid-filter-document-required",
      node: "root",
      reason: "Filter condition limit exceeded.",
    });
    expect("query" in contractLimitExceeded).toBe(false);

    const emptyMembership = lower(filterDocument(inCondition("page.path", [])));
    expect(emptyMembership).toMatchObject({
      kind: "unsupported",
      capability: "valid-filter-document-required",
      node: "root",
    });
    expect("query" in emptyMembership).toBe(false);

    const unsupportedStringMatch = lower(
      filterDocument(fieldCondition("page.path", "contains", "/a")),
    );
    expect(unsupportedStringMatch).toMatchObject({
      kind: "unsupported",
      capability: "session-equality-leaf-only",
    });
    expect("query" in unsupportedStringMatch).toBe(false);

    const unsupportedSites = lower(DOCUMENT, [SITE_A, SITE_B]);
    expect(unsupportedSites).toMatchObject({
      kind: "unsupported",
      capability: "single-site-only",
    });
    expect("query" in unsupportedSites).toBe(false);

    const oneChildBoolean = lower(
      filterDocument({ kind: "and", children: [PATH_A.root] }),
    );
    expect(oneChildBoolean).toMatchObject({
      kind: "unsupported",
      capability: "session-boolean-shape",
    });
    expect("query" in oneChildBoolean).toBe(false);
  });

  it("returns located unsupported results for empty, invalid, and unbounded inputs", () => {
    const empty = lower({ version: 1, root: null });
    expect(empty).toMatchObject({
      kind: "unsupported",
      capability: "session-equality-leaf-only",
      node: "empty-document",
    });
    expect("query" in empty).toBe(false);

    const invalidDocument = lower({ version: 2, root: null });
    expect(invalidDocument).toMatchObject({
      kind: "unsupported",
      capability: "valid-filter-document-required",
      node: "root",
    });
    expect("query" in invalidDocument).toBe(false);

    const invalidRange = lower(
      DOCUMENT,
      [SITE_A],
      { startMs: 200, endExclusiveMs: 100 } as never,
      READ_RANGE as never,
    );
    expect(invalidRange).toMatchObject({
      kind: "unsupported",
      capability: "bounded-single-site-context-required",
      node: "context",
    });
    expect("query" in invalidRange).toBe(false);
  });
});

describe("bounded observed Site-local entity facts in the real D1 IR", () => {
  const from = Date.parse("2026-11-01T05:00:00Z") as EpochMs;
  const to = (from + 26 * 3_600_000) as EpochMs;
  const report = { startMs: from, endExclusiveMs: to };
  const time = createSemanticTemporalDomains({
    candidate: report,
    read: { kind: "bounded", range: report },
    capturedAtMs: to,
    reportingTimeZone: "America/New_York" as ReportingTimeZone,
  });
  function scope(ids: readonly string[]) {
    const subject = createSemanticSubjectDomain({
      origin: ids.length > 1 ? "sites" : "team",
      teamId: "tenant" as TeamId,
      siteIds: ids.map((id) => id as SiteId),
    });
    return {
      subject,
      context: teamQueryContext("tenant", "private-dashboard", subject.siteIds),
    };
  }
  function fixture(db: DatabaseSync, count: number) {
    db.exec(`
      INSERT INTO users(id,email,username,system_role) VALUES ('owner','owner@example.test','owner','user');
      INSERT INTO teams(id,name,slug,owner_user_id) VALUES
        ('tenant','Tenant','tenant','owner'),('foreign','Foreign','foreign','owner');
      INSERT INTO sites(id,team_id,name,domain) VALUES ('foreign-site','foreign','Same name','foreign.example.test');
      INSERT INTO site_identities(site_pk,site_id) VALUES (9999,'foreign-site');
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<${count})
      INSERT INTO sites(id,team_id,name,domain) SELECT 's'||n,'tenant','Same name','site'||n||'.example.test' FROM ids;
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<${count})
      INSERT INTO site_identities(site_pk,site_id) SELECT n,'s'||n FROM ids;
    `);
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const env = { DB: createSqliteD1Database(db, trace) } as Env;
    return {
      env,
      trace,
      insert: db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
      ) VALUES (?,?,?,?,'same-visitor','/',?,?, 'complete','fixture.example.test')`),
      ids: Array.from({ length: count }, (_, index) => "s" + (index + 1)),
      read(siteIds: readonly string[]) {
        const { context, subject } = scope(siteIds);
        return readObservedSessionFacts(env, context, subject, time);
      },
      readVisitors(siteIds: readonly string[]) {
        const { context, subject } = scope(siteIds);
        return readObservedVisitorFacts(env, context, subject, time);
      },
    };
  }
  const factSql = (trace: SqliteD1Trace) =>
    trace.preparedSql.filter((sql) => /\bFROM\s+"visits"/i.test(sql));

  it("keeps the application-issued observed scope frozen and off the wire", () => {
    const { context, subject } = scope(["s2", "s1"]);
    const bound = requireObservedFactReadScope(
      "private-facts",
      context,
      subject,
    );
    expect(bound.subject).toEqual(subject);
    expect(bound.maxRangeMs).toBe(context.policy.limits.maxRangeMs ?? Infinity);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(Object.isFrozen(bound.subject)).toBe(true);
    expect(Object.isFrozen(bound.subject.siteIds)).toBe(true);
    expect(JSON.stringify(bound)).toBe("{}");
    expect(() =>
      requireObservedFactReadScope("api-histogram", context, subject),
    ).toThrowError(
      expect.objectContaining({
        domainError: { kind: "not-found", resource: "site" },
      }),
    );
  });

  it("groups 1/2/50/99 sites without merging local IDs or inferring complete sessions", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 99);
      for (let site = 1; site <= 99; site++) {
        f.insert.run(site, "s" + site, "start-" + site, "shared", from, from);
        f.insert.run(
          site,
          "s" + site,
          "repeated-local-hour-" + site,
          "shared",
          from + 3_600_000,
          from + 3_600_000,
        );
        f.insert.run(
          site,
          "s" + site,
          "next-local-day-" + site,
          "shared",
          from + 25 * 3_600_000,
          from + 25 * 3_600_000,
        );
      }
      f.insert.run(
        1,
        "s1",
        "before-start",
        "outside-only",
        from - 1,
        from + 200,
      );
      f.insert.run(1, "s1", "before-shared", "shared", from - 1, from + 200);
      f.insert.run(1, "s1", "exclusive-end", "shared", to, to);
      f.insert.run(1, "s1", "new-session", " shared ", to - 1, to + 40);
      f.insert.run(1, "s1", "empty", "", from, from);
      f.insert.run(1, "s1", "whitespace", "  \t\u00a0", from, from);
      f.insert.run(9999, "foreign-site", "foreign-visit", "shared", from, from);
      // Event activity in the report on a Page outside it supplies no Page evidence.
      db.exec(`INSERT INTO event_names(site_pk,name,created_at) VALUES (1,'outside-activity',1);
        INSERT INTO events(event_id,site_pk,visit_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
        SELECT 'outside-event',1,'before-start',id,${from},${from},'browser','{}',1,2 FROM event_names WHERE site_pk=1;
      `);
      for (const count of [1, 2, 50, 99]) {
        f.trace.preparedSql.length = 0;
        f.trace.bindings.length = 0;
        const expected = Array.from({ length: count }, (_, index) => ({
          identity: [index + 1, "shared"],
          viewsInReport: 3,
        }));
        const result = await f.read(f.ids.slice(0, count));
        expect(result).toMatchObject({
          grain: "session",
          source: "raw",
          report,
          evidence: "report-only",
          outsideReport: "unknown",
        });
        expect(result.facts).toHaveLength(count + 1);
        expect(result.facts).toEqual(
          expect.arrayContaining([
            ...expected,
            { identity: [1, " shared "], viewsInReport: 1 },
          ]),
        );
        const statements = factSql(f.trace);
        expect(statements).toHaveLength(count === 99 ? 2 : 1);
        for (const sql of statements) {
          const bindings = f.trace.bindings[f.trace.preparedSql.indexOf(sql)];
          expect(
            explainQueryPlan(db, { sql, bindings }).some(
              (detail) =>
                detail.includes("idx_visits_site_pk_started_at") &&
                detail.includes("site_pk=? AND started_at>? AND started_at<?"),
            ),
          ).toBe(true);
        }
        expect(
          f.trace.bindings.every(
            (bindings) => bindings.length <= D1_MAX_BOUND_PARAMETERS,
          ),
        ).toBe(true);
        expect(
          factSql(f.trace).every(
            (sql) => Buffer.byteLength(sql, "utf8") <= D1_MAX_SQL_UTF8_BYTES,
          ),
        ).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  it("rejects stale/foreign sites, nonprivate audiences, extra evidence and cancellation before querying facts", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 2);
      const { subject, context } = scope(f.ids);
      const absent = { domainError: { kind: "not-found", resource: "site" } };
      await expect(
        readObservedSessionFacts(
          f.env,
          teamQueryContext("tenant", "private-dashboard", ["s1"]),
          subject,
          time,
        ),
      ).rejects.toMatchObject(absent);
      const foreign = scope(["s1", "foreign-site"]);
      await expect(
        readObservedSessionFacts(f.env, foreign.context, foreign.subject, time),
      ).rejects.toMatchObject(absent);
      await expect(
        readObservedSessionFacts(
          f.env,
          teamQueryContext("tenant", "api-v1", f.ids),
          subject,
          time,
        ),
      ).rejects.toMatchObject(absent);
      await expect(
        readObservedSessionFacts(f.env, context, subject, {
          ...time,
          read: { kind: "retained-history" },
        }),
      ).rejects.toMatchObject({ domainError: { kind: "invalid-input" } });
      await expect(
        readObservedSessionFacts(f.env, context, subject, {
          ...time,
          read: {
            kind: "bounded",
            range: { ...time.candidate, startMs: (from - 1) as EpochMs },
          },
        }),
      ).rejects.toMatchObject({ domainError: { kind: "invalid-input" } });
      await expect(
        readObservedSessionFacts(f.env, context, subject, time, {
          signal: AbortSignal.abort(),
        }),
      ).rejects.toMatchObject({ domainError: { kind: "request-cancelled" } });
      db.prepare("UPDATE sites SET team_id='foreign' WHERE id='s2'").run();
      await expect(f.read(f.ids)).rejects.toMatchObject(absent);
      expect(factSql(f.trace)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("reserves all statements first and charges blank Pages against the cumulative candidate cap", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 2305);
      await expect(f.read(f.ids)).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      expect(factSql(f.trace)).toHaveLength(0);
      const exactStatementLimit = await f.read(f.ids.slice(0, 2304));
      expect(exactStatementLimit.facts).toEqual([]);
      expect(factSql(f.trace)).toHaveLength(24);
      expect(
        Math.max(...f.trace.bindings.map((bindings) => bindings.length)),
      ).toBe(D1_MAX_BOUND_PARAMETERS);
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      // Force two real shards (s99 sorts last) with one shared raw budget.
      db.prepare(
        `
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<19999)
        INSERT INTO visits (
          site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
        ) SELECT 1,'s1','dense-'||n,'','same-visitor','/',?1,?1,'complete','fixture.example.test'
        FROM ids
      `,
      ).run(from);
      f.insert.run(99, "s99", "at-cap", "valid", from, from);
      const atCap = await f.read(f.ids.slice(0, 99));
      expect(atCap.facts).toEqual([
        { identity: [99, "valid"], viewsInReport: 1 },
      ]);
      expect(factSql(f.trace)).toHaveLength(2);
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      f.insert.run(99, "s99", "beyond-cap", "", from, from);
      await expect(f.read(f.ids.slice(0, 99))).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      expect(factSql(f.trace)).toHaveLength(2);
      const queryIndex = f.trace.preparedSql.indexOf(factSql(f.trace).at(-1)!);
      expect(f.trace.bindings[queryIndex]).toContain(2); // remaining one + overflow sentinel
    } finally {
      db.close();
    }
  });

  it("validates report/evidence separately without opening a provider or widening the report-only route", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 2);
      const { subject, context } = scope(f.ids);
      const r0 = Date.parse("2026-11-01T05:30:00Z") as EpochMs;
      const r1 = Date.parse("2026-11-01T06:30:00Z") as EpochMs;
      const e0 = Date.parse("2026-11-01T05:00:00Z") as EpochMs;
      const e1 = Date.parse("2026-11-01T07:00:00Z") as EpochMs;
      const report = { startMs: r0, endExclusiveMs: r1 };
      const evidence = { startMs: e0, endExclusiveMs: e1 };
      const evidenceTime = createSemanticTemporalDomains({
        candidate: report,
        read: { kind: "bounded", range: evidence },
        capturedAtMs: e1,
        reportingTimeZone: "America/New_York" as ReportingTimeZone,
      });
      expect(resolveObservedSessionEvidenceWindow(evidenceTime)).toEqual({
        kind: "bounded",
        report,
        evidence,
        beforeReport: { startMs: e0, endExclusiveMs: r0 },
        afterReport: { startMs: r1, endExclusiveMs: e1 },
        occurrence: "visits.started_at",
        entities: "site-local-sessions-observed-in-report",
        absence: "unknown",
        rawPageBudget: 20_000,
      });
      expect(
        resolveObservedSessionEvidenceWindow({
          ...evidenceTime,
          read: { kind: "bounded", range: report },
        }),
      ).toEqual({ kind: "report-only" });
      expect(
        resolveObservedSessionEvidenceWindow({
          ...evidenceTime,
          read: { kind: "bounded", range: { ...evidence, endExclusiveMs: r1 } },
        }),
      ).toMatchObject({ kind: "bounded", afterReport: null });
      expect(
        resolveObservedSessionEvidenceWindow({
          ...evidenceTime,
          read: { kind: "bounded", range: { ...evidence, startMs: r0 } },
        }),
      ).toMatchObject({ kind: "bounded", beforeReport: null });
      expect(
        resolveObservedSessionEvidenceWindow({
          ...evidenceTime,
          read: {
            kind: "bounded",
            range: { ...evidence, startMs: (r0 + 1) as EpochMs },
          },
        }),
      ).toEqual({ kind: "invalid", code: "evidence_must_enclose_report" });
      expect(
        resolveObservedSessionEvidenceWindow({
          ...evidenceTime,
          read: {
            kind: "bounded",
            range: { ...evidence, endExclusiveMs: (r1 - 1) as EpochMs },
          },
        }),
      ).toEqual({ kind: "invalid", code: "evidence_must_enclose_report" });
      expect(
        resolveObservedSessionEvidenceWindow({
          ...evidenceTime,
          read: { kind: "retained-history" },
        }),
      ).toEqual({ kind: "invalid", code: "bounded_evidence_required" });
      expect(
        resolveObservedSessionEvidenceWindow({
          ...evidenceTime,
          filter: { startMs: e0, endExclusiveMs: e1 },
        }),
      ).toEqual({ kind: "invalid", code: "bounded_evidence_required" });
      expect(
        resolveObservedSessionEvidenceWindow({
          ...evidenceTime,
          read: {
            kind: "bounded",
            range: { ...evidence, startMs: (e0 - 91 * 86_400_000) as EpochMs },
          },
        }),
      ).toEqual({ kind: "invalid", code: "evidence_window_too_wide" });

      // The old report-only context must not allow a read-domain LIMIT.
      // Expanded evidence is a distinct internal physical intent.
      const builder = new LogicalPlanBuilder({
        subject,
        time: evidenceTime,
        scope: resolveAnalyticsScope("session"),
      });
      const evidencePage = builder.source("page", {
        temporalDomain: "read",
        relationships: ["page.session"],
        includeOccurrenceTime: true,
      });
      const boundedRead = builder.limit(evidencePage, 20_001);
      builder.output("evidence-capability-probe", boundedRead, [
        { name: "started", slot: "time" },
      ]);
      const logical = validateLogicalPlan(builder.finish());
      const native = new AnalyticsLogicalToDbLowerer(logical, {
        observedPageEntityShard: {
          grain: "session",
          teamId: "tenant",
          siteIds: subject.siteIds,
        },
        time: logical.context.time,
      });
      expect(() => native.lower(logical.outputs[0]!)).toThrow(
        "Logical limit is outside the current D1 capability set.",
      );
      await expect(
        readObservedSessionFacts(f.env, context, subject, evidenceTime),
      ).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [
            { path: "time", code: "session_facts_report_equals_evidence" },
          ],
        },
      });
      expect(factSql(f.trace)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("projects only a consumed native Page occurrence as datetime across real report and read windows", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 3);
      const r0 = Date.parse("2026-11-01T05:30:00Z") as EpochMs;
      const r1 = Date.parse("2026-11-01T06:30:00Z") as EpochMs;
      const e0 = Date.parse("2026-11-01T05:00:00Z") as EpochMs;
      const e1 = Date.parse("2026-11-01T07:00:00Z") as EpochMs;
      const time = createSemanticTemporalDomains({
        candidate: { startMs: r0, endExclusiveMs: r1 },
        read: { kind: "bounded", range: { startMs: e0, endExclusiveMs: e1 } },
        capturedAtMs: e1,
        reportingTimeZone: "America/New_York" as ReportingTimeZone,
      });
      const { subject } = scope(f.ids.slice(0, 2));
      for (const [pk, id, started, last] of [
        [1, "before-read", e0 - 1, r0],
        [1, "read-start", e0, e1],
        [1, "report-start", r0, e1 + 60_000],
        [2, "second-fold-report-end", r1, r1 + 1],
        [2, "read-last", e1 - 1, e1 + 60_000],
        [1, "read-end", e1, e1],
        [3, "not-in-snapshot", r0 + 1, r0 + 100],
        [9999, "foreign-start", r0 + 2, r0 + 1_000],
      ] as const)
        f.insert.run(
          pk,
          pk === 9999 ? "foreign-site" : "s" + pk,
          id,
          "same-session",
          started,
          last,
        );

      const storage = {
        observedPageEntityShard: {
          grain: "session",
          teamId: "tenant",
          siteIds: subject.siteIds,
        },
        time,
      } as const;
      const logicalBuilder = () =>
        new LogicalPlanBuilder({
          subject,
          time,
          scope: resolveAnalyticsScope("session"),
        });
      const compile = (
        domain: "candidate" | "read",
        declareTime: boolean,
        consumeTime: boolean,
        cutoff?: {
          readonly operation: "compare" | "in";
          readonly value: EpochMs;
        },
      ) => {
        const builder = logicalBuilder();
        const source = builder.source("page", {
          temporalDomain: domain,
          relationships: ["page.session"],
          includeOccurrenceTime: declareTime,
        });
        let selected = source;
        if (cutoff) {
          const occurrence = builder.slot(source, "time");
          const isoText = builder.literal(
            new Date(cutoff.value).toISOString(),
            {
              kind: "scalar",
              scalar: "datetime",
            },
          );
          selected = builder.filter(
            source,
            cutoff.operation === "compare"
              ? builder.compare("lt", occurrence, isoText)
              : builder.in(occurrence, [isoText]),
          );
        }
        const name = consumeTime ? "started" : "session";
        builder.output("native-page-clock", selected, [
          { name, slot: consumeTime ? "time" : "relationship:page.session" },
        ]);
        const logical = validateLogicalPlan(builder.finish());
        const output = logical.outputs[0]!;
        const field = output.fields[0]!;
        if (consumeTime) {
          expect(logical.slots.find((s) => s.id === field.slot)).toMatchObject({
            type: { kind: "scalar", scalar: "datetime" },
            nullable: false,
            lineage: {
              kind: "derived",
              operation: "occurrence-time",
              inputs: [],
            },
          });
        }
        const lowerer = new AnalyticsLogicalToDbLowerer(logical, storage);
        const relation = lowerer.projectOutput(lowerer.lower(output), [
          { name, slot: field.slot, ...(consumeTime ? {} : { component: 1 }) },
        ]);
        return compileD1Query(relation);
      };

      const sql = compile("candidate", true, true);
      const fullEvidence = compile("read", true, true);
      expect(sql.bindings).toEqual(["s1", "s2", "tenant", r0, r1]);
      expect(fullEvidence.bindings).toEqual(["s1", "s2", "tenant", e0, e1]);
      for (const query of [sql, fullEvidence]) {
        expect(query.sql.match(/\bFROM\s+"visits"/gi)).toHaveLength(1);
        expect(query.sql).not.toContain("last_activity_at");
        expect(
          explainQueryPlan(db, query).some((detail) =>
            detail.includes("site_pk=? AND started_at>? AND started_at<?"),
          ),
        ).toBe(true);
      }
      const client = createD1DatabaseClient(f.env.DB);
      const starts = async (query: typeof sql) => {
        const { results } = await client.all(query);
        const values = results.map(
          (row) => (row as { started: number }).started,
        );
        expect(values.every(Number.isSafeInteger)).toBe(true);
        return values.sort((a, b) => a - b);
      };
      expect(await starts(sql)).toEqual([r0]);
      const readStarts = await starts(fullEvidence);
      expect(readStarts).toEqual([e0, r0, r1, e1 - 1]);
      // Projection does not silently make ISO-text predicates compatible
      // with an integer carrier in SQLite.
      const factReads = factSql(f.trace).length;
      expect(() =>
        compile("read", true, true, { operation: "compare", value: r0 }),
      ).toThrow(
        "Native Page datetime comparison requires two integer-millisecond operands.",
      );
      expect(() =>
        compile("read", true, true, { operation: "in", value: r0 }),
      ).toThrow(
        "Native Page datetime set membership is outside the current D1 capability set.",
      );
      expect(factSql(f.trace)).toHaveLength(factReads);
      const local = new Intl.DateTimeFormat("en-GB", {
        timeZone: time.reportingTimeZone,
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "shortOffset",
      });
      expect(readStarts.slice(1, 3).map((at) => local.format(at))).toEqual([
        "01:30 GMT-4",
        "01:30 GMT-5",
      ]);

      // Declaration alone does not add a physical column or a bind value.
      const withoutOccurrence = compile("candidate", false, false);
      expect(compile("candidate", true, false)).toEqual(withoutOccurrence);

      for (const entity of ["event", "observation"] as const) {
        const builder = logicalBuilder();
        const source = builder.source(entity, { includeOccurrenceTime: true });
        builder.output("unsupported-occurrence", source, [
          { name: "started", slot: "time" },
        ]);
        const logical = validateLogicalPlan(builder.finish());
        const lowerer = new AnalyticsLogicalToDbLowerer(logical, storage);
        expect(() => lowerer.lower(logical.outputs[0]!)).toThrow(
          "Occurrence-time bindings are outside the current D1 capability set.",
        );
      }
      // The compiled carrier still intersects the canonical tenant at read
      // time; a stored snapshot cannot project a site after it moves.
      db.prepare("UPDATE sites SET team_id='foreign' WHERE id='s2'").run();
      expect(await starts(fullEvidence)).toEqual([e0, r0]);
    } finally {
      db.close();
    }
  });

  it("has an independent migrated SQLite oracle for report-active Sessions and two half-open evidence sides across a DST fold", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 99);
      const r0 = Date.parse("2026-11-01T05:30:00Z") as EpochMs;
      const r1 = Date.parse("2026-11-01T06:30:00Z") as EpochMs;
      const e0 = Date.parse("2026-11-01T05:00:00Z") as EpochMs;
      const e1 = Date.parse("2026-11-01T07:00:00Z") as EpochMs;
      const report = { startMs: r0, endExclusiveMs: r1 };
      const evidence = { startMs: e0, endExclusiveMs: e1 };
      const time = createSemanticTemporalDomains({
        candidate: report,
        read: { kind: "bounded", range: evidence },
        capturedAtMs: e1,
        reportingTimeZone: "America/New_York" as ReportingTimeZone,
      });
      const local = new Intl.DateTimeFormat("en-GB", {
        timeZone: time.reportingTimeZone,
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "shortOffset",
      });
      expect([local.format(r0), local.format(r1)]).toEqual([
        "01:30 GMT-4",
        "01:30 GMT-5",
      ]);

      for (const [sitePk, id, session, started, last] of [
        [1, "a-before-edge", "both", e0, r0 + 1],
        [1, "a-report-edge", "both", r0, r0],
        [1, "a-report-last", "both", r1 - 1, e1],
        [1, "a-after-edge", "both", r1, r1],
        [2, "b-only-active", "both", r0 + 1, e1],
        [2, "b-before-evidence", "both", e0 - 1, r0],
        [2, "b-excluded-evidence-end", "both", e1, e1],
        [1, "early-only", "left", r0 - 1, r0 + 350],
        [1, "left-active", "left", r0, r0],
        [1, "right-active", "right", r1 - 1, r1 - 1],
        [1, "late-only", "right", e1 - 1, e1],
        [1, "absent-report-before", "outside-report", r0 - 1, r0 + 50],
        [1, "absent-report-after", "outside-report", r1, r1],
        [1, "blank-in-report", " ", r0, r0],
        [3, "not-granted", "both", r0, r0],
        [9999, "foreign-before", "both", e0, r0],
        [9999, "foreign-report", "both", r0, r0],
        [9999, "foreign-after", "both", r1, r1],
      ] as const)
        f.insert.run(
          sitePk,
          sitePk === 9999 ? "foreign-site" : "s" + sitePk,
          id,
          session,
          started,
          last,
        );

      // Independent test-only reader, not a production evidence provider.
      // Read physical Visit.starts, then compute the two-domain oracle in
      // ordinary JS; its expected result below is manually enumerated.
      const rows = db
        .prepare(
          `
        SELECT i.site_pk, v.session_id, v.started_at
        FROM visits v JOIN site_identities i ON i.site_pk = v.site_pk
        JOIN sites s ON s.id = i.site_id
        WHERE s.team_id = ? AND s.id IN (?,?) AND v.started_at >= ? AND v.started_at < ?
      `,
        )
        .all("tenant", "s1", "s2", e0, e1) as {
        site_pk: number;
        session_id: string | null;
        started_at: number;
      }[];
      expect(rows).toHaveLength(12);
      const grouped = new Map<string, number[]>();
      for (const row of rows) {
        if (!row.session_id?.trim()) continue;
        const identity = JSON.stringify([row.site_pk, row.session_id]);
        const seen = grouped.get(identity) ?? [];
        grouped.set(identity, [...seen, row.started_at]);
      }
      const oracle = [...grouped]
        .flatMap(([identity, starts]) => {
          const current = starts.filter((time) => r0 <= time && time < r1);
          return current.length
            ? [
                {
                  identity,
                  views: current.length,
                  before: starts.some((time) => time < r0)
                    ? "observed"
                    : "unknown",
                  after: starts.some((time) => time >= r1)
                    ? "observed"
                    : "unknown",
                },
              ]
            : [];
        })
        .sort((left, right) => left.identity.localeCompare(right.identity));
      expect(oracle).toEqual([
        {
          identity: '[1,"both"]',
          views: 2,
          before: "observed",
          after: "observed",
        },
        {
          identity: '[1,"left"]',
          views: 1,
          before: "observed",
          after: "unknown",
        },
        {
          identity: '[1,"right"]',
          views: 1,
          before: "unknown",
          after: "observed",
        },
        {
          identity: '[2,"both"]',
          views: 1,
          before: "unknown",
          after: "unknown",
        },
      ]);

      const { subject, context } = scope(f.ids.slice(0, 2));
      expect(factSql(f.trace)).toHaveLength(0);
      const unchanged = await readObservedSessionFacts(
        f.env,
        context,
        subject,
        { ...time, read: { kind: "bounded", range: report } },
      );
      expect(unchanged).toMatchObject({
        evidence: "report-only",
        outsideReport: "unknown",
        facts: expect.arrayContaining(
          oracle.map(({ identity, views }) => ({
            identity: JSON.parse(identity),
            viewsInReport: views,
          })),
        ),
      });
      expect(unchanged.facts).toHaveLength(4);
      expect(factSql(f.trace)).toHaveLength(1);

      const expanded = await readObservedSessionEvidenceFacts(
        f.env,
        context,
        subject,
        time,
      );
      const expected = oracle.map(({ identity, views, before, after }) => ({
        identity: JSON.parse(identity),
        viewsInReport: views,
        beforeReport: before,
        afterReport: after,
      }));
      expect(expanded).toMatchObject({
        grain: "session",
        source: "raw",
        report,
        evidence: "bounded",
        evidenceWindow: evidence,
        outsideEvidence: "unknown",
        facts: expect.arrayContaining(expected),
      });
      expect(expanded.facts).toHaveLength(4);
      expect(factSql(f.trace)).toHaveLength(2);
      const query = factSql(f.trace).at(-1)!;
      expect(query.match(/\bFROM\s+"visits"/gi)).toHaveLength(1);
      expect(query).not.toContain("last_activity_at");
      const bindings = f.trace.bindings[f.trace.preparedSql.indexOf(query)]!;
      expect(bindings).toEqual(
        expect.arrayContaining([r0, r1, e0, e1, 20_001]),
      );
      expect(bindings.filter((item) => typeof item === "string")).toEqual([
        "s1",
        "s2",
        "tenant",
      ]);

      f.insert.run(99, "s99", "same-key-before-later-shard", "both", e0, r0);
      f.insert.run(99, "s99", "same-key-on-later-shard", "both", r0, r0);
      for (const [ids, match, reads] of [
        [["s1"], expected.filter((fact) => fact.identity[0] === 1), 1],
        [f.ids.slice(0, 51).filter((id) => id !== "s3"), expected, 1],
        [
          f.ids,
          [
            ...expected,
            {
              identity: [3, "both"],
              viewsInReport: 1,
              beforeReport: "unknown",
              afterReport: "unknown",
            },
            {
              identity: [99, "both"],
              viewsInReport: 1,
              beforeReport: "observed",
              afterReport: "unknown",
            },
          ],
          2,
        ],
      ] as const) {
        const selectedScope = scope(ids);
        const beforeReads = factSql(f.trace).length;
        const partitioned = await readObservedSessionEvidenceFacts(
          f.env,
          selectedScope.context,
          selectedScope.subject,
          time,
        );
        expect(partitioned.facts).toEqual(expect.arrayContaining([...match]));
        expect(partitioned.facts).toHaveLength(match.length);
        expect(factSql(f.trace).length - beforeReads).toBe(reads);
      }

      // Revocation never reuses the previously compiled authorized snapshot.
      const beforeRevocation = factSql(f.trace).length;
      db.prepare("UPDATE sites SET team_id='foreign' WHERE id='s2'").run();
      await expect(
        readObservedSessionEvidenceFacts(f.env, context, subject, time),
      ).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(factSql(f.trace)).toHaveLength(beforeRevocation);
    } finally {
      db.close();
    }
  });

  it("reserves the exact expanded physical budget and charges 20,001 Pages outside report across shards", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 2305);
      const report = {
        startMs: (from + 1) as EpochMs,
        endExclusiveMs: (to - 1) as EpochMs,
      };
      const expanded = createSemanticTemporalDomains({
        candidate: report,
        read: { kind: "bounded", range: time.candidate },
        reportingTimeZone: time.reportingTimeZone,
        capturedAtMs: time.capturedAtMs,
      });
      const { subject: small, context: smallContext } = scope(
        f.ids.slice(0, 2),
      );
      const sample = compileObservedSessionEvidenceShard(
        { ...small, teamId: "tenant" as TeamId },
        expanded,
        small.siteIds.slice(0, 1),
        OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
      );
      const width = D1_MAX_BOUND_PARAMETERS - (sample.bindings!.length - 1);
      const atCapacity = 24 * width;
      const read = (ids: readonly string[]) => {
        const { subject, context } = scope(ids);
        return readObservedSessionEvidenceFacts(
          f.env,
          context,
          subject,
          expanded,
        );
      };
      await expect(read(f.ids.slice(0, atCapacity + 1))).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      await expect(
        readObservedSessionEvidenceFacts(
          f.env,
          teamQueryContext("tenant", "private-dashboard", ["s1"]),
          small,
          expanded,
        ),
      ).rejects.toMatchObject({ domainError: { kind: "not-found" } });
      await expect(
        readObservedSessionEvidenceFacts(f.env, smallContext, small, expanded, {
          signal: AbortSignal.abort(),
        }),
      ).rejects.toMatchObject({ domainError: { kind: "request-cancelled" } });
      await expect(
        readObservedSessionEvidenceFacts(
          f.env,
          {
            ...smallContext,
            policy: {
              ...smallContext.policy,
              limits: {
                ...smallContext.policy.limits,
                maxRangeMs: report.endExclusiveMs - report.startMs,
              },
            },
          },
          small,
          expanded,
        ),
      ).rejects.toMatchObject({
        domainError: { kind: "range-not-supported", reason: "too-wide" },
      });
      expect(factSql(f.trace)).toHaveLength(0);

      await expect(read(f.ids.slice(0, atCapacity))).resolves.toMatchObject({
        facts: [],
      });
      const full = factSql(f.trace);
      expect(full).toHaveLength(24);
      expect(
        full.every(
          (sql) =>
            sql.match(/\bFROM\s+"visits"/gi)?.length === 1 &&
            Buffer.byteLength(sql, "utf8") <= D1_MAX_SQL_UTF8_BYTES,
        ),
      ).toBe(true);
      expect(Math.max(...f.trace.bindings.map((binds) => binds.length))).toBe(
        D1_MAX_BOUND_PARAMETERS,
      );

      db.prepare(
        `
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<19999)
        INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname)
        SELECT 1,'s1','outside-only-'||n,'','visitor','/',?1,?2,'complete','fixture.example.test' FROM ids
      `,
      ).run(from, report.startMs);
      f.insert.run(
        99,
        "s99",
        "after-at-budget",
        "outside-report",
        report.endExclusiveMs,
        to,
      );
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      await expect(read(f.ids.slice(0, 99))).resolves.toMatchObject({
        facts: [],
      });
      expect(factSql(f.trace)).toHaveLength(2);
      f.insert.run(
        99,
        "s99",
        "after-past-budget",
        "outside-report",
        report.endExclusiveMs,
        to,
      );
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      await expect(read(f.ids.slice(0, 99))).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      const overflow = factSql(f.trace);
      expect(overflow).toHaveLength(2);
      expect(
        f.trace.bindings[f.trace.preparedSql.indexOf(overflow[1]!)],
      ).toContain(2);
    } finally {
      db.close();
    }
  });

  it("rejects malformed phase and domain before opening the expanded carrier", () => {
    const { subject } = scope(["s1", "s2"]);
    const report = {
      startMs: (from + 1) as EpochMs,
      endExclusiveMs: (to - 1) as EpochMs,
    };
    const expanded = createSemanticTemporalDomains({
      candidate: report,
      read: { kind: "bounded", range: time.candidate },
      reportingTimeZone: time.reportingTimeZone,
      capturedAtMs: time.capturedAtMs,
    });
    const plan = (start: EpochMs, left: "lt" | "gte" = "lt") => {
      const builder = new LogicalPlanBuilder({
        subject,
        time: expanded,
        scope: resolveAnalyticsScope("session"),
      });
      const page = builder.source("page", {
        temporalDomain: "read",
        relationships: ["page.session"],
        includeOccurrenceTime: true,
      });
      const bounded = builder.limit(page, 11);
      const occurrence = builder.slot(bounded, "time");
      const iso = (at: EpochMs) =>
        builder.literal(new Date(at).toISOString(), {
          kind: "scalar",
          scalar: "datetime",
        });
      const grouped = builder.aggregate(
        bounded,
        {
          session: builder.slot(bounded, "relationship:page.session"),
          before: builder.compare(left, occurrence, iso(start)),
          after: builder.compare("gte", occurrence, iso(report.endExclusiveMs)),
        },
        [{ kind: "count-rows", name: "rawRows" }],
      );
      builder.output("expanded-proof", grouped, [
        { name: "key", slot: "session" },
        { name: "before", slot: "before" },
        { name: "after", slot: "after" },
        { name: "raw", slot: "rawRows" },
      ]);
      return validateLogicalPlan(builder.finish());
    };
    const storage = {
      observedPageEntityShard: {
        grain: "session",
        teamId: "tenant",
        siteIds: subject.siteIds,
        evidence: "expanded-session",
      },
      time: expanded,
    } as const;
    for (const logical of [plan(from), plan(report.startMs, "gte")])
      expect(() =>
        new AnalyticsLogicalToDbLowerer(logical, storage).lower(
          logical.outputs[0]!,
        ),
      ).toThrow("Expected the canonical Session report boundary predicate.");
    const valid = plan(report.startMs);
    // A second carrier must not be admitted by the physical mode.
    const multipleCarriers = {
      ...valid,
      nodes: [...valid.nodes, valid.nodes[0]!],
    };
    expect(
      () => new AnalyticsLogicalToDbLowerer(multipleCarriers, storage),
    ).toThrow(
      "Expanded Session evidence requires one bounded native Page carrier.",
    );
    expect(
      () => new AnalyticsLogicalToDbLowerer(valid, { ...storage, time }),
    ).toThrow(
      "Expanded Session evidence requires the same authorized bounded Page domain.",
    );
    expect(
      () =>
        new AnalyticsLogicalToDbLowerer(valid, {
          ...storage,
          observedPageEntityShard: {
            ...storage.observedPageEntityShard,
            siteIds: ["foreign-site"],
          },
        }),
    ).toThrow(
      "Expanded Session evidence requires the same authorized bounded Page domain.",
    );
  });

  const pagePath = {
    field: "page.path",
    operator: "eq",
    value: " /target ",
  } as const;

  function observedHistogramScope(ids: readonly string[]) {
    const { context, subject } = scope(ids);
    return {
      subject,
      context: {
        ...context,
        policy: {
          ...context.policy,
          allowedOperations: new Set(["explore"] as const),
          allowedDimensions: new Set<never>(),
          allowedFilters: new Set<never>(),
          allowedDetails: new Set<never>(),
          cursorPagination: false,
        },
      },
    };
  }

  it("bounds Page/Event conversion across site shards and never substitutes a partial or revoked population", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 94);
      // This is a legitimate new site with no persisted facts/identity yet.
      db.prepare("DELETE FROM site_identities WHERE site_id='s91'").run();
      const sites = f.ids;
      const { subject, context } = observedHistogramScope(sites);
      const make = (
        request: { capturedAtMs: number; signal?: AbortSignal },
        sel = subject,
        auth = context,
      ) =>
        preparePrivateCanvasPageEventConversion(
          f.env,
          sel,
          auth,
          time,
          request,
          "signup",
        );
      const seed = db.prepare(
        "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,visitor_id,node_count,payload_bytes) SELECT s.site_pk,?1,n.id,?2,?3,'browser',?4,?5,1,2 FROM site_identities s JOIN event_names n ON n.site_pk=s.site_pk AND n.name='signup' WHERE s.site_id=?6",
      );
      db.exec(
        "INSERT INTO event_names(site_pk,name) SELECT site_pk,'signup' FROM site_identities WHERE site_id IN ('s1','s2','foreign-site')",
      );
      f.insert.run(1, "s1", "v-a", "s", from, to);
      f.insert.run(2, "s2", "v-b", "s", from, to);
      f.insert.run(3, "s3", "v-c", "s", from, to);
      f.insert.run(9999, "foreign-site", "v-foreign", "s", from, to);
      for (const [id, at, link, visitor, site] of [
        ["same", from, "v-a", null, "s1"],
        ["again", from + 1, null, "same-visitor", "s1"],
        ["same", from, null, "same-visitor", "s2"],
        ["standalone", from, null, null, "s2"],
        ["wrong-site", from, "v-c", null, "s2"],
        ["named-only", from, null, "unseen-here", "s2"],
        ["at-end", to, null, "same-visitor", "s1"],
        ["forbidden", from, "v-foreign", null, "foreign-site"],
      ] as const)
        seed.run({ 1: id, 2: at, 3: to + 5, 4: link, 5: visitor, 6: site });
      const exec = { capturedAtMs: to };
      const facts = () =>
        f.trace.preparedSql.filter((s) => s.includes("converted AS ("));
      const planned = make(exec);
      expect(planned.plannedFactStatements).toBe(2);
      expect(facts()).toHaveLength(0);
      await expect(planned.execute()).resolves.toEqual({
        status: "observed",
        eventCount: 6,
        observedPageVisitors: 3,
        convertedPageVisitors: 2,
        conversionRate: 2 / 3,
        countsPrecision: "exact",
        ratePrecision: "binary64",
      });
      expect(facts()).toHaveLength(2);
      for (const [index, s] of f.trace.preparedSql.entries())
        if (s.includes("converted AS (")) {
          expect(f.trace.bindings[index]!.length).toBeLessThanOrEqual(
            D1_MAX_BOUND_PARAMETERS,
          );
          expect(Buffer.byteLength(s)).toBeLessThanOrEqual(
            D1_MAX_SQL_UTF8_BYTES,
          );
          // Rule out scanning all tenants' events merely to find a few matching IDs.
          const plan = db
            .prepare("EXPLAIN QUERY PLAN " + s)
            .all(
              ...f.trace.bindings[index]!.map(
                (x) => x as string | number | null,
              ),
            )
            .map((r) => String(r.detail))
            .join("\n");
          expect(plan).toContain("idx_visits_site_pk_started_at");
          expect(plan).toContain("idx_events_site_name_time");
          expect(plan).not.toMatch(/SCAN e(?:\s|$)/m);
        }
      // Each shard consumes one of the same 24 physical admissions, including this plan.
      for (let i = 0; i < 11; i++)
        expect(make(exec).plannedFactStatements).toBe(2);
      await expect(
        Promise.resolve().then(() => make(exec)),
      ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
      expect(facts()).toHaveLength(2);
      const cancel = new AbortController();
      const interrupted = make({ capturedAtMs: to, signal: cancel.signal });
      cancel.abort();
      await expect(interrupted.execute()).rejects.toMatchObject({
        domainError: { kind: "request-cancelled" },
      });
      expect(facts()).toHaveLength(2);
      // A directory snapshot looked valid at preflight; a site moves to another
      // tenant before the read and cannot become an empty successful population.
      const stale = make({ capturedAtMs: to });
      db.prepare("UPDATE sites SET team_id='foreign' WHERE id='s1'").run();
      await expect(stale.execute()).rejects.toMatchObject({
        domainError: { kind: "not-found" },
      });
    } finally {
      db.close();
    }
  });

  it("qualifies registered path on each bounded Page, not entire Session/Visitor, with 1/2/50/99 exact scopes", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 99);
      const seed = db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
      ) SELECT site_pk,site_id,?1,?2,?3,?4,?5,?5,'complete','fixture.example.test'
        FROM site_identities WHERE site_id=?6`);
      for (const [id, session, visitor, path, at, site] of [
        ["kept-first", "same-session", "same-visitor", "/target", from, "s1"],
        [
          "kept-second",
          "same-session",
          "same-visitor",
          " /target ",
          from + 1,
          "s1",
        ],
        [
          "unqualified-page-of-qualifying-session",
          "same-session",
          "same-visitor",
          "/Target",
          from + 2,
          "s1",
        ],
        [
          "unqualified-session-of-qualifying-visitor",
          "other",
          "same-visitor",
          "/elsewhere",
          from,
          "s1",
        ],
        [
          "unqualified-visitor",
          "elsewhere-only",
          "elsewhere-only",
          "/target-suffix",
          from,
          "s1",
        ],
        ["without-session", " ", "no-session-visitor", "/target", from, "s1"],
        ["without-either", "", "", "/target", from, "s1"],
        ["before-start", "before", "before", "/target", from - 1, "s1"],
        ["exclusive-end", "exclusive", "exclusive", "/target", to, "s1"],
        ["local-twin", "same-session", "same-visitor", "/target", from, "s2"],
        [
          "later-shard",
          "same-session",
          "same-visitor",
          "/target",
          to - 1,
          "s99",
        ],
        [
          "foreign",
          "same-session",
          "same-visitor",
          "/target",
          from,
          "foreign-site",
        ],
      ] as const)
        seed.run(id, session, visitor, path, at, site);

      for (const count of [1, 2, 50, 99]) {
        const { subject, context } = observedHistogramScope(
          f.ids.slice(0, count),
        );
        const additionalSites = count === 99 ? 2 : count >= 2 ? 1 : 0;
        f.trace.preparedSql.length = 0;
        f.trace.bindings.length = 0;
        const session = prepareInternalObservedPagePathHistogram(
          "session",
          f.env,
          subject,
          context,
          time,
          {},
          pagePath,
        );
        const visitor = prepareInternalObservedPagePathHistogram(
          "visitor",
          f.env,
          subject,
          context,
          time,
          {},
          pagePath,
        );
        for (const plan of [session, visitor])
          expect(plan.plannedFactStatements).toBe(count === 99 ? 2 : 1);
        expect(factSql(f.trace)).toHaveLength(0);
        await expect(session.execute()).resolves.toEqual({
          status: "observed",
          observedCount: 1 + additionalSites,
          buckets: { one: additionalSites, two: 1, threeToFive: 0, sixPlus: 0 },
        });
        await expect(visitor.execute()).resolves.toEqual({
          status: "observed",
          observedCount: 2 + additionalSites,
          buckets: { zero: 1, one: 1 + additionalSites, two: 0, threePlus: 0 },
        });
        const statements = factSql(f.trace);
        expect(statements).toHaveLength(count === 99 ? 4 : 2);
        for (const query of statements) {
          expect(query.match(/\bFROM\s+"visits"/gi)).toHaveLength(1);
          expect(query).not.toContain("events");
          expect(Buffer.byteLength(query, "utf8")).toBeLessThanOrEqual(
            D1_MAX_SQL_UTF8_BYTES,
          );
          const bindings =
            f.trace.bindings[f.trace.preparedSql.indexOf(query)]!;
          expect(bindings.length).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
          expect(bindings).toContain("/target");
        }
      }

      const { subject, context } = observedHistogramScope(f.ids.slice(0, 2));
      const compileSubject = { ...subject, teamId: "tenant" as TeamId };
      const projection = compileObservedPageEntityHistogramShard(
        "visitor",
        compileSubject,
        time,
        subject.siteIds,
        OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
        { ...pagePath, value: "/target" },
      );
      const numericRow = await createD1DatabaseClient(f.env.DB).first(
        projection,
      );
      expect(numericRow).toEqual({
        candidate_pages: 8,
        zero: 1,
        one: 2,
        two: 0,
        threePlus: 0,
      });
      const accessPlan = explainQueryPlan(db, projection);
      expect(
        accessPlan.some((detail) =>
          detail.includes("site_pk=? AND started_at>? AND started_at<?"),
        ),
      ).toBe(true);

      await expect(
        prepareInternalObservedPagePathHistogram(
          "session",
          f.env,
          subject,
          context,
          time,
          {},
          { ...pagePath, value: "/Target" },
        ).execute(),
      ).resolves.toEqual({
        status: "observed",
        observedCount: 1,
        buckets: { one: 1, two: 0, threeToFive: 0, sixPlus: 0 },
      });
      await expect(
        prepareInternalObservedPagePathHistogram(
          "visitor",
          f.env,
          subject,
          context,
          time,
          {},
          { ...pagePath, value: "/not-observed" },
        ).execute(),
      ).resolves.toEqual({
        status: "empty",
        reason: "no_observed_visitors",
        observedCount: 0,
        buckets: null,
      });
      // The unfiltered projection remains the old intent: the other Page
      // contributes Views and the other Session contributes to its Visitor.
      await expect(
        preparePrivateCanvasObservedHistogram(
          "session",
          f.env,
          subject,
          context,
          time,
          {},
        ).execute(),
      ).resolves.toEqual({
        status: "observed",
        observedCount: 4,
        buckets: { one: 3, two: 0, threeToFive: 1, sixPlus: 0 },
      });
      await expect(
        preparePrivateCanvasObservedHistogram(
          "visitor",
          f.env,
          subject,
          context,
          time,
          {},
        ).execute(),
      ).resolves.toEqual({
        status: "observed",
        observedCount: 4,
        buckets: { zero: 1, one: 2, two: 1, threePlus: 0 },
      });
    } finally {
      db.close();
    }
  });

  it("admits exactly a ninety-day report and distinguishes an empty qualified Session set from measured zero bands", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 2);
      const { context, subject } = observedHistogramScope(f.ids);
      const apiContext: QueryContext = {
        ...context,
        policy: {
          ...context.policy,
          audience: "api-v1",
          cursorPagination: true,
        },
      };
      const ceiling = (from + 90 * 86_400_000) as EpochMs;
      const bounded = (end: EpochMs, evidenceStart = from) => {
        const candidate = { startMs: from, endExclusiveMs: end };
        return createSemanticTemporalDomains({
          candidate,
          read: {
            kind: "bounded",
            range: { startMs: evidenceStart, endExclusiveMs: end },
          },
          capturedAtMs: end,
          reportingTimeZone: time.reportingTimeZone,
        });
      };
      const atCeiling = bounded(ceiling);
      const equality = {
        field: "page.path",
        operator: "eq",
        value: " /Evidence ",
      } as const;
      const page = db.prepare(`
        INSERT INTO visits (
          site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, 'complete', 'fixture.example.test')
      `);
      page.run(
        1,
        "s1",
        "matching-no-session",
        " ",
        "known-visitor",
        "/Evidence",
        from,
      );
      page.run(
        2,
        "s2",
        "mixed-case",
        "actual-session",
        "other-visitor",
        "/evidence",
        ceiling - 1,
      );
      page.run(
        2,
        "s2",
        "exclusive-report-end",
        "not-in-report",
        "not-in-report",
        "/Evidence",
        ceiling,
      );
      page.run(
        9999,
        "foreign-site",
        "irrelevant-team",
        "foreign-session",
        "foreign-visitor",
        "/Evidence",
        from,
      );
      const matched = db
        .prepare(
          `
        SELECT count(DISTINCT CASE WHEN trim(session_id) <> '' THEN session_id END) AS sessions,
               count(DISTINCT visitor_id) AS visitors
        FROM visits
        WHERE site_pk IN (1, 2) AND started_at >= ? AND started_at < ?
          AND pathname = '/Evidence' COLLATE BINARY
      `,
        )
        .get(from, ceiling);
      expect(matched).toEqual({ sessions: 0, visitors: 1 });

      const session = (
        range: SemanticTemporalDomains,
        selection: ObservedPagePathEquality = equality,
      ) =>
        prepareScopedApiObservedHistogram(
          "session",
          f.env,
          subject,
          apiContext,
          range,
          {},
          selection,
        );
      expect(() => session(bounded((ceiling + 1) as EpochMs))).toThrowError(
        expect.objectContaining({
          domainError: { kind: "query-cost-exceeded", cost: 10_000 },
        }),
      );
      expect(() =>
        session(bounded(ceiling, (from - 1) as EpochMs)),
      ).toThrowError(
        expect.objectContaining({
          domainError: {
            kind: "invalid-input",
            issues: [
              {
                path: "query.timeRange",
                code: "session_facts_report_equals_evidence",
              },
            ],
          },
        }),
      );
      expect(factSql(f.trace)).toHaveLength(0);

      const emptySessions = session(atCeiling);
      const visitsWithoutSessions = prepareScopedApiObservedHistogram(
        "visitor",
        f.env,
        subject,
        apiContext,
        atCeiling,
        {},
        equality,
      );
      const otherCase = session(atCeiling, { ...equality, value: "/evidence" });
      expect(emptySessions.plannedFactStatements).toBe(1);
      expect(visitsWithoutSessions.plannedFactStatements).toBe(1);
      expect(otherCase.plannedFactStatements).toBe(1);
      expect(factSql(f.trace)).toHaveLength(0);
      await expect(emptySessions.execute()).resolves.toEqual({
        status: "empty",
        reason: "no_observed_sessions",
        observedCount: 0,
        buckets: null,
      });
      await expect(visitsWithoutSessions.execute()).resolves.toEqual({
        status: "observed",
        observedCount: 1,
        buckets: { zero: 1, one: 0, two: 0, threePlus: 0 },
      });
      await expect(otherCase.execute()).resolves.toEqual({
        status: "observed",
        observedCount: 1,
        buckets: { one: 1, two: 0, threeToFive: 0, sixPlus: 0 },
      });
      expect(factSql(f.trace)).toHaveLength(3);
      expect(
        factSql(f.trace).every(
          (statement) => !/\bJOIN\s+"?events\b/i.test(statement),
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("reaggregates sealed observed Session fixed bands from real SQLite into a truthful internal DAG table", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 99);
      db.exec(`INSERT INTO sites(id,team_id,name,domain)
        VALUES ('fresh','tenant','Fresh','fresh.example.test');`);
      for (const [site, name, observed] of [
        [1, "same-session", 2],
        [1, "one-page", 1],
        [2, "same-session", 3],
        [99, "same-session", 6],
      ] as const) {
        for (let i = 0; i < observed; i++) {
          // 05:30Z and 06:30Z are distinct traversals of 01:30 local.
          const at = from + (name === "one-page" ? 0 : 30 + 60 * i) * 60_000;
          f.insert.run(
            site,
            `s${site}`,
            `p-${site}-${name}-${i}`,
            name,
            at,
            at,
          );
        }
      }
      f.insert.run(1, "s1", "before", "same-session", from - 1, from);
      f.insert.run(1, "s1", "exclusive", "same-session", to, to);
      f.insert.run(4, "s4", "blank", " ", from, from);
      f.insert.run(9999, "foreign-site", "foreign", "same-session", from, from);
      expect(
        db
          .prepare("SELECT site_pk FROM site_identities WHERE site_id='fresh'")
          .get(),
      ).toBeUndefined();
      const node = {
        id: "merged",
        kind: "reaggregate" as const,
        inputs: ["histogram"],
        params: { fieldId: "observedSessions", as: "sessions" },
      };
      expect(canvasTransformSchema.safeParse(node).success).toBe(false);

      for (const [ids, expected, statements] of [
        [[], [0, 0, 0, 0], 0],
        [["s4"], [0, 0, 0, 0], 1],
        [["fresh"], [0, 0, 0, 0], 1],
        [["s1"], [1, 1, 0, 0], 1],
        [["s1", "s2", "fresh"], [1, 1, 1, 0], 1],
        [f.ids.slice(0, 50), [1, 1, 1, 0], 2],
        [[...f.ids].reverse(), [1, 1, 1, 1], 3],
      ] as const) {
        const { subject, context } = observedHistogramScope(ids);
        f.trace.preparedSql.length = 0;
        f.trace.bindings.length = 0;
        const source = await readScopedObservedHistogramPartitionsFromD1(
          "session",
          f.env,
          context,
          subject,
          time,
          "histogram",
        );
        const queries = factSql(f.trace);
        expect(queries).toHaveLength(statements);
        if (ids.length === 99)
          expect(
            queries.map(
              (sql) =>
                f.trace.bindings[f.trace.preparedSql.indexOf(sql)]!.length,
            ),
          ).toEqual([99, 99, 57]);
        for (const sql of queries) {
          expect(sql.match(/\bFROM\s+"visits"/gi)).toHaveLength(1);
          expect(sql).toContain("sealed_sites");
          expect(sql).not.toMatch(/\bFROM\s+"events"/i);
          const bindings = f.trace.bindings[f.trace.preparedSql.indexOf(sql)]!;
          expect(bindings.length).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
          expect(Buffer.byteLength(sql, "utf8")).toBeLessThanOrEqual(
            D1_MAX_SQL_UTF8_BYTES,
          );
          expect(
            explainQueryPlan(db, { sql, bindings }).some((item) =>
              item.includes("site_pk=? AND started_at>? AND started_at<?"),
            ),
          ).toBe(true);
        }
        expect(JSON.stringify(source)).toBe("{}");
        expect(JSON.stringify(source.table)).not.toContain("same-session");
        const queryCount = f.trace.preparedSql.length;
        const result = executeInternalScopedMetricDag(source, [node]);
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.issue.message);
        const table = result.datasets.get("merged")!;
        expect(table.metadata).toMatchObject({
          completeness: "complete",
          precision: "exact",
          provenance: "derived",
          grain: "fixed-session-band",
          window: { fromMs: from, toMs: to, timeZone: "America/New_York" },
        });
        expect(table.columns.map(({ id }) => id)).toEqual([
          "band",
          "minimum",
          "maximumInclusive",
          "sessions",
        ]);
        expect(table.columns[3]).toMatchObject({
          type: "integer",
          unit: "count",
          additivity: "non-additive",
        });
        expect(f.trace.preparedSql).toHaveLength(queryCount);

        if (ids.length) {
          const oracle = db
            .prepare(
              `WITH page_sessions AS (
            SELECT site_pk, session_id, COUNT(*) AS n FROM visits
            WHERE site_pk IN (
              SELECT site_pk FROM site_identities WHERE site_id IN (${ids.map(() => "?").join(",")})
            ) AND started_at >= ? AND started_at < ? AND trim(COALESCE(session_id,'')) <> ''
            GROUP BY site_pk, session_id
          )
          SELECT count(*) FILTER (WHERE n = 1) AS a,
                 count(*) FILTER (WHERE n = 2) AS b,
                 count(*) FILTER (WHERE n BETWEEN 3 AND 5) AS c,
                 count(*) FILTER (WHERE n >= 6) AS d FROM page_sessions`,
            )
            .get(...ids, from, to)!;
          expect(Object.values(oracle)).toEqual(expected);
        }
        if (!expected.some(Boolean)) expect(table.rows).toEqual([]);
        else {
          expect(table.rows.map((row) => row.values.sessions)).toEqual(
            expected.map(datasetValue),
          );
          expect(table.rows.map((row) => row.values.maximumInclusive)).toEqual(
            [1, 2, 5, null].map(datasetValue),
          );
        }
      }

      // The existing private result remains unchanged and does not return state.
      const selected = observedHistogramScope(["s1", "s2", "fresh"]);
      await expect(
        preparePrivateCanvasObservedHistogram(
          "session",
          f.env,
          selected.subject,
          selected.context,
          time,
          {},
        ).execute(),
      ).resolves.toEqual({
        status: "observed",
        observedCount: 3,
        buckets: { one: 1, two: 1, threeToFive: 1, sixPlus: 0 },
      });
      const compiled = compileObservedPageEntityHistogramShard(
        "session",
        { ...selected.subject, teamId: "tenant" as TeamId },
        time,
        selected.subject.siteIds,
        OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
        undefined,
        true,
      );
      expect(
        await createD1DatabaseClient(f.env.DB).first(compiled),
      ).toMatchObject({
        sealed_sites: 3,
        one: 1,
        two: 1,
        threeToFive: 1,
        sixPlus: 0,
      });
      db.prepare("UPDATE sites SET team_id='foreign' WHERE id='s2'").run();
      expect(
        await createD1DatabaseClient(f.env.DB).first(compiled),
      ).toMatchObject({
        sealed_sites: 2,
        two: 1,
        threeToFive: 0,
      });
      f.trace.preparedSql.length = 0;
      await expect(
        readScopedObservedHistogramPartitionsFromD1(
          "session",
          f.env,
          selected.context,
          selected.subject,
          time,
          "histogram",
        ),
      ).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(factSql(f.trace)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("rejects incomplete fixed-band sources, extra evidence, and exhausted true raw budgets", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 960);
      const { subject, context } = observedHistogramScope(["s1"]);
      const extended = createSemanticTemporalDomains({
        ...time,
        read: {
          kind: "bounded",
          range: { startMs: (from - 1) as EpochMs, endExclusiveMs: to },
        },
      });
      await expect(
        readScopedObservedHistogramPartitionsFromD1(
          "session",
          f.env,
          context,
          subject,
          extended,
          "histogram",
        ),
      ).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [{ code: "session_facts_report_equals_evidence" }],
        },
      });
      const tooMany = observedHistogramScope([...f.ids, "s961"]);
      await expect(
        readScopedObservedHistogramPartitionsFromD1(
          "session",
          f.env,
          tooMany.context,
          tooMany.subject,
          time,
          "histogram",
        ),
      ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
      expect(factSql(f.trace)).toHaveLength(0);

      const boundary = observedHistogramScope(f.ids);
      const empty = await readScopedObservedHistogramPartitionsFromD1(
        "session",
        f.env,
        boundary.context,
        boundary.subject,
        time,
        "histogram",
      );
      expect(empty.table.rows).toHaveLength(0);
      expect(factSql(f.trace)).toHaveLength(24);
      expect(
        factSql(f.trace).every(
          (sql) =>
            f.trace.bindings[f.trace.preparedSql.indexOf(sql)]!.length === 99,
        ),
      ).toBe(true);
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;

      for (let i = 0; i <= OBSERVED_PAGE_ENTITY_MAX_CANDIDATES; i++)
        f.insert.run(1, "s1", `blank-${i}`, " ", from, from);
      await expect(
        readScopedObservedHistogramPartitionsFromD1(
          "session",
          f.env,
          context,
          subject,
          time,
          "histogram",
        ),
      ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
      expect(factSql(f.trace)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("reaggregates the sealed site-local Visitor's distinct observed Session counts without mixing the Session grain", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 960);
      db.exec(`INSERT INTO sites(id,team_id,name,domain)
        VALUES ('fresh','tenant','Fresh','fresh.example.test');`);
      const add = db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
      ) VALUES (?,?,?,?,?,'/',?,?,'complete','fixture.example.test')`);
      for (const [site, page, visitor, session, at] of [
        [1, "zero", "shared-visitor", " ", from],
        [1, "one-first", "v-one", "shared-session", from + 30 * 60_000],
        [1, "one-fold-copy", "v-one", "shared-session", from + 90 * 60_000],
        [2, "two-first", "shared-visitor", "shared-session", from],
        [2, "two-second", "shared-visitor", "another-session", from + 1],
        [3, "zero-only", "v-zero", "", from],
        [99, "more-first", "shared-visitor", "shared-session", from],
        [99, "more-second", "shared-visitor", "another-session", from + 1],
        [99, "more-third", "shared-visitor", "third-session", from + 2],
        [99, "no-visitor", " ", "not-attributed", from + 3],
        [1, "exclusive", "shared-visitor", "after-report", to],
        [2, "before", "shared-visitor", "before-report", from - 1],
        [9999, "foreign", "shared-visitor", "not-granted", from],
      ] as const)
        add.run(
          site,
          site === 9999 ? "foreign-site" : `s${site}`,
          page,
          session,
          visitor,
          at,
          at,
        );

      const node = {
        id: "merged",
        kind: "reaggregate" as const,
        inputs: ["bands"],
        params: { fieldId: "observedVisitors", as: "visitors" },
      };
      expect(canvasTransformSchema.safeParse(node).success).toBe(false);
      for (const [ids, expected, statements] of [
        [[], [0, 0, 0, 0], 0],
        [["fresh"], [0, 0, 0, 0], 1],
        [["s1"], [1, 1, 0, 0], 1],
        [["s1", "s2"], [1, 1, 1, 0], 1],
        [["s3"], [1, 0, 0, 0], 1],
        [f.ids.slice(0, 50), [2, 1, 1, 0], 2],
        [f.ids.slice(0, 99).reverse(), [2, 1, 1, 1], 3],
        [f.ids, [2, 1, 1, 1], 24],
      ] as const) {
        const { subject, context } = observedHistogramScope(ids);
        f.trace.preparedSql.length = 0;
        f.trace.bindings.length = 0;
        const proof = await readScopedObservedHistogramPartitionsFromD1(
          "visitor",
          f.env,
          context,
          subject,
          time,
          "bands",
        );
        const queries = factSql(f.trace);
        expect(queries).toHaveLength(statements);
        expect(
          queries.every(
            (sql) => sql.match(/\bFROM\s+"visits"/gi)?.length === 1,
          ),
        ).toBe(true);
        const factBindings = queries.map(
          (sql) => f.trace.bindings[f.trace.preparedSql.indexOf(sql)]!.length,
        );
        expect(factBindings.every((n) => n <= D1_MAX_BOUND_PARAMETERS)).toBe(
          true,
        );
        if (ids.length === 99) {
          expect(factBindings).toEqual([99, 99, 57]);
          for (const sql of queries) {
            const bindings =
              f.trace.bindings[f.trace.preparedSql.indexOf(sql)]!;
            expect(
              explainQueryPlan(db, { sql, bindings }).some((detail) =>
                detail.includes("site_pk=? AND started_at>? AND started_at<?"),
              ),
            ).toBe(true);
          }
        }
        if (ids.length === 960)
          expect(factBindings).toEqual(Array.from({ length: 24 }, () => 99));
        expect(
          queries.every(
            (sql) => Buffer.byteLength(sql, "utf8") <= D1_MAX_SQL_UTF8_BYTES,
          ),
        ).toBe(true);
        expect(Object.isFrozen(proof.table.columns)).toBe(true);
        expect(JSON.stringify(proof)).toBe("{}");
        expect(JSON.stringify(proof.table)).not.toContain("shared-visitor");
        const result = executeInternalScopedMetricDag(proof, [node]);
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error(result.issue.message);
        const output = result.datasets.get("merged")!;
        expect(output.metadata).toMatchObject({
          grain: "fixed-visitor-band",
          precision: "exact",
        });
        expect(output.columns[3]).toMatchObject({
          id: "visitors",
          semanticType: "observed-site-local-visitors",
          additivity: "non-additive",
          unit: "count",
        });
        if (ids.length) {
          const oracle = db
            .prepare(
              `WITH per_visitor AS (
            SELECT site_pk,visitor_id,
              count(DISTINCT CASE WHEN trim(COALESCE(session_id,'')) <> '' THEN session_id END) AS n
            FROM visits WHERE started_at >= ? AND started_at < ?
              AND site_pk IN (SELECT site_pk FROM site_identities WHERE site_id IN (${ids.map(() => "?").join(",")}))
              AND trim(COALESCE(visitor_id,'')) <> ''
            GROUP BY site_pk, visitor_id
          )
          SELECT count(*) FILTER (WHERE n=0) AS a, count(*) FILTER (WHERE n=1) AS b,
                 count(*) FILTER (WHERE n=2) AS c, count(*) FILTER (WHERE n>=3) AS d
          FROM per_visitor`,
            )
            .get(from, to, ...ids)!;
          expect(Object.values(oracle)).toEqual(expected);
        }
        if (!expected.some(Boolean)) expect(output.rows).toEqual([]);
        else {
          expect(output.rows.map((row) => row.values.visitors)).toEqual(
            expected.map(datasetValue),
          );
          expect(output.rows.map((row) => row.values.maximumInclusive)).toEqual(
            [0, 1, 2, null].map(datasetValue),
          );
        }
        if (ids.length === 2)
          expect(
            executeInternalScopedMetricDag(proof, [
              {
                ...node,
                params: { fieldId: "observedSessions", as: "incorrect" },
              },
            ]),
          ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
      }

      const active = observedHistogramScope(["s1", "s2"]);
      await expect(
        preparePrivateCanvasObservedHistogram(
          "visitor",
          f.env,
          active.subject,
          active.context,
          time,
          {},
        ).execute(),
      ).resolves.toEqual({
        status: "observed",
        observedCount: 3,
        buckets: { zero: 1, one: 1, two: 1, threePlus: 0 },
      });

      f.trace.preparedSql.length = 0;
      const overflow = observedHistogramScope([...f.ids, "s961"]);
      await expect(
        readScopedObservedHistogramPartitionsFromD1(
          "visitor",
          f.env,
          overflow.context,
          overflow.subject,
          time,
          "bands",
        ),
      ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
      const foreign = observedHistogramScope(["s1", "foreign-site"]);
      await expect(
        readScopedObservedHistogramPartitionsFromD1(
          "visitor",
          f.env,
          foreign.context,
          foreign.subject,
          time,
          "bands",
        ),
      ).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(factSql(f.trace)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("matches the true sealed raw Session Page-count moments to an independent SQLite oracle in Canvas DAG", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 1200);
      db.exec(`INSERT INTO sites(id,team_id,name,domain)
        VALUES ('fresh','tenant','Fresh','fresh.example.test');`);
      for (const [site, size] of [
        [1, 1],
        [2, 3],
        [99, 7],
      ] as const)
        for (let i = 0; i < size; i++)
          f.insert.run(
            site,
            `s${site}`,
            `page-${site}-${i}`,
            "equal-local-session",
            from + i,
            from + i,
          );
      f.insert.run(1, "s1", "before", "equal-local-session", from - 1, from);
      f.insert.run(2, "s2", "end", "equal-local-session", to, to);
      f.insert.run(4, "s4", "blank", " ", from, from);
      f.insert.run(
        9999,
        "foreign-site",
        "foreign",
        "equal-local-session",
        from,
        from,
      );
      const nodes = OBSERVED_SESSION_PAGE_MOMENT_FIELDS.map((fieldId) => ({
        id: fieldId,
        kind: "reaggregate" as const,
        inputs: ["observed"],
        params: { fieldId, as: "metric" },
      }));
      expect(canvasTransformSchema.safeParse(nodes[0]).success).toBe(false);
      for (const [ids, expected] of [
        [[], [null, null, null]],
        [["s4"], [null, null, null]],
        [["fresh"], [null, null, null]],
        [["s1"], [1, 0, null]],
        [
          ["s1", "s2"],
          [2.5, 1, 2],
        ],
        [f.ids.slice(0, 50), [2.5, 1, 2]],
        [f.ids.slice(0, 99).reverse(), [59 / 11, 56 / 9, 56 / 6]],
      ] as const) {
        f.trace.preparedSql.length = 0;
        f.trace.bindings.length = 0;
        const { context, subject } = observedHistogramScope(ids);
        const proof = await readScopedObservedSessionPageMomentPartitionsFromD1(
          f.env,
          context,
          subject,
          time,
          "observed",
        );
        const facts = factSql(f.trace);
        expect(facts).toHaveLength(
          ids.length === 0 ? 0 : ids.length > 50 ? 3 : ids.length > 3 ? 2 : 1,
        );
        for (const sql of facts) {
          expect(sql.match(/\bFROM\s+"visits"/gi)).toHaveLength(1);
          expect(sql).toContain("page_square_sum");
          expect(sql).toContain("sealed_sites");
          const binds = f.trace.bindings[f.trace.preparedSql.indexOf(sql)]!;
          expect(binds.length).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
          expect(Buffer.byteLength(sql, "utf8")).toBeLessThanOrEqual(
            D1_MAX_SQL_UTF8_BYTES,
          );
          expect(
            explainQueryPlan(db, { sql, bindings: binds }).some((detail) =>
              detail.includes("site_pk=? AND started_at>? AND started_at<?"),
            ),
          ).toBe(true);
        }
        expect(JSON.stringify(proof)).toBe("{}");
        expect(JSON.stringify(proof.table)).not.toContain(
          "equal-local-session",
        );
        const before = f.trace.preparedSql.length;
        const merged = executeInternalScopedMetricDag(proof, nodes);
        expect(merged.ok).toBe(true);
        if (!merged.ok) throw new Error(merged.issue.message);
        for (const [i, node] of nodes.entries())
          expect(merged.datasets.get(node.id)).toMatchObject({
            columns: [
              {
                type: "number",
                unit: i === 0 ? "views" : "views²",
                additivity: "non-additive",
              },
            ],
            rows: [{ values: { metric: datasetValue(expected[i]) } }],
          });
        expect(f.trace.preparedSql).toHaveLength(before);
        if (ids.length) {
          const oracle = db
            .prepare(
              `WITH sessions AS (
            SELECT site_pk, session_id, count(*) AS size FROM visits
            WHERE site_pk IN (SELECT site_pk FROM site_identities WHERE site_id IN (${ids.map(() => "?").join(",")}))
              AND started_at >= ? AND started_at < ? AND trim(COALESCE(session_id,'')) <> ''
            GROUP BY site_pk, session_id
          ), moments AS (
            SELECT COUNT(*) AS n, SUM(size) AS s, SUM(size * size) AS q FROM sessions
          )
          SELECT 1.0*q / NULLIF(s,0) AS weighted,
            1.0*(n*q-s*s) / NULLIF(n*n,0) AS population,
            1.0*(n*q-s*s) / NULLIF(n*(n-1),0) AS sample FROM moments`,
            )
            .get(...ids, from, to)!;
          expect(Object.values(oracle)).toEqual(expected);
        }
      }
      const prototype = {
        ...observedHistogramScope(f.ids.slice(0, 2)).subject,
        teamId: "tenant" as TeamId,
      };
      const cost = (width: number) =>
        compileObservedSessionPageMomentShard(
          prototype,
          time,
          prototype.siteIds.slice(0, width),
          OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
        ).bindings!.length;
      const perSite = cost(2) - cost(1);
      const width = Math.floor(
        (D1_MAX_BOUND_PARAMETERS - (cost(1) - perSite)) / perSite,
      );
      const limit = 24 * width;
      expect(f.ids.length).toBeGreaterThan(limit);
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      const atLimit = observedHistogramScope(f.ids.slice(0, limit));
      const complete =
        await readScopedObservedSessionPageMomentPartitionsFromD1(
          f.env,
          atLimit.context,
          atLimit.subject,
          time,
          "observed",
        );
      expect(factSql(f.trace)).toHaveLength(24);
      expect(
        complete.reaggregate(
          complete.table,
          "sessionPagePopulationVariance",
          () => {},
        ),
      ).toEqual({
        kind: "exact",
        shape: "scalar",
        value: 56 / 9,
      });
      f.trace.preparedSql.length = 0;
      const over = observedHistogramScope(f.ids.slice(0, limit + 1));
      await expect(
        readScopedObservedSessionPageMomentPartitionsFromD1(
          f.env,
          over.context,
          over.subject,
          time,
          "observed",
        ),
      ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
      expect(factSql(f.trace)).toHaveLength(0);

      const denied = observedHistogramScope(["s1", "foreign-site"]);
      f.trace.preparedSql.length = 0;
      await expect(
        readScopedObservedSessionPageMomentPartitionsFromD1(
          f.env,
          denied.context,
          denied.subject,
          time,
          "observed",
        ),
      ).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(factSql(f.trace)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("keeps tight and far-apart native Session moments exact at the Page limit and rejects extra scope", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 2);
      for (const [site, count] of [
        [1, 9999],
        [2, 10000],
      ] as const)
        for (let i = 0; i < count; i++)
          f.insert.run(
            site,
            `s${site}`,
            `near-${site}-${i}`,
            "same-local-key",
            from,
            from,
          );
      const { context, subject } = observedHistogramScope(f.ids);
      async function run() {
        const proof = await readScopedObservedSessionPageMomentPartitionsFromD1(
          f.env,
          context,
          subject,
          time,
          "observed",
        );
        return Object.fromEntries(
          OBSERVED_SESSION_PAGE_MOMENT_FIELDS.map((field) => [
            field,
            proof.reaggregate(proof.table, field, () => {}),
          ]),
        );
      }
      const oracle = db.prepare(`WITH sizes AS (
        SELECT count(*) AS v FROM visits
        WHERE started_at >= ? AND started_at < ? AND trim(COALESCE(session_id,'')) <> ''
        GROUP BY site_pk, session_id
      ), center AS (SELECT AVG(v) AS mean FROM sizes)
      SELECT SUM(v*v) * 1.0 / SUM(v) AS weighted,
        AVG((v-mean)*(v-mean)) AS population,
        SUM((v-mean)*(v-mean))/(COUNT(*)-1) AS sample
      FROM sizes CROSS JOIN center`);
      const exact = (value: number) => ({
        kind: "exact",
        shape: "scalar",
        value,
      });
      expect(await run()).toEqual({
        sessionPageWeightedMean: exact(199980001 / 19999),
        sessionPagePopulationVariance: exact(0.25),
        sessionPageSampleVariance: exact(0.5),
      });
      expect(oracle.get(from, to)).toEqual({
        weighted: 199980001 / 19999,
        population: 0.25,
        sample: 0.5,
      });
      db.exec(
        "UPDATE visits SET site_pk=2,site_id='s2' WHERE site_pk=1 AND visit_id <> 'near-1-0'",
      );
      f.insert.run(2, "s2", "last-observed", "same-local-key", from, from);
      expect(await run()).toEqual({
        sessionPageWeightedMean: exact(399960002 / 20000),
        sessionPagePopulationVariance: exact(99980001),
        sessionPageSampleVariance: exact(199960002),
      });
      expect(oracle.get(from, to)).toEqual({
        weighted: 399960002 / 20000,
        population: 99980001,
        sample: 199960002,
      });
      f.insert.run(2, "s2", "budget", " ", from, from);
      await expect(run()).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });

      f.trace.preparedSql.length = 0;
      const wider = createSemanticTemporalDomains({
        ...time,
        read: {
          kind: "bounded",
          range: { startMs: (from - 1) as EpochMs, endExclusiveMs: to },
        },
      });
      await expect(
        readScopedObservedSessionPageMomentPartitionsFromD1(
          f.env,
          context,
          subject,
          wider,
          "observed",
        ),
      ).rejects.toMatchObject({ domainError: { kind: "invalid-input" } });
      const tooMany = observedHistogramScope(
        Array.from({ length: 1300 }, (_, i) => `s${i + 1}`),
      );
      await expect(
        readScopedObservedSessionPageMomentPartitionsFromD1(
          f.env,
          tooMany.context,
          tooMany.subject,
          time,
          "observed",
        ),
      ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
      expect(factSql(f.trace)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("reserves filtered histogram statements up front and charges 20,001 nonmatching Pages across shards", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 2001);
      const plan = (
        ids: readonly string[],
        at = time,
        equality = pagePath as ObservedPagePathEquality,
      ) => {
        const { subject, context } = observedHistogramScope(ids);
        return prepareInternalObservedPagePathHistogram(
          "visitor",
          f.env,
          subject,
          context,
          at,
          {},
          equality,
        );
      };
      const auth = observedHistogramScope(f.ids.slice(0, 2));
      const lookalike = observedHistogramScope(f.ids.slice(0, 1));
      expect(() =>
        prepareInternalObservedPagePathHistogram(
          "visitor",
          f.env,
          auth.subject,
          lookalike.context,
          time,
          {},
          pagePath,
        ),
      ).toThrow(
        expect.objectContaining({
          domainError: { kind: "not-found", resource: "site" },
        }),
      );
      for (const malformed of [
        { ...pagePath, field: "page.title" },
        { ...pagePath, operator: "neq" },
        { ...pagePath, value: 27 },
        { ...pagePath, value: "/" + "x".repeat(12_000) },
        { ...pagePath, nested: { operator: "neq" } },
      ]) {
        expect(() =>
          plan(f.ids.slice(0, 2), time, malformed as ObservedPagePathEquality),
        ).toThrow(
          expect.objectContaining({
            domainError: {
              kind: "invalid-input",
              issues: [
                {
                  path: "pageObservationPredicate",
                  code: "unsupported_page_observation_predicate",
                },
              ],
            },
          }),
        );
      }
      expect(() =>
        plan(f.ids.slice(0, 2), {
          ...time,
          read: {
            kind: "bounded",
            range: { ...time.candidate, endExclusiveMs: (to - 1) as EpochMs },
          },
        }),
      ).toThrow(
        expect.objectContaining({
          domainError: {
            kind: "invalid-input",
            issues: [
              {
                path: "query.timeRange",
                code: "visitor_facts_report_equals_evidence",
              },
            ],
          },
        }),
      );
      const prepared = plan(f.ids.slice(0, 2));
      db.prepare("UPDATE sites SET team_id='foreign' WHERE id='s2'").run();
      await expect(prepared.execute()).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      db.prepare("UPDATE sites SET team_id='tenant' WHERE id='s2'").run();

      const sample = compileObservedPageEntityHistogramShard(
        "visitor",
        { ...auth.subject, teamId: "tenant" as TeamId },
        time,
        auth.subject.siteIds.slice(0, 1),
        OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
        { ...pagePath, value: "/target" },
      );
      const shardWidth =
        D1_MAX_BOUND_PARAMETERS - (sample.bindings!.length - 1);
      const statementsAtCap = 24;
      expect(() =>
        plan(f.ids.slice(0, shardWidth * statementsAtCap + 1)),
      ).toThrow(
        expect.objectContaining({
          domainError: expect.objectContaining({ kind: "query-cost-exceeded" }),
        }),
      );
      expect(factSql(f.trace)).toHaveLength(0);
      const exact = plan(f.ids.slice(0, shardWidth * statementsAtCap));
      expect(exact.plannedFactStatements).toBe(statementsAtCap);
      await expect(exact.execute()).resolves.toEqual({
        status: "empty",
        reason: "no_observed_visitors",
        observedCount: 0,
        buckets: null,
      });
      expect(factSql(f.trace)).toHaveLength(statementsAtCap);
      expect(
        Math.max(...f.trace.bindings.map((bindings) => bindings.length)),
      ).toBe(D1_MAX_BOUND_PARAMETERS);
      // This is a scan budget, not a match budget. Charge nonmatching Pages
      // on every shard even if there are no eligible entities to return.
      db.prepare(
        `
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<19999)
        INSERT INTO visits (
          site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
        ) SELECT 1,'s1','unmatched-'||n,'','same-visitor','/',?1,?1,'complete','fixture.example.test' FROM ids
      `,
      ).run(from);
      const last = 99;
      f.insert.run(last, "s99", "nonmatch-at-cap", "shared", from, from);
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      await expect(plan(f.ids.slice(0, last)).execute()).resolves.toEqual({
        status: "empty",
        reason: "no_observed_visitors",
        observedCount: 0,
        buckets: null,
      });
      expect(factSql(f.trace)).toHaveLength(2);
      f.insert.run(last, "s99", "nonmatch-over-cap", "shared", from, from);
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      await expect(plan(f.ids.slice(0, last)).execute()).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      const queries = factSql(f.trace);
      expect(queries).toHaveLength(2);
      const bindings =
        f.trace.bindings[f.trace.preparedSql.indexOf(queries[1]!)]!;
      // The second statement must receive the actual remaining cap + 1.
      expect(bindings).toContain(2);
    } finally {
      db.close();
    }
  });

  it("counts exact observed Visitor views and nonblank Session membership on the same Pages, without mixing sites", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 99);
      for (let site = 1; site <= 99; site++) {
        f.insert.run(
          site,
          "s" + site,
          "start-" + site,
          "shared-session",
          from,
          from,
        );
        f.insert.run(
          site,
          "s" + site,
          "same-session-" + site,
          "shared-session",
          from + 3_600_000,
          from + 3_600_000,
        );
        f.insert.run(
          site,
          "s" + site,
          "next-day-" + site,
          "later-session",
          from + 25 * 3_600_000,
          from + 25 * 3_600_000,
        );
      }
      f.insert.run(1, "s1", "blank-session", " \t\u00a0", from, from);
      f.insert.run(1, "s1", "actual-spaced-id", " shared-session ", from, from);
      f.insert.run(
        1,
        "s1",
        "other-visitor-same-session",
        "shared-session",
        from,
        from,
      );
      f.insert.run(1, "s1", "other-visitor-blank-session", "", from, from);
      f.insert.run(1, "s1", "without-any-session", "", from, from);
      f.insert.run(1, "s1", "missing-visitor", "should-not-count", from, from);
      f.insert.run(
        1,
        "s1",
        "left-of-report",
        "previous-session",
        from - 1,
        from + 500,
      );
      f.insert.run(1, "s1", "right-of-report", "excluded-session", to, to);
      f.insert.run(
        9999,
        "foreign-site",
        "foreign-visitor",
        "foreign-session",
        from,
        from,
      );
      db.prepare(
        "UPDATE visits SET visitor_id='other' WHERE visit_id IN ('other-visitor-same-session','other-visitor-blank-session')",
      ).run();
      db.prepare(
        "UPDATE visits SET visitor_id='none' WHERE visit_id='without-any-session'",
      ).run();
      db.prepare(
        "UPDATE visits SET visitor_id=? WHERE visit_id='missing-visitor'",
      ).run("\t \u00a0");

      for (const count of [1, 2, 50, 99]) {
        f.trace.preparedSql.length = 0;
        f.trace.bindings.length = 0;
        const result = await f.readVisitors(f.ids.slice(0, count));
        expect(result).toMatchObject({
          grain: "visitor",
          source: "raw",
          report,
          evidence: "report-only",
          outsideReport: "unknown",
        });
        const expected = Array.from({ length: count }, (_, index) => ({
          identity: [index + 1, "same-visitor"],
          viewsInReport: index === 0 ? 5 : 3,
          distinctSessionsInReport: index === 0 ? 3 : 2,
        }));
        expect(result.facts).toHaveLength(count + 2);
        expect(result.facts).toEqual(
          expect.arrayContaining([
            ...expected,
            {
              identity: [1, "other"],
              viewsInReport: 2,
              distinctSessionsInReport: 1,
            },
            {
              identity: [1, "none"],
              viewsInReport: 1,
              distinctSessionsInReport: 0,
            },
          ]),
        );
        const statements = factSql(f.trace);
        expect(statements).toHaveLength(count === 99 ? 2 : 1);
        for (const sql of statements) {
          const bindings = f.trace.bindings[f.trace.preparedSql.indexOf(sql)];
          expect(bindings!.length).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMETERS);
          expect(Buffer.byteLength(sql, "utf8")).toBeLessThanOrEqual(
            D1_MAX_SQL_UTF8_BYTES,
          );
          expect(
            explainQueryPlan(db, { sql, bindings }).some(
              (detail) =>
                detail.includes("idx_visits_site_pk_started_at") &&
                detail.includes("site_pk=? AND started_at>? AND started_at<?"),
            ),
          ).toBe(true);
        }
      }
      // A stale authorized snapshot does not degrade to a narrowed partial result.
      db.prepare("UPDATE sites SET team_id='foreign' WHERE id='s2'").run();
      f.trace.preparedSql.length = 0;
      await expect(f.readVisitors(["s1", "s2"])).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(factSql(f.trace)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("keeps Visitor DISTINCT within the existing statement and cumulative Page budgets", async () => {
    const db = createMigratedDatabase();
    try {
      const f = fixture(db, 2281);
      await expect(f.readVisitors(f.ids)).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      expect(factSql(f.trace)).toHaveLength(0);
      expect((await f.readVisitors(f.ids.slice(0, 2280))).facts).toEqual([]);
      expect(factSql(f.trace)).toHaveLength(24);
      expect(
        Math.max(...f.trace.bindings.map((bindings) => bindings.length)),
      ).toBe(D1_MAX_BOUND_PARAMETERS);
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      db.prepare(
        `
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<19999)
        INSERT INTO visits(
          site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
        ) SELECT 1,'s1','dense-'||n,'valid-session','','/',?1,?1,'complete','fixture.example.test'
        FROM ids
      `,
      ).run(from);
      f.insert.run(99, "s99", "at-cap", "valid-session", from, from);
      expect((await f.readVisitors(f.ids.slice(0, 99))).facts).toEqual([
        {
          identity: [99, "same-visitor"],
          viewsInReport: 1,
          distinctSessionsInReport: 1,
        },
      ]);
      expect(factSql(f.trace)).toHaveLength(2);
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      f.insert.run(99, "s99", "over-cap", "valid-session", from, from);
      await expect(f.readVisitors(f.ids.slice(0, 99))).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      const statements = factSql(f.trace);
      expect(statements).toHaveLength(2);
      expect(
        f.trace.bindings[f.trace.preparedSql.indexOf(statements[1]!)],
      ).toContain(2);
    } finally {
      db.close();
    }
  });
});
