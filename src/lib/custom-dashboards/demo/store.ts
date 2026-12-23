import { parseCanvasCardBatchIds } from "@/lib/custom-dashboards/contract/canvas-http";
import type { DashboardConfig } from "@/lib/custom-dashboards/contract/config";
import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  isDashboardConfigV2,
  migrateDashboardConfigV1,
  serializeDashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type {
  DashboardDetail,
  DashboardSummary,
} from "@/lib/custom-dashboards/contract/resource";
import {
  applyCanvasCardSelection,
  createCanvasDashboardInputSchema,
  type DashboardTransportDetail,
  parseCanvasCardReference,
  parseCanvasCardSelection,
  previewCanvasCardSchema,
  updateCanvasDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import { compileCanvasVisualization } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  incompleteCardIds,
  unsupportedSizeCardIds,
} from "@/lib/custom-dashboards/contract/visualizations";
import {
  CANVAS_GALLERY_DASHBOARD_ID,
  canvasGalleryDashboard,
  type CanvasGalleryLocale,
  demoCanvasShowcases,
  isHiddenCanvasShowcase,
} from "@/lib/custom-dashboards/demo/canvas-showcases";
import { demoShowcaseDashboards } from "@/lib/custom-dashboards/demo/showcase";
import { parseCanvasFactBrushSelection } from "@/lib/custom-dashboards/query/canvas-fact-brush";
import { getDemoTeams } from "@/lib/demo/admin/users";
import {
  MAX_DEMO_SESSION_DASHBOARDS,
  sessionDashboardId,
  sessionRecord,
} from "@/lib/demo/transport/dashboard-session";

/**
 * In-memory dashboards for the public demo. Per-isolate and reset on deploy,
 * like the other demo resources. The browser can overlay validated edits from
 * its own tab session; nothing is persisted on this server.
 */
const DEMO_USER_ID = "demo-user-001";
const DEMO_USER_NAME = "Demo User";
const DEMO_SITE_ID = "demo-site-001";

interface StoredDashboard {
  detail: DashboardTransportDetail;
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

/**
 * The gallery reads in the visitor's language, the rest of the demo in
 * English. An edited gallery keeps what its visitor saved.
 */
function localizeGallery(locale: CanvasGalleryLocale): void {
  const stored = store.get(CANVAS_GALLERY_DASHBOARD_ID);
  if (!stored || stored.detail.revision !== 1) return;
  const gallery = canvasGalleryDashboard(locale);
  if (stored.detail.name !== gallery.name)
    store.set(gallery.id, {
      detail: { ...stored.detail, ...gallery } as DashboardTransportDetail,
    });
}

function seed(): void {
  if (seeded) return;
  const createdAt = now() - 3_600;
  const fixtures = new Map<string, StoredDashboard>();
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
    fixtures.set(detail.id, { detail });
  }
  for (const dashboard of demoCanvasShowcases()) {
    const detail: DashboardTransportDetail = {
      ...base,
      // The newest, so the gallery leads the list.
      ...(dashboard.id === CANVAS_GALLERY_DASHBOARD_ID
        ? { updatedAt: createdAt + 60 }
        : {}),
      ...dashboard,
      teamId: null,
      visibility: "private",
      configVersion: 2,
      storedConfigVersion: 2,
    };
    fixtures.set(detail.id, { detail });
  }
  for (const [id, fixture] of fixtures) store.set(id, fixture);
  seeded = true;
}

function summary(detail: DashboardTransportDetail): DashboardSummary {
  const { config: _config, configVersion: _version, ...rest } = detail;
  if ("storedConfigVersion" in rest) {
    const { storedConfigVersion: _stored, ...visible } = rest;
    return visible;
  }
  return rest;
}

function visibleDetail(
  detail: DashboardTransportDetail,
  requested?: number,
): DashboardTransportDetail {
  if (requested !== 2 || isDashboardConfigV2(detail.config)) return detail;
  return {
    ...detail,
    configVersion: 2,
    storedConfigVersion: 1,
    config: migrateDashboardConfigV1(detail.config),
  };
}

