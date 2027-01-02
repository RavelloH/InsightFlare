import { z } from "zod";

import { FILTER_DSL_MAX_LENGTH } from "@/lib/filter-contract";
import { PROJECT_TYPES } from "@/lib/project-type";
import {
  FunnelCreateInputSchema,
  FunnelUpdateInputSchema,
} from "@/schemas/funnel";
import { SiteCreateInputSchema, SiteUpdateInputSchema } from "@/schemas/site";
const savedFilterExpressionSchema: z.ZodType<unknown> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("condition"),
        target: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("field"), field: z.string() }).strict(),
          z
            .object({ kind: z.literal("event-payload"), path: z.string() })
            .strict(),
        ]),
        operator: z.string(),
        value: z
          .union([
            z.string(),
            z.number().finite(),
            z.boolean(),
            z.null(),
            z.array(
              z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
            ),
          ])
          .optional(),
      })
      .strict(),
    z
      .object({
        kind: z.enum(["and", "or"]),
        children: z.array(savedFilterExpressionSchema),
      })
      .strict(),
    z
      .object({ kind: z.literal("not"), child: savedFilterExpressionSchema })
      .strict(),
  ]),
);
export const SavedFilterDefinitionSchema = z
  .object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(120),
    description: z.string().max(2_000),
    visibility: z.literal("team"),
    scopePreference: z.enum(["auto", "event", "session", "visitor"]),
    filter: z
      .object({
        version: z.literal(1),
        root: savedFilterExpressionSchema.nullable(),
      })
      .strict(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export const SavedFilterPageSchema = z
  .object({
    items: z.array(SavedFilterDefinitionSchema),
    pagination: z
      .object({
        limit: z.number().int().min(1).max(1000),
        nextCursor: z.string().max(12_288).nullable(),
        hasMore: z.boolean(),
        returned: z.number().int().min(0).max(1000),
      })
      .strict(),
  })
  .strict();
export const ListTeamVisibleSavedFiltersInputSchema = z
  .object({
    siteId: z.string().min(1).max(256),
    page: z
      .object({
        limit: z.number().int().min(1).max(1000).default(100),
        cursor: z.string().min(1).max(12_288).nullable().optional(),
      })
      .strict()
      .default({ limit: 100 }),
  })
  .strict();
export const GetTeamVisibleSavedFilterInputSchema = z
  .object({
    siteId: z.string().min(1).max(256),
    id: z.string().min(1).max(256),
  })
  .strict();
export type SavedFilterDefinition = z.infer<typeof SavedFilterDefinitionSchema>;
export type SavedFilterPage = z.infer<typeof SavedFilterPageSchema>;
export type ListTeamVisibleSavedFiltersInput = z.infer<
  typeof ListTeamVisibleSavedFiltersInputSchema
>;
export type GetTeamVisibleSavedFilterInput = z.infer<
  typeof GetTeamVisibleSavedFilterInputSchema
>;
const SiteIdSchema = z.string().min(1).max(256);
export const SiteResourceSchema = z
  .object({
    id: SiteIdSchema,
    name: z.string().min(1).max(120),
    domain: z.string().max(255),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    sharing: z
      .object({ publicEnabled: z.boolean(), publicSlug: z.string().nullable() })
      .strict(),
    links: z.record(z.string(), z.string()),
  })
  .strict();
/** A Project retains its legacy siteId. A null domain denotes a row needing repair. */
export const ProjectResourceSchema = z
  .object({
    id: SiteIdSchema,
    teamId: z.string().min(1).max(256),
    type: z.enum(PROJECT_TYPES),
    name: z.string().min(1).max(120),
    slug: z.string().min(1).max(255),
    domain: z.string().min(1).max(255).nullable(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    sharing: z
      .object({ publicEnabled: z.boolean(), publicSlug: z.string().nullable() })
      .strict(),
    links: z.record(z.string(), z.string()),
  })
  .strict();
export const TrackingSettingsSchema = z
  .object({
    trackPageviews: z.literal(true),
    trackQuery: z.boolean(),
    trackHash: z.boolean(),
    trackCustomEvents: z.literal(true),
    trackEngagement: z.literal(true),
    trackWebVitals: z.boolean(),
    autoTrackOutboundLinks: z.boolean(),
    trackingStrength: z.enum(["strong", "smart", "weak"]),
    allowedDomains: z
      .array(z.string())
      .describe(
        "Legacy domain allowlist projection. When versioned blocking rules (blockingRules v1 or v2) do not govern domains, GET returns the normalized legacy list without adding the site's primary domain; domain restriction takes effect only when entries compile into executable collector allow rules (include the site's primary domain if it should remain allowed), whereas an empty list or a legacy list whose entries compile to zero rules imposes no domain allowlist restriction. When versioned blocking rules (v1 or v2) govern domains, this legacy field is empty and effective domain filtering is governed by the versioned blocking rules.",
      ),
    excludedPaths: z
      .array(z.string())
      .describe(
        "Legacy excluded path list projection. Empty when versioned blocking rules (blockingRules v1 or v2) govern paths.",
      ),
  })
  .strict();
export const VisitorIdentificationModeSchema = z.enum([
  "persistent_local_storage",
  "eu_daily_hash_non_eu_local_storage",
  "daily_server_hash",
]);
export const PrivacySettingsSchema = z
  .object({
    respectDoNotTrack: z.boolean(),
    anonymizeIp: z.literal(true),
    euMode: z.boolean(),
    trackingStrength: z.enum(["strong", "smart", "weak"]).optional().meta({
      description:
        "Effective visitor identification strength (`strong`, `smart`, or `weak`). Included when `includeDetails=true`.",
    }),
    visitorIdentificationMode: VisitorIdentificationModeSchema.optional().meta({
      description:
        "Derived visitor identification behavior: `persistent_local_storage` for `strong`, `eu_daily_hash_non_eu_local_storage` for `smart`, or `daily_server_hash` for `weak`. Included when `includeDetails=true`.",
    }),
    trafficRetentionPolicy: z.literal("indefinite").optional().meta({
      description:
        "D1 analytics traffic retention policy. Built-in scheduled maintenance never deletes visit or event tables; traffic stays in D1 until removed (for example by deleting a site). Included when `includeDetails=true`.",
    }),
    visitorTokenMode: z.literal("daily").meta({
      deprecated: true,
      description:
        "Deprecated legacy v1 field retained for compatibility. Always returns `daily`; request `includeDetails=true` and inspect `trackingStrength` and `visitorIdentificationMode` for actual visitor identification behavior.",
    }),
    dataRetentionDays: z.literal(180).meta({
      deprecated: true,
      description:
        "Deprecated legacy v1 field retained for compatibility. Always returns `180`; D1 traffic tables are retained indefinitely (request `includeDetails=true` to inspect `trafficRetentionPolicy`).",
    }),
  })
  .strict();
export const SharingSettingsSchema = z
  .object({ publicEnabled: z.boolean(), publicSlug: z.string().nullable() })
  .strict();
export const TrackingScriptSchema = z
  .object({ siteId: SiteIdSchema, src: z.string().url(), snippet: z.string() })
  .strict();
const FunnelStepSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().max(120).optional(),
    filterDsl: z.string().min(1),
  })
  .strict();
