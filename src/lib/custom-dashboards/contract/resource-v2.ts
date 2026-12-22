import { z } from "zod";

import {
  AnalyticsTimeRangeInputDtoSchema,
  QueryTimeRangeDtoSchema,
} from "@/lib/api-v1/contract/dto/analytics";
import { ScopedExploreResponseSchema } from "@/lib/api-v1/contract/wire";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import { FILTER_DSL_MAX_LENGTH } from "@/lib/filter-contract/filter-dsl";

import {
  DASHBOARD_LIMITS,
  dashboardDefaultsSchema,
  dataSourceSchema,
} from "./config";
import {
  dashboardConfigInputSchema,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  PRIVATE_CANVAS_OBSERVED_CAPABILITIES,
  PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  privateCanvasAuthoredVisitMetrics,
  privateCanvasEventKey,
  privateCanvasPreviewCardSchema,
  privateCanvasVisitProjectSchema,
  privateScopedDashboardConfigSchema,
} from "./config-v2";
import {
  createDashboardInputSchema,
  type DashboardDetail,
  updateDashboardInputSchema,
} from "./resource";

export const createCanvasDashboardInputSchema = z
  .strictObject({
    ...createDashboardInputSchema.shape,
    config: dashboardConfigInputSchema,
  })
  .refine((input) => input.teamId !== null || input.visibility === "private", {
    message: "personal dashboards are private",
    path: ["visibility"],
  });
export const updateCanvasDashboardInputSchema = z.strictObject({
  ...updateDashboardInputSchema.shape,
  config: dashboardConfigInputSchema.optional(),
});

export type CanvasDashboardDetail = Omit<
  DashboardDetail,
  "config" | "configVersion"
> & {
  config: DashboardConfigV2;
  configVersion: 2;
  storedConfigVersion: 1 | 2;
};
export type DashboardTransportDetail = DashboardDetail | CanvasDashboardDetail;

/** Only the explicitly versioned private GET returns this shape. Keeping it
 * out of the portable detail union prevents an old editor from relabeling a
 * scoped definition as V2 when it reloads. */
export const privateScopedCanvasDashboardResponseSchema = z.object({
  dashboard: z.strictObject({
    id: z.string().min(1).max(120),
    teamId: z.string().min(1).max(120),
    visibility: z.literal("private"),
    name: z.string(),
    description: z.string(),
    icon: z.string(),
    ownerUserId: z.string().min(1),
    ownerName: z.string(),
    isOwner: z.literal(true),
    canEdit: z.literal(false),
    canDelete: z.literal(false),
    revision: z.number().int().min(1),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
    configVersion: z.literal(PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION),
    storedConfigVersion: z.literal(PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION),
    config: privateScopedDashboardConfigSchema,
  }),
});
export type PrivateScopedCanvasDashboardResponse = z.output<
  typeof privateScopedCanvasDashboardResponseSchema
>;

export const canvasReferenceSelectionSchema = z
  .strictObject({
    mode: z.enum(["same", "previous"]),
    filterDsl: dashboardDefaultsSchema.shape.filterDsl.unwrap().optional(),
  })
  .refine(
    (reference) =>
      reference.mode === "previous" || Boolean(reference.filterDsl?.trim()),
    { message: "a same-window reference needs a filter", path: ["filterDsl"] },
  );
export type CanvasReferenceSelection = z.output<
  typeof canvasReferenceSelectionSchema
>;

/** Parse using the same registered private-dashboard audience as current
 * filters. Provider authority separately checks permissions for both reads. */
export function parseCanvasCardReference(
  reference: CanvasReferenceSelection | undefined,
) {
  if (!reference) return undefined;
  if (reference.filterDsl === undefined) return { mode: reference.mode };
  const filters = parseBindingFilter(reference.filterDsl);
  if (!filters || (reference.mode === "same" && !filters.root)) return null;
  return { mode: reference.mode, filters };
}

