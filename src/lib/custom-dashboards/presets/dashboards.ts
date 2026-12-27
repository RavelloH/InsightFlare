import {
  type DashboardRangePreset,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardConfigV2,
  dashboardConfigV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  BASE_LAYOUT_COLUMNS,
  type CardSize,
} from "@/lib/custom-dashboards/contract/sizes";

import { getCardPreset } from "./cards";
import { instantiateCardPreset } from "./instantiate";
import type { CardPresetIssue, CardPresetValues, SourceKind } from "./types";

/** A source the user picks once for every card that reads it. */
export interface DashboardPresetSlot {
  readonly id: "primary" | "secondary" | "team";
  readonly accepts: readonly SourceKind[];
}

export interface DashboardPresetCard {
  readonly preset: string;
  readonly titleKey?: string;
  readonly fixedRange?: DashboardRangePreset;
  readonly answers?: CardPresetValues;
  readonly size?: CardSize;
  /** Read under this filter alone, and named for it. */
  readonly filterDsl?: string;
}

/**
 * A set of card presets that together answer one kind of question. Like a
 * card preset it is pure data used once: a created dashboard is an ordinary
 * configuration that later versions never touch.
 *
 * Cards are listed in reading order and sized to fill every row of the
 * six-column grid. Pairs of small figures and two-column charts let the
 * same reading order flow across narrower screens.
 */
export interface DashboardPreset {
  readonly id: string;
  readonly version: number;
  readonly slots: readonly DashboardPresetSlot[];
  readonly range?: DashboardRangePreset;
  readonly cards: readonly DashboardPresetCard[];
}

const card = (
  preset: string,
  answers?: CardPresetValues,
  size?: CardSize,
): DashboardPresetCard => ({ preset, answers, size });
const named = (
  preset: string,
  titleKey: string,
  answers?: CardPresetValues,
): DashboardPresetCard => ({
  preset,
  titleKey,
  answers,
});
const figures = (...metrics: readonly string[]) =>
  metrics.map((metric) => card("traffic-kpi", { metric }));
const by = (preset: string, dimension: string, size?: CardSize) =>
  card(preset, { dimension }, size);
const trend = (metric: string, size?: CardSize) =>
  card("traffic-trend", { metric }, size);
const mobile = (
  preset: string,
  metric: string,
  titleKey: string,
): DashboardPresetCard => ({
  preset,
  answers: { metric },
  filterDsl: 'client.deviceType eq "mobile"',
  titleKey,
});

const SITE: DashboardPresetSlot = { id: "primary", accepts: ["site"] };
const traffic = figures(
  "traffic.visitors",
  "traffic.views",
  "traffic.sessions",
  "traffic.bounce-rate",
);
const depth = figures("traffic.avg-duration", "traffic.views-per-session");
const wide = (preset: string) => card(preset, undefined, "fat");
const pages = by("top-pages", "page.path");
const referrers = by("top-sources", "source.domain", "fat");
const links = by("top-sources", "source.link", "fat");
const countries = by("top-places", "geo.country", "fat");
const devices = card("device-share", { metric: "traffic.visitors" });
const entry = by("entry-exit-pages", "page.entry", "fat");
const exit = by("entry-exit-pages", "page.exit", "fat");
const events = (...metrics: string[]) =>
  metrics.map((metric) => card("event-kpi", { metric: "event." + metric }));