export const FunnelResourceSchema = z
  .object({
    id: SiteIdSchema,
    siteId: SiteIdSchema,
    name: z.string().min(1).max(200),
    filterDslVersion: z.literal(1),
    progressionScope: z.enum(["session", "visitor"]),
    conversionWindowMs: z.number().finite().nullable(),
    steps: z.array(FunnelStepSchema).min(1),
    semanticFingerprint: z.string().min(1),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    links: z.record(z.string(), z.string()),
  })
  .strict();
const ResourcePageRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(200).default(100),
    cursor: z.string().min(1).max(12_288).nullable().optional(),
  })
  .strict()
  .default({ limit: 100 });
const ProjectPageRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(200).default(100),
    cursor: z.string().min(1).max(12_288).nullable().optional(),
    search: z.string().trim().max(96).optional(),
  })
  .strict()
  .default({ limit: 100 });
const GoalResourcePageRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(12_288).nullable().optional(),
  })
  .strict()
  .default({ limit: 50 });
const ResourcePaginationMetaSchema = z
  .object({
    limit: z.number().int().min(1).max(200),
    returned: z.number().int().min(0).max(200),
    hasMore: z.boolean(),
    nextCursor: z.string().max(12_288).nullable(),
  })
  .strict();
export const SiteResourcePageSchema = z
  .object({
    items: z.array(SiteResourceSchema),
    pagination: ResourcePaginationMetaSchema,
  })
  .strict();
export const ProjectResourcePageSchema = z
  .object({
    items: z.array(ProjectResourceSchema),
    pagination: ResourcePaginationMetaSchema,
  })
  .strict();
