import { systemEventRegistry } from "@insightflare/sdk-core/registry";
import { z } from "zod";

import type { EventTargetInput } from "@/lib/edge/analytics/contract/event-identity";
import type { BaseQuery, QueryTime } from "@/lib/edge/analytics/contract/types";
import {
  MAX_CURSOR_LENGTH,
  type PageRequest,
  type PaginationMeta,
} from "@/lib/pagination";

import type { ExploreFactBrush } from "./explore-fact-brush";
import {
  type ExploreStatistic,
  exploreStatisticFields,
  type ExploreStatisticResults,
  type ExploreStatisticRollup,
  exploreStatisticRollupSchema,
  exploreStatisticSchema,
  type scalarExploreStatisticSchema,
  validateExploreStatistics,
} from "./explore-statistics";

export type {
  EventFieldValuesQuery,
  EventQuery,
  EventQueryOperations,
} from "../types";

const eventColumnIdSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/);

const eventPropertyPathSchema = z
  .string()
  .min(2)
  .max(512)
  .refine(
    (path) =>
      path.startsWith("/") &&
      !/~(?![01])/.test(path) &&
      path.split("/").length <= 17 &&
      !path.split("/").includes("*"),
    {
      message:
        "Use an exact, bounded JSON Pointer; wildcard array traversal is not an event-grain aggregation.",
    },
  );

export const EventTargetInputSchema = z.union([
  z.string().min(1).max(255),
  z
    .object({
      system: z.literal(true),
      name: z
        .string()
        .min(1)
        .max(255)
        .refine((name) => systemEventRegistry.get(name) !== null, {
          message: "Unknown system event identity.",
        }),
    })
    .strict(),
]);

export const EventFieldRefSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("event"),
      field: z.enum(["key", "source", "occurredAt"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("visit"),
      field: z.enum([
        "pathname",
        "title",
        "hostname",
        "country",
        "region",
        "city",
        "browser",
        "os",
        "deviceType",
      ]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("property"),
      path: eventPropertyPathSchema,
      valueType: z.enum(["string", "number", "boolean"]),
    })
    .strict(),
]);

const eventCountMeasureSchema = z
  .object({
    id: eventColumnIdSchema,
    operation: z.literal("count"),
    entity: z.enum(["event", "visit", "session", "visitor"]),
  })
  .strict();

const eventStatisticField = z.strictObject({
  kind: z.literal("property"),
  path: eventPropertyPathSchema,
  valueType: z.literal("number"),
});
const eventNumericMeasureSchema = z
  .object({
    id: eventColumnIdSchema,
    operation: z.enum(["sum", "avg", "min", "max", "count_present"]),
    field: z
      .object({
        kind: z.literal("property"),
        path: eventPropertyPathSchema,
        valueType: z.literal("number"),
      })
      .strict(),
  })
  .strict();

const eventDistinctMeasureSchema = z
  .object({
    id: eventColumnIdSchema,
    operation: z.literal("count_distinct"),
    field: EventFieldRefSchema,
  })
  .strict();

export const EventMeasureSchema = z.discriminatedUnion("operation", [
  eventCountMeasureSchema,
  eventNumericMeasureSchema,
  eventDistinctMeasureSchema,
]);

export const EventDimensionSchema = z
  .object({
    id: eventColumnIdSchema,
    field: EventFieldRefSchema,
  })
  .strict();

export const EventExploreComparisonInputSchema = z
  .object({
    referenceTimeRange: z
      .object({
        from: z.string().datetime({ offset: true }),
        to: z.string().datetime({ offset: true }),
        timeZone: z.string().min(1).max(64),
      })
      .strict(),
  })
  .strict();

