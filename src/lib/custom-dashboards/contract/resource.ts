import { z } from "zod";

import type { DashboardConfig } from "./config";

export const DASHBOARD_VISIBILITIES = ["private", "team"] as const;
export type DashboardVisibility = (typeof DASHBOARD_VISIBILITIES)[number];

/** Navigation metadata only: never includes config or analytics. */
export interface DashboardSummary {
  readonly id: string;
  /** null for personal dashboards. */
  readonly teamId: string | null;
  readonly visibility: DashboardVisibility;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly ownerUserId: string;
  readonly ownerName: string;
  readonly isOwner: boolean;
  /** Only the owner edits. */
  readonly canEdit: boolean;
  /** Owner, or a team owner/admin for a team-visible dashboard. */
  readonly canDelete: boolean;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface DashboardDetail extends DashboardSummary {
  readonly configVersion: number;
  readonly config: DashboardConfig;
}

export interface DashboardListResponse {
  readonly items: readonly DashboardSummary[];
}

export const DASHBOARD_NAME_MAX = 120;
export const DASHBOARD_DESCRIPTION_MAX = 2_000;
export const DASHBOARD_ICON_MAX = 64;

const metadata = {
  name: z.string().trim().min(1).max(DASHBOARD_NAME_MAX),
  description: z.string().max(DASHBOARD_DESCRIPTION_MAX).default(""),
  icon: z
    .string()
    .regex(/^[a-z0-9-]{0,64}$/)
    .default(""),
  visibility: z.enum(DASHBOARD_VISIBILITIES).default("private"),
};

export const dashboardCreateFields = {
  teamId: z.string().min(1).max(120).nullable(),
  ...metadata,
};

export const dashboardUpdateFields = {
  expectedRevision: z.number().int().min(1),
  name: metadata.name.optional(),
  description: z.string().max(DASHBOARD_DESCRIPTION_MAX).optional(),
  icon: z
    .string()
    .regex(/^[a-z0-9-]{0,64}$/)
    .optional(),
  visibility: z.enum(DASHBOARD_VISIBILITIES).optional(),
};

/** Stable machine codes; the UI maps them to localized text. */
export const DASHBOARD_ERROR_CODES = [
  "invalid_dashboard",
  "invalid_range",
  "invalid_time_zone",
  "dashboard_too_large",
  "dashboard_not_found",
  "dashboard_forbidden",
  "dashboard_revision_conflict",
  "dashboard_source_out_of_scope",
  "dashboard_incomplete_card",
] as const;
export type DashboardErrorCode = (typeof DASHBOARD_ERROR_CODES)[number];
