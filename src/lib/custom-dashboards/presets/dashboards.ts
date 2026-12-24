import {
  type DashboardRangePreset,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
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
  readonly answers?: CardPresetValues;
  readonly size?: CardSize;
  /** Read under this filter alone, and named for it. */
  readonly only?: { readonly filterDsl: string; readonly titleKey: string };
}

/**
 * A set of card presets that together answer one kind of question. Like a
 * card preset it is pure data used once: a created dashboard is an ordinary
 * configuration that later versions never touch.
 *
 * Cards are listed in reading order and sized to fill every row of the
 * six-column grid: a row of small figures, then bands of one large card
 * beside lists and trends. Four and two columns reflow the same order.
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
  only: { filterDsl: 'client.deviceType eq "mobile"', titleKey },
});

const FIGURES = figures(
  "traffic.visitors",
  "traffic.views",
  "traffic.sessions",
  "traffic.bounce-rate",
  "traffic.avg-duration",
  "traffic.views-per-session",
);
const SITE: DashboardPresetSlot = { id: "primary", accepts: ["site"] };

export const DASHBOARD_PRESETS: readonly DashboardPreset[] = [
  { id: "blank", version: 2, slots: [], cards: [] },
  {
    // Is the site healthy this week, and where is the traffic coming from?
    id: "traffic-overview",
    version: 6,
    slots: [SITE],
    range: "7d",
    cards: [
      ...FIGURES,
      card("views-and-visitors"),
      by("top-pages", "page.path", "bigCube"),
      by("top-sources", "source.domain"),
      by("top-places", "geo.country"),
      card("channel-share"),
      card("device-share", { metric: "traffic.visitors" }),
      by("top-technology", "client.browser", "fat"),
    ],
  },
  {
    // Which pages are read, for how long, and how people enter and leave.
    id: "content",
    version: 6,
    slots: [SITE],
    range: "30d",
    cards: [
      ...FIGURES,
      by("top-pages", "page.path", "bigCube"),
      by("entry-exit-pages", "page.entry"),
      by("entry-exit-pages", "page.exit"),
      card("read-time-range"),
      card("read-time-distribution"),
      card("page-trend"),
      card("typical-read-time"),
      by("top-pages", "page.title", "tall"),
      trend("traffic.avg-duration"),
      card("device-share"),
    ],
  },
  {
    // Which sources and campaigns bring visitors, and which of them stay.
    id: "acquisition",
    version: 6,
    slots: [SITE],
    range: "30d",
    cards: [
      ...FIGURES,
      card("source-trend"),
      by("top-sources", "source.domain"),
      by("top-sources", "source.link"),
      card("channel-share"),
      card("campaigns"),
      card("source-quality"),
      by("entry-exit-pages", "page.entry"),
      by("top-places", "geo.country"),
      trend("traffic.bounce-rate"),
      card("device-share", { metric: "traffic.visitors" }),
    ],
  },
  {
    // Who the visitors are, what they browse with and how far they go.
    id: "audience",
    version: 4,
    slots: [SITE],
    range: "30d",
    cards: [
      ...FIGURES,
      card("browsers-by-device"),
      by("top-technology", "client.osVersion"),
      by("top-technology", "client.screenSize"),
      card("device-share", { metric: "traffic.visitors" }),
      card("daily-traffic"),
      card("session-length-by-device"),
      by("top-technology", "client.language"),
      by("top-places", "geo.country"),
      card("visit-frequency"),
      card("session-depth"),
    ],
  },
  {
    // What visitors do on the site, and whether they come back.
    id: "engagement",
    version: 4,
    slots: [SITE],
    range: "30d",
    cards: [
      card("event-kpi", { metric: "event.count" }),
      card("event-kpi", { metric: "event.visitors" }),
      card("event-participation"),
      card("event-kpi", { metric: "event.sessions" }),
      ...figures("traffic.avg-duration", "traffic.views-per-session"),
      card("returning-visitors"),
      card("top-events"),
      by("entry-exit-pages", "page.exit"),
      card("events-over-time"),
      card("visit-frequency"),
      card("session-depth"),
      trend("traffic.avg-duration"),
      trend("traffic.bounce-rate"),
    ],
  },
  {
    // Do pages feel fast? p75 against the Core Web Vitals thresholds.
    id: "web-vitals",
    version: 4,
    slots: [SITE],
    range: "30d",
    cards: [
      ...["lcp", "inp", "cls", "fcp", "ttfb"].map((name) =>
        card("vital-gauge", { metric: "performance." + name }),
      ),
      mobile("vital-kpi", "performance.lcp", "mobileLcp"),
      card("vital-range", { metric: "performance.lcp" }),
      ...["inp", "cls", "fcp", "ttfb"].map((name) =>
        card("vital-trend", { metric: "performance." + name }),
      ),
      mobile("vital-trend", "performance.inp", "mobileInp"),
      mobile("vital-trend", "performance.cls", "mobileCls"),
      // How much of the traffic the mobile figures speak for.
      card("device-share", { metric: "traffic.visitors" }),
    ],
  },
  {
    // Two sites side by side on the same scale.
    id: "site-comparison",
    version: 5,
    slots: [SITE, { id: "secondary", accepts: ["site"] }],
    range: "30d",
    cards: [
      card("site-comparison", { metric: "traffic.visitors" }, "bigCube"),
      ...[
        "traffic.views",
        "traffic.bounce-rate",
        "traffic.avg-duration",
        "traffic.views-per-session",
      ].map((metric) => card("site-comparison", { metric })),
      ...[
        "client.deviceType",
        "source.channel",
        "geo.country",
        "client.browser",
        "client.osVersion",
        "client.language",
      ].map((dimension) => by("site-comparison-bars", dimension)),
    ],
  },
  {
    // A whole team, or some of its sites: how it does, and which site
    // carries it.
    id: "team-overview",
    version: 6,
    slots: [{ id: "team", accepts: ["team", "sites"] }],
    range: "30d",
    cards: [
      ...FIGURES,
      card("site-scoreboard"),
      card("site-trend"),
      card("site-share"),
      card("views-and-visitors", undefined, "fat"),
      by("top-sources", "source.domain", "fat"),
      by("top-pages", "page.path", "fat"),
      by("top-places", "geo.country", "fat"),
    ],
  },
  {
    // Which countries, regions and languages to serve and localize for.
    id: "geography",
    version: 2,
    slots: [SITE],
    range: "30d",
    cards: [
      ...FIGURES.slice(0, 4),
      by("top-places", "geo.continent", "fat"),
      card("world-map"),
      by("top-places", "geo.country"),
      by("top-places", "geo.region"),
      by("top-places", "geo.city"),
      by("top-technology", "client.language"),
      card("daily-traffic"),
      by("top-places", "geo.timezone", "fat"),
      by("top-places", "geo.organization", "fat"),
    ],
  },
  {
    // A launch or campaign day: who is here now and what brought them.
    id: "today",
    version: 4,
    slots: [SITE],
    range: "today",
    cards: [
      card("online-now"),
      ...FIGURES.slice(0, 5),
      card("daily-traffic", undefined, "bigCube"),
      by("top-pages", "page.path", "bigCube"),
      by("top-sources", "source.link"),
      card("top-events"),
      card("channel-share"),
      by("top-sources", "source.domain", "fat"),
      by("top-places", "geo.country", "fat"),
      card("events-over-time"),
      card("campaigns"),
      card("device-share", { metric: "traffic.visitors" }),
    ],
  },
];

export interface DashboardPresetNames {
  /** Card preset names by id, and the names of filtered cards by key. */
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

const filtered = (card: DashboardCardV2, filterDsl: string) => ({
  ...card,
  queries: card.queries.map((query) => ({
    ...query,
    context: {
      ...query.context,
      filterMode: "independent" as const,
      filterDsl,
    },
  })),
});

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
    ({ preset: id, answers = {}, size, only }, index) => {
      const definition = getCardPreset(id);
      if (!definition) {
        issues.push({ code: "invalid_card", card: index, detail: id });
        return [];
      }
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
      const card = only
        ? {
            ...filtered(result.card, only.filterDsl),
            title: names.titles[only.titleKey] ?? result.card.title,
          }
        : result.card;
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
