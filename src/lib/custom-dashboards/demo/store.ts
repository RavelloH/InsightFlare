import type { DashboardConfig } from "@/lib/custom-dashboards/contract/config";
import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  createDashboardInputSchema,
  type DashboardDetail,
  type DashboardSummary,
  updateDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource";
import {
  incompleteCardIds,
  unsupportedSizeCardIds,
} from "@/lib/custom-dashboards/contract/visualizations";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";

/**
 * In-memory dashboards for the public demo. Per-isolate and reset on deploy,
 * like the other demo resources; nothing here is persisted.
 */
const DEMO_USER_ID = "demo-user-001";
const DEMO_USER_NAME = "Demo User";
const DEMO_SITE_ID = "demo-site-001";

interface StoredDashboard {
  detail: DashboardDetail;
}

const store = new Map<string, StoredDashboard>();
let seeded = false;

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function metricCard(
  id: string,
  title: string,
  definitionId: string,
  trend: "area" | "sparkline" | "off" = "area",
) {
  return {
    id,
    title,
    visualization: { type: "metric" as const, options: { trend } },
    slots: {
      value: {
        type: { definitionId, shape: "scalar" as const, semanticParams: {} },
        bindings: [
          {
            id: `${id}-b1`,
            source: { type: "site" as const, siteId: DEMO_SITE_ID },
            context: { filterMode: "inherit" as const },
          },
        ],
      },
    },
  };
}

export function demoOverviewConfig(): DashboardConfig {
  return dashboardConfigSchema.parse({
    defaults: { range: { preset: "7d" }, comparison: { mode: "previous" } },
    cards: [
      metricCard("visitors", "", "traffic.visitors"),
      metricCard("views", "", "traffic.views"),
      metricCard("sessions", "", "traffic.sessions"),
      metricCard("bounce", "", "traffic.bounce-rate"),
      metricCard("duration", "", "traffic.avg-duration", "sparkline"),
      metricCard("per-session", "", "traffic.views-per-session", "sparkline"),
    ],
    layout: {
      baseColumns: 6,
      items: [
        { cardId: "visitors", size: "cube" },
        { cardId: "views", size: "cube" },
        { cardId: "sessions", size: "bigCube" },
        { cardId: "bounce", size: "fat" },
        { cardId: "duration", size: "cube" },
        { cardId: "per-session", size: "cube" },
      ],
    },
  });
}

function seed(): void {
  if (seeded) return;
  seeded = true;
  const createdAt = now() - 3_600;
  const base = {
    ownerUserId: DEMO_USER_ID,
    ownerName: DEMO_USER_NAME,
    isOwner: true,
    canEdit: true,
    canDelete: true,
    revision: 1,
    createdAt,
    updatedAt: createdAt,
    configVersion: 1,
    description: "",
    icon: "",
  };
  for (const dashboard of demoShowcaseDashboards()) {
    const { sharedBy, ...rest } = dashboard;
    const detail: DashboardDetail = {
      ...base,
      ...rest,
      ...(sharedBy
        ? {
            ownerUserId: sharedBy.userId,
            ownerName: sharedBy.name,
            isOwner: false,
            // The demo user owns the team: may delete, never edit.
            canEdit: false,
          }
        : {}),
    };
    store.set(detail.id, { detail });
  }
}

function summary(detail: DashboardDetail): DashboardSummary {
  const { config: _config, configVersion: _version, ...rest } = detail;
  return rest;
}

type DemoResult = { status: number; body: unknown };

const error = (status: number, code: string): DemoResult => ({
  status,
  body: { ok: false, error: { code, message: code } },
});

export function handleDemoDashboards(input: {
  readonly method: string;
  readonly dashboardId?: string;
  readonly teamId: string | null;
  readonly body: unknown;
}): DemoResult {
  seed();
  const { method, dashboardId } = input;
  if (!dashboardId) {
    if (method === "GET") {
      const items = [...store.values()]
        .map((entry) => entry.detail)
        .filter((detail) => detail.teamId === input.teamId)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(summary);
      return { status: 200, body: { items } };
    }
    if (method === "POST") {
      const parsed = createDashboardInputSchema.safeParse(input.body);
      if (!parsed.success) return error(400, "invalid_dashboard");
      if (incompleteCardIds(parsed.data.config).length > 0)
        return error(400, "dashboard_incomplete_card");
      if (unsupportedSizeCardIds(parsed.data.config).length > 0)
        return error(400, "invalid_dashboard");
      const timestamp = now();
      const detail: DashboardDetail = {
        id: crypto.randomUUID(),
        teamId: parsed.data.teamId,
        visibility: parsed.data.visibility,
        name: parsed.data.name,
        description: parsed.data.description,
        icon: parsed.data.icon,
        ownerUserId: DEMO_USER_ID,
        ownerName: DEMO_USER_NAME,
        isOwner: true,
        canEdit: true,
        canDelete: true,
        revision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        configVersion: 1,
        config: parsed.data.config,
      };
      store.set(detail.id, { detail });
      return { status: 201, body: { dashboard: detail } };
    }
    return error(405, "method_not_allowed");
  }
  const entry = store.get(dashboardId);
  if (!entry) return error(404, "dashboard_not_found");
  if (method === "GET")
    return { status: 200, body: { dashboard: entry.detail } };
  if (method === "DELETE") {
    store.delete(dashboardId);
    return { status: 200, body: { deletedId: dashboardId } };
  }
  if (method === "PATCH") {
    if (!entry.detail.canEdit) return error(403, "dashboard_forbidden");
    const parsed = updateDashboardInputSchema.safeParse(input.body);
    if (!parsed.success || Object.keys(parsed.data).length < 2)
      return error(400, "invalid_dashboard");
    if (parsed.data.expectedRevision !== entry.detail.revision)
      return {
        status: 409,
        body: {
          ok: false,
          error: {
            code: "dashboard_revision_conflict",
            message: "dashboard_revision_conflict",
            currentRevision: entry.detail.revision,
          },
        },
      };
    const { expectedRevision: _expected, ...changes } = parsed.data;
    if (changes.config && incompleteCardIds(changes.config).length > 0)
      return error(400, "dashboard_incomplete_card");
    entry.detail = {
      ...entry.detail,
      ...Object.fromEntries(
        Object.entries(changes).filter(([, value]) => value !== undefined),
      ),
      revision: entry.detail.revision + 1,
      updatedAt: now(),
    } as DashboardDetail;
    return { status: 200, body: { dashboard: entry.detail } };
  }
  return error(405, "method_not_allowed");
}

/** The tab-local checkpoint shares the lifetime of referenced goal/funnel definitions. */
export function snapshotDemoDashboards(): DashboardDetail[] {
  seed();
  return structuredClone([...store.values()].map((entry) => entry.detail));
}

export function restoreDemoDashboards(items: DashboardDetail[]): void {
  seeded = true;
  store.clear();
  for (const detail of structuredClone(items)) store.set(detail.id, { detail });
}