export const DASHBOARD_PRESETS: readonly DashboardPreset[] = [
  { id: "blank", version: 2, slots: [], cards: [] },
  {
    id: "traffic-overview",
    version: 7,
    slots: [SITE],
    range: "7d",
    cards: [
      ...traffic,
      card("previous-period"),
      card("views-and-visitors"),
      by("top-pages", "page.path", "bigCube"),
      ...depth,
      referrers,
      card("channel-share"),
      countries,
      devices,
    ],
  },
  {
    id: "today",
    version: 5,
    slots: [SITE],
    range: "today",
    cards: [
      card("online-now"),
      ...figures("traffic.visitors", "traffic.views", "traffic.sessions"),
      { ...named("daily-traffic", "hourlyVisitors"), size: "bigCube" },
      card("channel-share"),
      devices,
      pages,
      links,
      countries,
      ...events("count", "visitors"),
      card("events-over-time"),
      wide("top-events"),
    ],
  },
  {
    id: "trends",
    version: 1,
    slots: [SITE],
    range: "90d",
    cards: [
      ...traffic,
      named("moving-average", "rollingViews"),
      card("activity-calendar"),
      card("previous-period"),
      { ...wide("active-hours"), fixedRange: "7d", titleKey: "activeWeek" },
      wide("daily-change"),
      card("cumulative-traffic"),
      trend("traffic.bounce-rate"),
      trend("traffic.avg-duration"),
    ],
  },
  {
    id: "content",
    version: 7,
    slots: [SITE],
    range: "30d",
    cards: [
      by("top-pages", "page.path", "bigCube"),
      ...figures("traffic.views", "traffic.visitors"),
      ...depth,
      entry,
      exit,
      {
        ...named("page-trend", "weeklyPages", { interval: "week" }),
        size: "fat",
      },
      card("page-quality"),
      card("read-time-range"),
      wide("typical-read-time"),
      card("read-time-distribution"),
    ],
  },
  {
    id: "acquisition",
    version: 7,
    slots: [SITE],
    range: "30d",
    cards: [
      card("channel-share"),
      ...traffic,
      referrers,
      named("source-quality", "sourceBubble"),
      named("source-trend", "sourceViews"),
      links,
      card("campaigns"),
      entry,
      trend("traffic.bounce-rate"),
    ],
  },
  {
    id: "audience",
    version: 5,
    slots: [SITE],
    range: "30d",
    cards: [
      ...figures("traffic.visitors", "traffic.sessions"),
      devices,
      by("top-technology", "client.language", "fat"),
      card("browsers-by-device"),
      by("top-technology", "client.osVersion", "fat"),
      by("top-technology", "client.screenSize", "fat"),
      by("top-technology", "client.browser", "fat"),
      countries,
      wide("session-length-by-device"),
      card("visit-frequency"),
      card("session-depth"),
    ],
  },
  {
    id: "engagement",
    version: 5,
    slots: [SITE],
    range: "30d",
    cards: [
      ...depth,
      card("returning-visitors"),
      ...figures("traffic.sessions", "traffic.bounce-rate"),
      card("session-depth"),
      card("visit-frequency"),
      trend("traffic.avg-duration"),
      card("session-length-by-device"),
      trend("traffic.bounce-rate"),
      card("read-time-share"),
      exit,
    ],
  },
  {
    id: "events",
    version: 1,
    slots: [SITE],
    range: "30d",
    cards: [
      ...events("count", "types", "visitors"),
      card("event-participation"),
      card("events-over-time", undefined, "bigCube"),
      { ...named("top-events", "eventRanking"), size: "bigCube" },
      ...events("sessions", "avg-per-session"),
      named("traffic-trend", "siteVisitors", { metric: "traffic.visitors" }),
      named("traffic-trend", "siteSessions", { metric: "traffic.sessions" }),
      named("channel-share", "siteChannels"),
      { ...pages, titleKey: "sitePages" },
      { ...devices, titleKey: "siteDevices" },
    ],
  },
  {
    id: "web-vitals",
    version: 5,
    slots: [SITE],
    range: "30d",
    cards: [
      ...["lcp", "inp", "cls"].map((name) =>
        named("vital-gauge", name + "P75", { metric: "performance." + name }),
      ),
      ...["fcp", "ttfb"].map((name) =>
        card("vital-kpi", { metric: "performance." + name }),
      ),
      mobile("vital-kpi", "performance.lcp", "mobileLcp"),
      named("vital-range", "lcpRange", { metric: "performance.lcp" }),
      named("vital-trend", "inpP75", { metric: "performance.inp" }),
      mobile("vital-trend", "performance.inp", "mobileInp"),
      named("vital-trend", "clsP75", { metric: "performance.cls" }),
      mobile("vital-trend", "performance.cls", "mobileCls"),
      card("vital-trend", { metric: "performance.fcp" }),
      card("vital-trend", { metric: "performance.ttfb" }),
      devices,
    ],
  },
  {
    id: "geography",
    version: 3,
    slots: [SITE],
    range: "30d",
    cards: [
      countries,
      card("world-map"),
      by("top-places", "geo.continent", "fat"),
      by("top-places", "geo.region", "fat"),
      by("top-places", "geo.city", "fat"),
      by("top-technology", "client.language", "fat"),
      by("top-places", "geo.timezone", "fat"),
      named("places-breakdown", "regionViews"),
      by("top-places", "geo.organization", "fat"),
      devices,
    ],
  },
  {
    id: "site-comparison",
    version: 6,
    slots: [SITE, { id: "secondary", accepts: ["site"] }],
    range: "30d",
    cards: [
      named("growth-index", "viewsIndex"),
      card("site-comparison"),
      named("traffic-gap", "viewsGap"),
      card("site-comparison", { metric: "traffic.bounce-rate" }),
      card("site-comparison", { metric: "traffic.avg-duration" }),
      by("site-comparison-bars", "source.channel", "fat"),
      named("site-differences", "deviceVisitors"),
      by("site-comparison-bars", "geo.country", "fat"),
      by("site-comparison-bars", "client.browser", "fat"),
      by("site-comparison-bars", "client.language", "fat"),
    ],
  },
  {
    id: "team-overview",
    version: 7,
    slots: [{ id: "team", accepts: ["team", "sites"] }],
    range: "30d",
    cards: [
      ...traffic,
      named("site-share", "viewsShare"),
      card("site-scoreboard"),
      named("site-trend", "siteViews"),
      ...depth,
      card("previous-period"),
      referrers,
      pages,
      countries,
    ],
  },
];