export const EventExploreBaseParamsSchema = z
  .object({
    eventTargets: z.array(EventTargetInputSchema).min(1).max(50).optional(),
    grain: z.enum(["event", "visit"]).default("event"),
    measures: z.array(EventMeasureSchema).max(5),
    statistics: z
      .array(exploreStatisticSchema(eventStatisticField))
      .max(5)
      .optional(),
    statisticRollup: exploreStatisticRollupSchema.optional(),
    dimensions: z.array(EventDimensionSchema).max(3).default([]),
    interval: z.enum(["minute", "hour", "day", "week", "month"]).optional(),
    page: z
      .object({
        limit: z.number().int().min(1).max(100).default(50),
        cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).nullable().optional(),
      })
      .strict()
      .optional(),
    sort: z
      .object({ id: eventColumnIdSchema, direction: z.enum(["asc", "desc"]) })
      .strict()
      .optional(),
    comparison: EventExploreComparisonInputSchema.optional(),
  })
  .strict();

const objectField = z.strictObject({
  kind: z.literal("property"),
  path: eventPropertyPathSchema,
  valueType: z.enum(["string", "number"]),
});

/**
 * One value for each object that events are about, such as an order or an
 * account, before anything is worked out: its events are reduced first, then
 * every measure and statistic goes over the objects.
 *
 * "last" and "first" keep one event of each object, per period when the query
 * has an interval, so that an object stands in one group only. The others work
 * inside each group. Events without the object or the field are left out, and
 * all of it is about the queried time: what came before is not known.
 *
 * Only for cards. The public query does not take it.
 */
export const eventPerObjectSchema = z.strictObject({
  by: z.discriminatedUnion("kind", [
    objectField,
    z.strictObject({ kind: z.literal("visitor") }),
    z.strictObject({ kind: z.literal("session") }),
  ]),
  operation: z.enum(["last", "first", "min", "max", "sum", "count"]),
  /** The value that is reduced. "last" and "first" keep a value of any type,
   * "count" counts the events that have one, and the others need numbers. */
  field: z.strictObject({
    kind: z.literal("property"),
    path: eventPropertyPathSchema,
    valueType: z.enum(["string", "number", "boolean"]),
  }),
  /** Keeps only the objects whose value compares so. Text and yes or no are
   * only the same or not. */
  having: z
    .strictObject({
      operator: z.enum(["eq", "gt", "gte", "lt", "lte"]),
      value: z.union([z.number().finite(), z.string().max(512), z.boolean()]),
    })
    .optional(),
});

/** Whether what is measured is how many events an object has, and so neither
 * an amount nor in the unit of the field. */
export const countsPerObject = (query: {
  readonly perObject?: Pick<z.infer<typeof eventPerObjectSchema>, "operation">;
}) => query.perObject?.operation === "count";

/** What a card may ask of events: the public query and `perObject`. */
export const CanvasEventExploreBaseParamsSchema =
  EventExploreBaseParamsSchema.extend({
    perObject: eventPerObjectSchema.optional(),
  });

