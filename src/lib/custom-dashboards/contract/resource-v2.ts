import { z } from "zod";

import { AnalyticsTimeRangeInputDtoSchema } from "@/lib/api-v1/contract/dto/analytics";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import { FILTER_DSL_MAX_LENGTH } from "@/lib/filter-contract/filter-dsl";

import { dashboardDefaultsSchema, dataSourceSchema } from "./config";
import {
  dashboardConfigInputSchema,
  type DashboardConfigV2,
  dashboardConfigV2Schema,
  PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  privateCanvasPreviewCardSchema,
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