export const FunnelResourcePageSchema = z
  .object({
    items: z.array(FunnelResourceSchema),
    pagination: ResourcePaginationMetaSchema,
  })
  .strict();
const AnnotationTimestampSchema = z.number().int().min(0).max(8.64e15);
const AnnotationFieldsSchema = z
  .object({
    occurredAt: AnnotationTimestampSchema,
    title: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
  })
  .strict();
export const AnnotationResourceSchema = z
  .object({
    id: SiteIdSchema,
    siteId: SiteIdSchema,
    occurredAt: AnnotationTimestampSchema,
    title: z.string().min(1).max(120),
    description: z.string().max(2000),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export const AnnotationResourcePageSchema = z
  .object({
    items: z.array(AnnotationResourceSchema),
    pagination: ResourcePaginationMetaSchema,
  })
  .strict();
export const ListAnnotationsInputSchema = z
  .object({
    siteId: SiteIdSchema,
    from: AnnotationTimestampSchema.optional(),
    to: AnnotationTimestampSchema.optional(),
    page: ResourcePageRequestSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.from === undefined ||
      value.to === undefined ||
      value.from < value.to,
    "from must precede to",
  );
export const GetAnnotationInputSchema = z
  .object({
    siteId: SiteIdSchema,
    annotationId: SiteIdSchema,
  })
  .strict();
export const CreateAnnotationBodySchema = AnnotationFieldsSchema;
export const UpdateAnnotationBodySchema =
  AnnotationFieldsSchema.partial().refine(
    (value) => Object.keys(value).length > 0,
  );
export const CreateAnnotationInputSchema = AnnotationFieldsSchema.extend({
  siteId: SiteIdSchema,
}).strict();
export const UpdateAnnotationInputSchema = AnnotationFieldsSchema.partial()
  .extend({
    siteId: SiteIdSchema,
    annotationId: SiteIdSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.occurredAt !== undefined ||
      value.title !== undefined ||
      value.description !== undefined,
    "An annotation patch must change at least one field",
  );

export const ListSitesInputSchema = z
  .object({ page: ResourcePageRequestSchema })
  .strict();
export const CreateSiteInputSchema = SiteCreateInputSchema;
export const GetSiteInputSchema = z.object({ siteId: SiteIdSchema }).strict();
const sitePatchRefinement = (value: z.infer<typeof SiteUpdateInputSchema>) =>
  value.name !== undefined ||
  value.domain !== undefined ||
  value.publicEnabled !== undefined ||
  value.publicSlug !== undefined;
export const UpdateSiteBodySchema = SiteUpdateInputSchema.refine(
  sitePatchRefinement,
  "A site patch must change at least one field",
);
export const UpdateSiteInputSchema = SiteUpdateInputSchema.extend({
  siteId: SiteIdSchema,
})
  .strict()
  .refine(sitePatchRefinement, "A site patch must change at least one field");
export const DeleteSiteInputSchema = GetSiteInputSchema;
export const ListProjectsInputSchema = z
  .object({ page: ProjectPageRequestSchema })
  .strict();
export const CreateProjectInputSchema = SiteCreateInputSchema;
export const GetProjectInputSchema = z
  .object({ projectId: SiteIdSchema })
  .strict();
const ProjectUpdateFieldsSchema = SiteUpdateInputSchema.extend({
  slug: z.string().trim().min(1).max(255).optional(),
}).strict();
const projectPatchRefinement = (
  value: z.infer<typeof ProjectUpdateFieldsSchema>,
) =>
  value.name !== undefined ||
  value.domain !== undefined ||
  value.slug !== undefined ||
  value.publicEnabled !== undefined ||
  value.publicSlug !== undefined;
export const UpdateProjectBodySchema = ProjectUpdateFieldsSchema.refine(
  projectPatchRefinement,
  "A project patch must change at least one field",
);
export const UpdateProjectInputSchema = ProjectUpdateFieldsSchema.extend({
  projectId: SiteIdSchema,
})
  .strict()
  .refine(
    projectPatchRefinement,
    "A project patch must change at least one field",
  );
export const DeleteProjectInputSchema = GetProjectInputSchema;
export const SiteSettingsInputSchema = GetSiteInputSchema;
export const GetPrivacySettingsInputSchema = SiteSettingsInputSchema.extend({
  includeDetails: z.boolean().optional(),
}).strict();
export const TrackingScriptInputSchema = SiteSettingsInputSchema.extend({
  origin: z.string().url(),
}).strict();
const TrackingSettingsPatchFieldsSchema = z
  .object({
    trackQuery: z.boolean().optional(),
    trackHash: z.boolean().optional(),
    trackWebVitals: z.boolean().optional(),
    autoTrackOutboundLinks: z.boolean().optional(),
    trackingStrength: z.enum(["strong", "smart", "weak"]).optional(),
    allowedDomains: z.array(z.string()).optional(),
    excludedPaths: z.array(z.string()).optional(),
  })
  .strict();
const trackingSettingsPatchRefinement = (
  value: z.infer<typeof TrackingSettingsPatchFieldsSchema>,
) =>
  value.trackQuery !== undefined ||
  value.trackHash !== undefined ||
  value.trackWebVitals !== undefined ||
  value.autoTrackOutboundLinks !== undefined ||
  value.trackingStrength !== undefined ||
  value.allowedDomains !== undefined ||
  value.excludedPaths !== undefined;
export const UpdateTrackingSettingsBodySchema =
  TrackingSettingsPatchFieldsSchema.refine(
    trackingSettingsPatchRefinement,
    "A tracking settings patch must change at least one field",
  );
export const UpdateTrackingSettingsInputSchema =
  TrackingSettingsPatchFieldsSchema.extend({
    siteId: SiteIdSchema,
  }).refine(
    trackingSettingsPatchRefinement,
    "A tracking settings patch must change at least one field",
  );
const PrivacySettingsPatchFieldsSchema = z
  .object({
    respectDoNotTrack: z.boolean().optional(),
    euMode: z.boolean().optional(),
    trackingStrength: z.enum(["strong", "smart", "weak"]).optional(),
  })
  .strict();
const privacySettingsPatchRefinement = (
  value: z.infer<typeof PrivacySettingsPatchFieldsSchema>,
) =>
  value.respectDoNotTrack !== undefined ||
  value.euMode !== undefined ||
  value.trackingStrength !== undefined;
const privacySettingsPatchConsistencyRefinement = (
  value: z.infer<typeof PrivacySettingsPatchFieldsSchema>,
) => {
  if (value.euMode === undefined || value.trackingStrength === undefined) {
    return true;
  }
  return value.euMode
    ? value.trackingStrength === "weak"
    : value.trackingStrength !== "weak";
};
export const UpdatePrivacySettingsBodySchema =
  PrivacySettingsPatchFieldsSchema.refine(
    privacySettingsPatchRefinement,
    "A privacy settings patch must change at least one field",
  ).refine(
    privacySettingsPatchConsistencyRefinement,
    "euMode and trackingStrength conflict: euMode=true requires trackingStrength='weak', and euMode=false cannot be combined with trackingStrength='weak'",
  );
export const UpdatePrivacySettingsInputSchema =
  PrivacySettingsPatchFieldsSchema.extend({
    siteId: SiteIdSchema,
    includeDetails: z.boolean().optional(),
  })
    .refine(
      privacySettingsPatchRefinement,
      "A privacy settings patch must change at least one field",
    )
    .refine(
      privacySettingsPatchConsistencyRefinement,
      "euMode and trackingStrength conflict: euMode=true requires trackingStrength='weak', and euMode=false cannot be combined with trackingStrength='weak'",
    );
const SharingSettingsPatchFieldsSchema = z
  .object({
    publicEnabled: z.boolean().optional(),
    publicSlug: z.string().nullable().optional(),
  })
  .strict();
const sharingSettingsPatchRefinement = (
  value: z.infer<typeof SharingSettingsPatchFieldsSchema>,
) => value.publicEnabled !== undefined || value.publicSlug !== undefined;
export const UpdateSharingSettingsBodySchema =
  SharingSettingsPatchFieldsSchema.refine(
    sharingSettingsPatchRefinement,
    "A sharing settings patch must change at least one field",
  );
export const UpdateSharingSettingsInputSchema =
  SharingSettingsPatchFieldsSchema.extend({
    siteId: SiteIdSchema,
  }).refine(
    sharingSettingsPatchRefinement,
    "A sharing settings patch must change at least one field",
  );
export const CreateFunnelInputSchema = FunnelCreateInputSchema.extend({
  siteId: SiteIdSchema,
}).strict();
/** Body schema used by generated clients; the site id comes from the path. */
export const CreateFunnelBodySchema = FunnelCreateInputSchema;
export const ListFunnelsInputSchema = z
  .object({ siteId: SiteIdSchema, page: ResourcePageRequestSchema })
  .strict();
export const GetFunnelInputSchema = z
  .object({ siteId: SiteIdSchema, funnelId: SiteIdSchema })
  .strict();
const funnelPatchRefinement = (
  value: z.infer<typeof FunnelUpdateInputSchema>,
) =>
  value.name !== undefined ||
  value.filterDslVersion !== undefined ||
  value.progressionScope !== undefined ||
  value.conversionWindowMs !== undefined ||
  value.steps !== undefined;
export const UpdateFunnelBodySchema = FunnelUpdateInputSchema.refine(
  funnelPatchRefinement,
  "A funnel patch must change at least one field",
);
export const UpdateFunnelInputSchema = FunnelUpdateInputSchema.extend({
  siteId: SiteIdSchema,
  funnelId: SiteIdSchema,
})
  .strict()
  .refine(
    funnelPatchRefinement,
    "A funnel patch must change at least one field",
  );
const GoalConfigInputSchema = z
  .object({
    filterDslVersion: z.literal(1).default(1),
    filterDsl: z.string().min(1).max(FILTER_DSL_MAX_LENGTH),
  })
  .strict();
export const GoalResourceSchema = z
  .object({
    id: SiteIdSchema,
    siteId: SiteIdSchema,
    name: z.string().min(1).max(200),
    filterDslVersion: z.literal(1),
    filterDsl: z.string().min(1).max(FILTER_DSL_MAX_LENGTH),
    semanticFingerprint: z.string().min(1),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    links: z.record(z.string(), z.string()),
  })
  .strict();
export const GoalResourcePageSchema = z
  .object({
    items: z.array(GoalResourceSchema),
    pagination: ResourcePaginationMetaSchema,
  })
  .strict();
export const CreateGoalInputSchema = GoalConfigInputSchema.extend({
  siteId: SiteIdSchema,
  name: z.string().min(1).max(200),
}).strict();
export const CreateGoalBodySchema = GoalConfigInputSchema.extend({
  name: z.string().min(1).max(200),
}).strict();
export const ListGoalsInputSchema = z
  .object({ siteId: SiteIdSchema, page: GoalResourcePageRequestSchema })
  .strict();
export const GetGoalInputSchema = z
  .object({ siteId: SiteIdSchema, goalId: SiteIdSchema })
  .strict();
const goalPatchRefinement = (value: {
  name?: string;
  filterDslVersion?: 1;
  filterDsl?: string;
}) =>
  value.name !== undefined ||
  value.filterDslVersion !== undefined ||
  value.filterDsl !== undefined;
const GoalPatchInputSchema = GoalConfigInputSchema.partial()
  .extend({ name: z.string().min(1).max(200).optional() })
  .strict();
export const UpdateGoalBodySchema = GoalPatchInputSchema.refine(
  goalPatchRefinement,
  "A goal patch must change at least one field",
);
export const UpdateGoalInputSchema = GoalPatchInputSchema.extend({
  siteId: SiteIdSchema,
  goalId: SiteIdSchema,
})
  .strict()
  .refine(goalPatchRefinement, "A goal patch must change at least one field");
export type SiteResource = z.infer<typeof SiteResourceSchema>;
export type ProjectResource = z.infer<typeof ProjectResourceSchema>;
export type TrackingSettings = z.infer<typeof TrackingSettingsSchema>;
export type PrivacySettings = z.infer<typeof PrivacySettingsSchema>;
export type SharingSettings = z.infer<typeof SharingSettingsSchema>;
export type TrackingScript = z.infer<typeof TrackingScriptSchema>;
export type FunnelResource = z.infer<typeof FunnelResourceSchema>;
export type GoalResource = z.infer<typeof GoalResourceSchema>;
export type ListSitesInput = z.infer<typeof ListSitesInputSchema>;
export type ListProjectsInput = z.infer<typeof ListProjectsInputSchema>;
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;
export type GetProjectInput = z.infer<typeof GetProjectInputSchema>;
export type UpdateProjectInput = z.infer<typeof UpdateProjectInputSchema>;
export type DeleteProjectInput = z.infer<typeof DeleteProjectInputSchema>;
export type ListFunnelsInput = z.infer<typeof ListFunnelsInputSchema>;
export type ListGoalsInput = z.infer<typeof ListGoalsInputSchema>;
export type SiteResourcePage = z.infer<typeof SiteResourcePageSchema>;
export type ProjectResourcePage = z.infer<typeof ProjectResourcePageSchema>;
export type FunnelResourcePage = z.infer<typeof FunnelResourcePageSchema>;
export type GoalResourcePage = z.infer<typeof GoalResourcePageSchema>;