export const EventExploreParamsSchema =
  CanvasEventExploreBaseParamsSchema.superRefine((query, context) => {
    validateExploreStatistics(query, context);
    if (query.statisticRollup && !query.statistics?.length)
      context.addIssue({
        code: "custom",
        path: ["statisticRollup"],
        message: "A statistic rollup requires at least one statistic.",
      });
    const ids = [
      ...(query.statistics ?? []).map(({ id }) => id),
      ...query.measures.map((measure) => measure.id),
      ...query.dimensions.map((dimension) => dimension.id),
    ];
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: "custom",
        path: ["measures"],
        message: "Event measure and dimension IDs must be unique.",
      });
    }

    if (query.sort && !ids.includes(query.sort.id)) {
      context.addIssue({
        code: "custom",
        path: ["sort", "id"],
        message: "Sort must address a declared column.",
      });
    }
    const hasTimeDimension = query.dimensions.some(
      (dimension) =>
        dimension.field.kind === "event" &&
        dimension.field.field === "occurredAt",
    );
    if (hasTimeDimension !== (query.interval !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["interval"],
        message:
          "The interval must be specified exactly when an occurredAt dimension is requested.",
      });
    }

    if (query.grain === "visit") {
      if (query.statistics?.length)
        context.addIssue({
          code: "custom",
          path: ["statistics"],
          message: "Event statistics require Event grain.",
        });
      if (
        query.dimensions.some((dimension) => dimension.field.kind !== "visit")
      ) {
        context.addIssue({
          code: "custom",
          path: ["dimensions"],
          message:
            "Visit grain only supports Visit dimensions; event and payload dimensions would fan out.",
        });
      }
      if (
        query.measures.some(
          (measure) =>
            (measure.operation === "count" && measure.entity === "event") ||
            (measure.operation !== "count" &&
              (measure.operation !== "count_distinct" ||
                measure.field.kind !== "visit")),
        )
      ) {
        context.addIssue({
          code: "custom",
          path: ["measures"],
          message:
            "Visit grain only supports visit/session/visitor counts and distinct Visit fields.",
        });
      }
    }

    const { perObject } = query;
    if (perObject) {
      const refuse = (path: string, message: string) =>
        context.addIssue({ code: "custom", path: [path], message });
      if (query.grain !== "event")
        refuse("perObject", "Objects are reduced from events only.");
      if (query.statisticRollup)
        refuse(
          "statisticRollup",
          "Values are reduced once: by object or by visitor.",
        );
      const { operation, having } = perObject;
      const { path, valueType } = perObject.field;
      if (
        valueType !== "number" &&
        !["last", "first", "count"].includes(operation)
      )
        refuse("perObject", "Only numbers can be reduced to such a value.");
      const kept = operation === "count" ? "number" : valueType;
      if (
        having &&
        (typeof having.value !== kept ||
          (kept !== "number" && having.operator !== "eq"))
      )
        refuse("perObject", "The value cannot be compared like this.");
      if (
        query.measures.some((measure) =>
          measure.operation === "count"
            ? measure.entity !== "event"
            : measure.operation === "count_distinct" ||
              measure.field.path !== path,
        )
      )
        refuse(
          "measures",
          "Per object, only the objects and their one value can be measured.",
        );
      if (
        exploreStatisticFields(query.statistics).some(
          (field) => field.path !== path,
        )
      )
        refuse("statistics", "Per object, only their one value can be read.");
    }

    const counted = countsPerObject(query);
    const statisticalMoneyFields =
      !counted &&
      exploreStatisticFields(query.statistics).some(
        ({ path }) => path === "/amountMinor",
      );
    const hasMinorUnitMeasure =
      statisticalMoneyFields ||
      (!counted &&
        (query.perObject?.field.path === "/amountMinor" ||
          query.measures.some(
            (measure) =>
              measure.operation !== "count" &&
              measure.field.kind === "property" &&
              measure.field.path === "/amountMinor",
          ))) ||
      query.dimensions.some(
        (dimension) =>
          dimension.field.kind === "property" &&
          dimension.field.path === "/amountMinor",
      );
    const mayContainSystemRevenue =
      query.eventTargets === undefined ||
      query.eventTargets.some(
        (target) =>
          typeof target === "object" &&
          (target.name === "@purchase" || target.name === "@refund"),
      );
    const hasCurrencyDimension = query.dimensions.some(
      (dimension) =>
        dimension.field.kind === "property" &&
        dimension.field.path === "/currency" &&
        dimension.field.valueType === "string",
    );
    const onlySystemRevenue = query.eventTargets?.every(
      (target) =>
        typeof target === "object" &&
        (target.name === "@purchase" || target.name === "@refund"),
    );
    if (
      hasMinorUnitMeasure &&
      mayContainSystemRevenue &&
      (!hasCurrencyDimension || !onlySystemRevenue)
    ) {
      context.addIssue({
        code: "custom",
        path: ["dimensions"],
        message:
          "Minor-unit purchase/refund amounts must be grouped by currency to prevent cross-currency aggregation.",
      });
    }

    if (
      mayContainSystemRevenue &&
      !counted &&
      query.measures.some(
        (m) => m.operation === "avg" && m.field.path === "/amountMinor",
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["measures"],
        message:
          "Exact monetary averages require an explicit rounding/rational contract; use dedicated Revenue or integer sum.",
      });
    }

    if (
      mayContainSystemRevenue &&
      statisticalMoneyFields &&
      query.statistics?.some(
        (stat) =>
          exploreStatisticFields([stat]).some(
            ({ path }) => path === "/amountMinor",
          ) && !["first", "last", "range"].includes(stat.operation),
      )
    )
      context.addIssue({
        code: "custom",
        path: ["statistics"],
        message:
          "Exact minor-unit statistics support first, last, and range only.",
      });

    if (
      mayContainSystemRevenue &&
      statisticalMoneyFields &&
      query.statisticRollup?.operation === "avg"
    )
      context.addIssue({
        code: "custom",
        path: ["statisticRollup"],
        message:
          "Minor-unit amounts cannot be averaged per visitor; use sum, min, or max.",
      });

    if (query.comparison && query.page?.cursor) {
      context.addIssue({
        code: "custom",
        path: ["page", "cursor"],
        message:
          "Comparison queries are bounded first-page queries and do not accept a continuation cursor.",
      });
    }
  });