const canvasSelection = {
  timeRange: AnalyticsTimeRangeInputDtoSchema.optional(),
  interval: z.enum(["minute", "hour", "day", "week", "month"]).optional(),
  filterDsl: dashboardDefaultsSchema.shape.filterDsl.unwrap().optional(),
  scopePreference: dashboardDefaultsSchema.shape.scopePreference
    .unwrap()
    .optional(),
  comparison: z.enum(["off", "previous"]).optional(),
  reference: canvasReferenceSelectionSchema.optional(),
};
export const canvasCardSelectionSchema = z.strictObject(canvasSelection);
export const previewCanvasCardSchema = z.strictObject({
  ...canvasSelection,
  config: dashboardConfigV2Schema,
});

/** The authenticated, owner-only private preview does not persist this draft. */
export const privateScopedCanvasPreviewRequestSchema = z.strictObject({
  ...canvasSelection,
  draftCard: privateCanvasPreviewCardSchema,
});

/** An owner may substitute only the source of an existing scoped Visit card.
 * The rest of its definition comes from the authoritative stored row. */
export const privateCanvasSourcePreviewRequestSchema = z.strictObject({
  ...canvasSelection,
  source: dataSourceSchema,
});

export { PRIVATE_CANVAS_OBSERVED_CAPABILITIES };
export const privateCanvasObservedPreviewRequestSchema = z.strictObject({
  capability: z.enum(PRIVATE_CANVAS_OBSERVED_CAPABILITIES),
  source: dataSourceSchema,
  timeRange: QueryTimeRangeDtoSchema.extend({
    kind: z.literal("absolute"),
  }).required({ timeZone: true }),
  filterDsl: canvasSelection.filterDsl,
  scopePreference: canvasSelection.scopePreference,
  comparison: canvasSelection.comparison,
  reference: canvasSelection.reference,
});
export type PrivateCanvasObservedPreviewRequest = z.output<
  typeof privateCanvasObservedPreviewRequestSchema
>;

export function privateCanvasObservedPreviewIdentity(
  viewerId: string,
  dashboardId: string,
  revision: number,
  grantedSiteIds: readonly string[],
  input: PrivateCanvasObservedPreviewRequest,
) {
  const source =
    input.source.type === "sites"
      ? [input.source.type, [...input.source.siteIds].sort()]
      : input.source.type === "site"
        ? [input.source.type, input.source.siteId]
        : [input.source.type, input.source.teamId];
  return JSON.stringify([
    viewerId,
    dashboardId,
    revision,
    [...grantedSiteIds].sort(),
    input.capability,
    source,
    input.timeRange.from,
    input.timeRange.to,
    input.timeRange.timeZone,
  ]);
}

const observedHistogramResult =
  ScopedExploreResponseSchema.shape.data.transform((value, ctx) => {
    if (value.mode === "execute" && "buckets" in value) return value;
    ctx.addIssue({
      code: "custom",
      message: "Expected a scoped observed histogram.",
    });
    return z.NEVER;
  });
export type PrivateCanvasObservedPreviewResult = z.output<
  typeof observedHistogramResult
>;

export const privateCanvasObservedPreviewResponseSchema = z.object({
  data: z.strictObject({
    source: dataSourceSchema,
    result: observedHistogramResult,
  }),
});

export function privateCanvasObservedSelectionBlocked(
  selection: Pick<
    PrivateCanvasObservedPreviewRequest,
    "filterDsl" | "scopePreference" | "comparison" | "reference"
  >,
  defaults: DashboardConfigV2["defaults"],
): boolean {
  return (
    // The unfiltered preview must never mistake an empty, still-syncing
    // header for an override of the dashboard's saved filter/scope.
    Boolean(defaults.filterDsl.trim() || selection.filterDsl?.trim()) ||
    (defaults.scopePreference ?? "auto") !== "auto" ||
    (selection.scopePreference ?? "auto") !== "auto" ||
    Boolean(selection.reference) ||
    (selection.comparison ?? defaults.comparison?.mode ?? "off") !== "off"
  );
}