export interface DashboardPresetNames {
  /** Card preset names by id, and dashboard-specific titles by key. */
  readonly cards: Readonly<Record<string, string>>;
  readonly titles: Readonly<Record<string, string>>;
  readonly source?: (source: DataSource) => string;
  /** Chooses the id of each card; otherwise every one is new. */
  readonly cardId?: (preset: string) => string;
}

export type DashboardPresetSources = Readonly<
  Partial<Record<DashboardPresetSlot["id"], DataSource>>
>;

export interface DashboardPresetIssue extends CardPresetIssue {
  /** The slot to fill, or the position of the card that was refused. */
  readonly slot?: DashboardPresetSlot["id"];
  readonly card?: number;
}

export type DashboardPresetResult =
  | { readonly ok: true; readonly config: DashboardConfigV2 }
  | { readonly ok: false; readonly issues: readonly DashboardPresetIssue[] };

function checkSlots(
  { slots }: DashboardPreset,
  sources: DashboardPresetSources,
): DashboardPresetIssue[] {
  const issues = slots.flatMap(({ id, accepts }): DashboardPresetIssue[] => {
    const source = sources[id];
    if (!source) return [{ code: "required", slot: id }];
    return accepts.includes(source.type)
      ? []
      : [{ code: "unsupported_source", slot: id }];
  });
  const { primary, secondary } = sources;
  // Two halves of a comparison have to differ.
  if (
    slots.length > 1 &&
    primary &&
    JSON.stringify(primary) === JSON.stringify(secondary)
  )
    issues.push({ code: "invalid_value", slot: "secondary" });
  return issues;
}

/**
 * Builds the whole dashboard, or says what is in the way. A card that cannot
 * be built is reported rather than left out: a dashboard that is silently
 * missing a card looks finished and is not.
 */
export function instantiateDashboardPreset(
  preset: DashboardPreset,
  sources: DashboardPresetSources,
  names: DashboardPresetNames,
): DashboardPresetResult {
  const missing = checkSlots(preset, sources);
  if (missing.length) return { ok: false, issues: missing };
  const [first, second] = preset.slots.map(({ id }) => sources[id]);
  const issues: DashboardPresetIssue[] = [];
  const built = preset.cards.flatMap(
    (
      { preset: id, answers = {}, size, filterDsl, titleKey, fixedRange },
      index,
    ) => {
      const definition = getCardPreset(id);
      if (!definition) {
        issues.push({ code: "invalid_card", card: index, detail: id });
        return [];
      }
      const title = titleKey ? names.titles[titleKey] : undefined;
      const result = instantiateCardPreset(
        definition,
        { source: first, baseline: second, ...answers },
        {
          title: names.cards[id] ?? id,
          source: names.source,
          cardId: names.cardId?.(id),
        },
        size,
      );
      if (!result.ok) {
        issues.push(
          ...result.issues.map((issue) => ({ ...issue, card: index })),
        );
        return [];
      }
      const card = {
        ...result.card,
        title: title ?? result.card.title,
        queries: result.card.queries.map((query) => ({
          ...query,
          context: {
            ...query.context,
            ...(filterDsl
              ? { filterMode: "independent" as const, filterDsl }
              : {}),
            ...(fixedRange ? { range: { preset: fixedRange } } : {}),
          },
        })),
      };
      return [{ card, size: result.size }];
    },
  );
  if (issues.length) return { ok: false, issues };
  return {
    ok: true,
    config: dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {
        ...(preset.range ? { range: { preset: preset.range } } : {}),
        comparison: { mode: "previous" },
      },
      cards: built.map(({ card }) => card),
      layout: {
        baseColumns: BASE_LAYOUT_COLUMNS,
        items: built.map(({ card, size }) => ({ cardId: card.id, size })),
      },
    }),
  };
}