export type EventFieldRef = z.infer<typeof EventFieldRefSchema>;
export type EventMeasure = z.infer<typeof EventMeasureSchema>;
export type EventDimension = z.infer<typeof EventDimensionSchema>;
export type EventPerObject = z.infer<typeof eventPerObjectSchema>;
export type EventExploreParams = z.infer<typeof EventExploreParamsSchema>;
export type EventExploreStatisticField = z.infer<typeof eventStatisticField>;

export type EventExploreInterval = "minute" | "hour" | "day" | "week" | "month";

export interface EventExploreQuery extends BaseQuery {
  /** Trusted private Canvas raw-row restriction. Public DTOs do not admit it. */
  readonly factBrush?: ExploreFactBrush;
  /** Trusted transport-generated identity; never accepted from the public DTO. */
  readonly authorizationFingerprint?: string;
  readonly eventTargets?: readonly EventTargetInput[];
  readonly grain: "event" | "visit";
  readonly measures: readonly EventMeasure[];
  readonly statistics?: readonly ExploreStatistic<EventExploreStatisticField>[];
  /** Reduce facts per visitor before the statistics; see the contract. */
  readonly statisticRollup?: ExploreStatisticRollup;
  /** Reduce facts per object before anything else; see the contract. */
  readonly perObject?: EventPerObject;
  /** Trusted Canvas reads take each value once, with how often it occurs. */
  readonly canvasGroups?: boolean;
  readonly dimensions?: readonly EventDimension[];
  readonly interval?: EventExploreInterval;
  readonly page?: PageRequest;
  readonly sort?: { readonly id: string; readonly direction: "asc" | "desc" };
  readonly comparison?: {
    readonly referenceTime: QueryTime;
  };
}

export type EventExploreDimensionValue =
  | {
      readonly kind: "value";
      readonly value: string | number | boolean;
    }
  | { readonly kind: "null" }
  | { readonly kind: "missing" };

export interface EventExploreRow {
  readonly key: string;
  readonly dimensions: Readonly<Record<string, EventExploreDimensionValue>>;
  readonly measures: Readonly<Record<string, number | string | null>>;
  readonly statistics?: ExploreStatisticResults;
}

export interface EventExploreColumn {
  readonly id: string;
  readonly role: "dimension" | "measure";
  readonly field?: EventFieldRef;
  readonly operation?: EventMeasure["operation"];
  readonly statistic?: z.infer<typeof scalarExploreStatisticSchema>;
  readonly valueType: "string" | "number" | "boolean" | "integer" | "decimal";
  readonly nullable: boolean;
  readonly unit: string | null;
}

export interface EventExploreResult {
  readonly columns: readonly EventExploreColumn[];
  readonly rows: readonly EventExploreRow[];
  readonly pagination: PaginationMeta;
  readonly comparison?: {
    readonly referenceTime: QueryTime;
    readonly rows: readonly EventExploreRow[];
  };
}

export type { PageRequest };
