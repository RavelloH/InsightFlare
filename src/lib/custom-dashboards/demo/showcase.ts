import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  DASHBOARD_PRESETS,
  type DashboardPreset,
  type DashboardPresetSources,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";
import type { Locale } from "@/lib/i18n/config";
import { localizedPresetNames } from "@/lib/i18n/generated/dashboard-presets";

export const DEMO_TEAM_ID = "demo-team-001";
const CORPORATE = "demo-site-001";
const STORE = "demo-site-002";
const NEWS = "demo-site-003";

const site = (siteId: string): DataSource => ({ type: "site", siteId });

// These particular goal, event and funnel keys exist only on the Demo site.
const CONVERSIONS: DashboardPreset = {
  id: "demo-conversions",
  version: 2,
  range: "30d",
  slots: [{ id: "primary", accepts: ["site"] }],
  cards: [
    {
      preset: "goal-rate",
      titleKey: "signupRate",
      answers: { goal: "demo-goal-signup" },
    },
    {
      preset: "goal-rate",
      titleKey: "purchaseRate",
      answers: { goal: "demo-goal-purchase" },
    },
    {
      preset: "goal-target",
      titleKey: "purchaseTarget",
      answers: { goal: "demo-goal-purchase", target: 0.3 },
    },
    {
      preset: "conversion-funnel",
      titleKey: "checkoutWindow",
      answers: { funnel: "demo-funnel-checkout" },
    },
    {
      preset: "event-trend",
      titleKey: "ctaClicks",
      answers: { event: "custom:cta_click" },
    },
    {
      preset: "event-trend",
      titleKey: "demoRequests",
      answers: { event: "custom:demo_request" },
    },
    { preset: "event-kpi", answers: { metric: "event.visitors" } },
    { preset: "event-participation" },
    { preset: "events-over-time" },
    { preset: "top-events" },
    { preset: "entry-exit-pages", answers: { dimension: "page.entry" } },
    {
      preset: "device-share",
      titleKey: "siteDevices",
      answers: { metric: "traffic.visitors" },
    },
    {
      preset: "channel-share",
      titleKey: "siteChannels",
      answers: { metric: "traffic.sessions" },
    },
  ],
};

function fromTemplate(
  locale: Locale,
  id: string,
  sources: DashboardPresetSources,
): DashboardConfigV2 {
  const template =
    id === CONVERSIONS.id
      ? CONVERSIONS
      : DASHBOARD_PRESETS.find((p) => p.id === id);
  if (!template) throw new Error("Missing demo preset " + id);
  let index = 0;
  const result = instantiateDashboardPreset(template, sources, {
    ...localizedPresetNames[locale],
    source: (source) =>
      source.type === "site"
        ? ({
            [STORE]: "E-Commerce Store",
            [CORPORATE]: "Corporate Website",
            [NEWS]: "News Portal",
          }[source.siteId] ?? source.siteId)
        : "XEOOS Team",
    cardId: (preset) => preset + "-" + ++index,
  });
  if (!result.ok)
    throw new Error(
      "Invalid demo preset " + id + " " + JSON.stringify(result.issues),
    );
  return result.config;
}

export interface DemoShowcaseDashboard {
  readonly id: string;
  readonly teamId: string | null;
  readonly visibility: "private" | "team";
  readonly name: string;
  readonly description: string;
  /** Another member owns it: the demo user may view, copy and delete only. */
  readonly sharedBy?: { readonly userId: string; readonly name: string };
  readonly config: DashboardConfigV2;
}

export function demoShowcaseDashboards(
  locale: Locale = "en",
): DemoShowcaseDashboard[] {
  const build = (id: string, sources: DashboardPresetSources) =>
    fromTemplate(locale, id, sources);
  const personal = (
    id: string,
    name: string,
    description: string,
    config: DashboardConfigV2,
  ): DemoShowcaseDashboard => ({
    id,
    teamId: null,
    visibility: "private",
    name,
    description,
    config,
  });
  return [
    personal(
      "00000000-0000-4000-8000-00000000d001",
      "Website overview",
      "Corporate Website at a glance",
      build("traffic-overview", { primary: site(CORPORATE) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d003",
      "Conversions",
      "Goals, funnels and the events behind them",
      build("demo-conversions", { primary: site(CORPORATE) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d004",
      "Store vs. corporate site",
      "Two sites side by side",
      build("site-comparison", {
        primary: site(STORE),
        secondary: site(CORPORATE),
      }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d005",
      "Web Vitals",
      "E-Commerce Store page experience",
      build("web-vitals", { primary: site(STORE) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d006",
      "Engagement",
      "",
      build("engagement", { primary: site(CORPORATE) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d007",
      "Newsroom content",
      "What News Portal readers open and leave from",
      build("content", { primary: site(NEWS) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d010",
      "Newsroom readers by place",
      "Where News Portal readers live and which languages they read in",
      build("geography", { primary: site(NEWS) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d011",
      "Store today",
      "E-Commerce Store visitors right now and what brought them today",
      build("today", { primary: site(STORE) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d012",
      "Traffic trends",
      "Three months of News Portal traffic and weekly patterns",
      build("trends", { primary: site(NEWS) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d013",
      "Event activity",
      "Store events, participation and traffic",
      build("events", { primary: site(STORE) }),
    ),
    {
      id: "00000000-0000-4000-8000-00000000d002",
      teamId: DEMO_TEAM_ID,
      visibility: "team",
      name: "Team overview",
      description: "Every team site combined",
      config: build("team-overview", {
        team: { type: "team", teamId: DEMO_TEAM_ID },
      }),
    },
    {
      id: "00000000-0000-4000-8000-00000000d008",
      teamId: DEMO_TEAM_ID,
      visibility: "team",
      name: "Store acquisition",
      description: "Where E-Commerce Store visitors come from",
      sharedBy: { userId: "demo-user-002", name: "Mia Chen" },
      config: build("acquisition", { primary: site(STORE) }),
    },
    {
      id: "00000000-0000-4000-8000-00000000d009",
      teamId: DEMO_TEAM_ID,
      visibility: "private",
      name: "Audience & devices",
      description: "",
      config: build("audience", { primary: site(CORPORATE) }),
    },
  ];
}