function demoConfig(
  input: DashboardConfig | DashboardConfigV2,
): DashboardConfigV2 | DemoResult {
  if (!isDashboardConfigV2(input)) {
    if (incompleteCardIds(input).length > 0)
      return error(400, "dashboard_incomplete_card");
    if (unsupportedSizeCardIds(input).length > 0)
      return error(400, "invalid_dashboard");
    input = migrateDashboardConfigV1(input);
  }
  const sizes = [
    ...input.layout.items,
    ...Object.values(input.layout.overrides).flatMap((override) =>
      Object.entries(override?.sizes ?? {}).map(([cardId, size]) => ({
        cardId,
        size,
      })),
    ),
  ];
  for (const { cardId, size } of sizes) {
    const card = input.cards.find((entry) => entry.id === cardId);
    if (!card || !compileCanvasVisualization(card.visualization, size).ok)
      return error(400, "dashboard_incomplete_card");
  }
  return serializeDashboardConfigV2(input) === null
    ? error(413, "dashboard_too_large")
    : input;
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
  readonly configVersion?: 2;
  readonly body: unknown;
  readonly locale?: string | null;
}): DemoResult {
  seed();
  if (input.method === "GET")
    localizeGallery(input.locale?.startsWith("zh") ? "zh" : "en");
  const { method, dashboardId } = input;
  if (!dashboardId) {
    if (method === "GET") {
      const items = [...store.values()]
        .map((entry) => entry.detail)
        .filter(
          (detail) =>
            detail.teamId === input.teamId &&
            !isHiddenCanvasShowcase(detail.id),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(summary);
      return { status: 200, body: { items } };
    }
    if (method === "POST") {
      const parsed = createCanvasDashboardInputSchema.safeParse(input.body);
      if (!parsed.success) return error(400, "invalid_dashboard");
      const config = demoConfig(parsed.data.config);
      if ("status" in config) return config;
      const timestamp = now();
      const detail: DashboardTransportDetail = {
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
        configVersion: 2,
        storedConfigVersion: 2,
        config,
      };
      store.set(detail.id, { detail });
      return { status: 201, body: { dashboard: detail } };
    }
    return error(405, "method_not_allowed");
  }
  const entry = store.get(dashboardId);
  if (!entry) return error(404, "dashboard_not_found");
  if (method === "GET")
    return {
      status: 200,
      body: { dashboard: visibleDetail(entry.detail, input.configVersion) },
    };
  if (method === "DELETE") {
    store.delete(dashboardId);
    return { status: 200, body: { deletedId: dashboardId } };
  }
  if (method === "PATCH") {
    if (!entry.detail.canEdit) return error(403, "dashboard_forbidden");
    const parsed = updateCanvasDashboardInputSchema.safeParse(input.body);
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
    const {
      expectedRevision: _expected,
      config: inputConfig,
      ...changes
    } = parsed.data;
    if (entry.detail.teamId === null && changes.visibility === "team")
      return error(400, "invalid_dashboard");
    if (
      inputConfig &&
      isDashboardConfigV2(entry.detail.config) &&
      !isDashboardConfigV2(inputConfig)
    )
      return error(409, "dashboard_revision_conflict");
    const config = inputConfig ? demoConfig(inputConfig) : null;
    if (config && "status" in config) return config;
    const common = {
      ...entry.detail,
      name: changes.name ?? entry.detail.name,
      description: changes.description ?? entry.detail.description,
      icon: changes.icon ?? entry.detail.icon,
      visibility: changes.visibility ?? entry.detail.visibility,
      revision: entry.detail.revision + 1,
      updatedAt: now(),
    };
    entry.detail = config
      ? { ...common, configVersion: 2, storedConfigVersion: 2, config }
      : common;
    return {
      status: 200,
      body: { dashboard: visibleDetail(entry.detail, input.configVersion) },
    };
  }
  return error(405, "method_not_allowed");
}

/** Same existing Demo resource path; execute against the tab's local fixtures
 * rather than generating chart-specific values or updating the saved config. */
export async function handleDemoCanvasCardData(input: {
  readonly method: string;
  readonly dashboardId?: string;
  readonly params: URLSearchParams;
  readonly body: unknown;
  readonly signal?: AbortSignal;
}): Promise<DemoResult> {
  seed();
  const entry = input.dashboardId ? store.get(input.dashboardId) : undefined;
  if (!entry) return error(404, "dashboard_not_found");
  const isBatch = input.params.get("view") === "data-batch";
  const batchIds = isBatch ? parseCanvasCardBatchIds(input.params) : null;
  const cardId = input.params.get("cardId");
  if (
    isBatch
      ? input.method !== "GET" || !batchIds
      : !cardId ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(cardId) ||
        input.params.getAll("cardId").length !== 1
  )
    return error(400, "invalid_dashboard");
  let config = isDashboardConfigV2(entry.detail.config)
    ? entry.detail.config
    : migrateDashboardConfigV1(entry.detail.config);
  let selection = parseCanvasCardSelection(input.params);
  if (input.method === "POST") {
    if (!entry.detail.canEdit) return error(403, "dashboard_forbidden");
    const draft = previewCanvasCardSchema.safeParse(input.body);
    if (!draft.success) return error(400, "invalid_dashboard");
    const { config: candidate, ...options } = draft.data;
    config = candidate;
    selection = options;
  } else if (input.method !== "GET") {
    return error(405, "method_not_allowed");
  }
  const reference = parseCanvasCardReference(selection?.reference);
  const selectedFilter = parseCanvasFactBrushSelection(selection?.filterDsl);
  if (!selection || reference === null || !selectedFilter)
    return error(400, "invalid_dashboard");
  const readOptions = {
    config: applyCanvasCardSelection(config, {
      ...selection,
      filterDsl: selectedFilter.filterDsl,
    }),
    factBrush: selectedFilter.factBrush,
    timeRange: selection.timeRange,
    interval: selection.interval,
    reference,
    signal: input.signal,
    nowMs: Date.now(),
  };
  if (batchIds) {
    const [{ readDemoCanvasCardData }, { readCanvasCardBatch }] =
      await Promise.all([
        import("@/lib/demo/runtime/canvas-card-data"),
        import("@/lib/custom-dashboards/server/canvas-card-batch"),
      ]);
    let providerExecutions = 0;
    const cards = await readCanvasCardBatch(
      config,
      batchIds,
      (card, scheduler) =>
        readDemoCanvasCardData({ ...readOptions, card, scheduler }),
      {
        onExecute: () => {
          providerExecutions++;
        },
      },
    );
    // Fixture-only execution counter, observed by the real browser Worker proof.
    return {
      status: 200,
      body: { cards, diagnostics: { providerExecutions } },
    };
  }
  const card = config.cards.find((candidate) => candidate.id === cardId);
  if (!card) return error(404, "dashboard_not_found");
  const [{ readDemoCanvasCardData }, { CanvasRequestWindowError }] =
    await Promise.all([
      import("@/lib/demo/runtime/canvas-card-data"),
      import("@/lib/custom-dashboards/server/card-data"),
    ]);
  try {
    const data = await readDemoCanvasCardData({
      ...readOptions,
      card,
    });
    return { status: 200, body: { data } };
  } catch (caught) {
    if (selection.timeRange && caught instanceof CanvasRequestWindowError)
      return error(400, caught.code);
    throw caught;
  }
}

/** Overlay saved dashboard resources only, over freshly seeded fixture data.
 * The normal full in-memory Worker checkpoint has its own restore path. */
export function restoreDemoDashboardSession(input: readonly unknown[]): void {
  if (!Array.isArray(input) || input.length > MAX_DEMO_SESSION_DASHBOARDS)
    return;
  seed();
  for (const item of input) {
    const entry = sessionRecord(item);
    const id = entry?.id;
    if (!entry || !sessionDashboardId(id)) continue;
    const existing = store.get(id)?.detail;
    if (entry.kind === "deleted") {
      if (existing?.canDelete) store.delete(id);
      continue;
    }
    if (entry.kind !== "saved" || typeof entry.created !== "boolean") continue;
    if (entry.created ? !!existing : !existing?.canEdit) continue;
    const detail = sessionRecord(entry.detail);
    if (!detail) continue;
    const {
      teamId,
      name,
      description,
      icon,
      visibility,
      config,
      revision,
      createdAt,
      updatedAt,
    } = detail;
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      typeof createdAt !== "number" ||
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0 ||
      typeof updatedAt !== "number" ||
      !Number.isSafeInteger(updatedAt) ||
      updatedAt < createdAt ||
      (existing &&
        (existing.teamId !== teamId || revision <= existing.revision)) ||
      (teamId !== null && !getDemoTeams().some((team) => team.id === teamId))
    )
      continue;
    const validated = createCanvasDashboardInputSchema.safeParse({
      teamId,
      name,
      description,
      icon,
      visibility,
      config,
    });
    if (!validated.success) continue;
    const base = {
      id,
      ownerUserId: DEMO_USER_ID,
      ownerName: DEMO_USER_NAME,
      isOwner: true,
      canEdit: true,
      canDelete: true,
      ...existing,
      ...validated.data,
      revision,
      createdAt,
      updatedAt,
    };
    if (isDashboardConfigV2(validated.data.config)) {
      const normalized = demoConfig(validated.data.config);
      if ("status" in normalized) continue;
      store.set(id, {
        detail: {
          ...base,
          config: normalized,
          configVersion: 2,
          storedConfigVersion: 2,
        },
      });
    } else if (existing && !isDashboardConfigV2(existing.config)) {
      // A metadata-only save on V1 must not promote the stored config.
      store.set(id, {
        detail: { ...base, config: validated.data.config, configVersion: 1 },
      });
    }
  }
}

/** The tab-local checkpoint shares the lifetime of referenced goal/funnel definitions. */
export function snapshotDemoDashboards(): DashboardTransportDetail[] {
  seed();
  return structuredClone([...store.values()].map((entry) => entry.detail));
}

export function restoreDemoDashboards(items: DashboardTransportDetail[]): void {
  seeded = true;
  store.clear();
  for (const detail of structuredClone(items)) store.set(detail.id, { detail });
}