export const privateCanvasSourceSaveRequestSchema = z.strictObject({
  expectedRevision: updateDashboardInputSchema.shape.expectedRevision.max(
    Number.MAX_SAFE_INTEGER - 1,
  ),
  source: dataSourceSchema,
});

// jsonResponseFor adds requestId and timestamp to the success envelope.
export const privateCanvasSourceSaveResponseSchema = z.object({
  revision: z.number().int().min(2),
});

/** Internal private V3 authoring only, not an arbitrary Canvas draft. */
const addScopedVisitCard = z.strictObject({
  metric: z.enum(privateCanvasAuthoredVisitMetrics).default("views"),
  expectedRevision: privateCanvasSourceSaveRequestSchema.shape.expectedRevision,
  title: z.string().trim().max(DASHBOARD_LIMITS.titleLength),
  source: z.discriminatedUnion("type", [
    dataSourceSchema.options[1],
    dataSourceSchema.options[2],
  ]),
});
export const privateCanvasAddVisitCardRequestSchema = z.union([
  addScopedVisitCard,
  addScopedVisitCard.extend({
    metric: z.enum(["event.count_by_site", "event.count_by_hour"]),
    eventKey: privateCanvasEventKey,
  }),
]);
export const privateCanvasAddVisitCardResponseSchema = z.object({
  cardId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  revision: privateCanvasSourceSaveResponseSchema.shape.revision,
});

export const privateCanvasVisitProjectSaveSchema = z.strictObject({
  expectedRevision: privateCanvasSourceSaveRequestSchema.shape.expectedRevision,
  project: privateCanvasVisitProjectSchema,
});
export const privateCanvasVisitProjectPreviewSchema = z.strictObject({
  ...canvasSelection,
  ...privateCanvasVisitProjectSaveSchema.shape,
  project: privateCanvasVisitProjectSchema.nullable(),
});

export function parseCanvasCardSelection(search: URLSearchParams) {
  const names = [
    "timeRange",
    "interval",
    "filterDsl",
    "scopePreference",
    "comparison",
    "reference",
  ] as const;
  if (names.some((name) => search.getAll(name).length > 1)) return null;
  const encodedTime = search.get("timeRange");
  const encodedReference = search.get("reference");
  let timeRange: unknown;
  let reference: unknown;
  try {
    if (encodedTime !== null) {
      if (encodedTime.length > 2048) return null;
      timeRange = JSON.parse(encodedTime);
    }
    if (encodedReference !== null) {
      // A legal DSL UTF-16 code unit needs at most six JSON characters.
      if (encodedReference.length > 6 * FILTER_DSL_MAX_LENGTH + 128)
        return null;
      reference = JSON.parse(encodedReference);
    }
  } catch {
    return null;
  }
  const result = canvasCardSelectionSchema.safeParse({
    timeRange,
    interval: search.get("interval") ?? undefined,
    reference,
    filterDsl: search.get("filterDsl") ?? undefined,
    scopePreference: search.get("scopePreference") ?? undefined,
    comparison: search.get("comparison") ?? undefined,
  });
  return result.success ? result.data : null;
}

export function applyCanvasCardSelection<
  T extends Pick<DashboardConfigV2, "defaults">,
>(
  config: T,
  selection: z.output<typeof canvasCardSelectionSchema>,
): Omit<T, "defaults"> & Pick<DashboardConfigV2, "defaults"> {
  return {
    ...config,
    defaults: {
      ...config.defaults,
      filterDsl: selection.filterDsl ?? config.defaults.filterDsl,
      scopePreference:
        selection.scopePreference ?? config.defaults.scopePreference,
      comparison: selection.comparison
        ? { mode: selection.comparison }
        : config.defaults.comparison,
    },
  };
}
