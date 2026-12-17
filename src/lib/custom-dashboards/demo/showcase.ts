import type {
  DashboardConfig,
  DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardTemplate,
  findTemplate,
  instantiateTemplate,
  type TemplateCard,
} from "@/lib/custom-dashboards/templates";

/**
 * The public demo seeds one dashboard per built-in template, used as is,
 * plus a conversion dashboard for the features templates cannot preset
 * (goals, funnels, fixed binding filters, text). Each fills four full rows
 * of the six-column grid, like the templates. Content stays in English like
 * the rest of the demo data.
 */
export const DEMO_TEAM_ID = "demo-team-001";
const CORPORATE = "demo-site-001";
const STORE = "demo-site-002";
const NEWS = "demo-site-003";

const site = (siteId: string): DataSource => ({ type: "site", siteId });

const TITLES: Readonly<Record<string, string>> = {
  viewsPerVisitor: "Views per visitor",
  mobileShare: "Mobile visitor share",
  eventParticipation: "Event participation",
  signupToPurchase: "Signup to purchase",
  mobileSignups: "Mobile signups",
  mobileLcp: "Mobile LCP (p75)",
  mobileInp: "Mobile INP (p75)",
  mobileCls: "Mobile CLS (p75)",
  note: "How to read this",
};

const goal = (
  definitionId: string,
  goalId: string,
  trend: "area" | "sparkline",
  extra: Partial<TemplateCard> = {},
): TemplateCard => ({
  visualization: "metric",
  size: "cube",
  options: { trend },
  slots: {
    value: {
      definitionId,
      shape: "scalar",
      semanticParams: { basis: "sessions" },
      sources: ["primary"],
      sourceParams: { goalId },
    },
  },
  ...extra,
});

const funnel = (funnelId: string): TemplateCard => ({
  visualization: "funnel",
  // Four steps need the large size to stay readable.
  size: "bigCube",
  slots: {
    steps: {
      definitionId: "funnel.steps",
      shape: "ordered-steps",
      sources: ["primary"],
      sourceParams: { funnelId },
    },
  },
});

const goalSeries = (
  definitionId: string,
  goalId: string,
  style: "area" | "line" | "bar",
  size: "fat" | "bigCube",
): TemplateCard => ({
  visualization: "time-series",
  size,
  options: { style },
  slots: {
    series: {
      definitionId,
      shape: "time-series",
      semanticParams: { basis: "sessions" },
      sources: ["primary"],
      sourceParams: { goalId },
    },
  },
});

const CONVERSIONS: DashboardTemplate = {
  id: "demo-conversions",
  version: 1,
  sourceSlots: ["primary"],
  defaultRange: "30d",
  cards: [
    goal("goal.conversion-rate", "demo-goal-signup", "area"),
    goal("goal.converted", "demo-goal-signup", "sparkline"),
    goal("goal.conversion-rate", "demo-goal-purchase", "area"),
    goal("goal.converted", "demo-goal-purchase", "sparkline"),
    {
      visualization: "metric",
      size: "cube",
      titleKey: "signupToPurchase",
      options: { trend: "off" },
      slots: {
        value: {
          definitionId: "calculated",
          shape: "scalar",
          sources: ["primary"],
          semanticParams: {
            operands: {
              A: {
                definitionId: "goal.converted",
                goalId: "demo-goal-purchase",
                semanticParams: { basis: "sessions" },
              },
              B: {
                definitionId: "goal.converted",
                goalId: "demo-goal-signup",
                semanticParams: { basis: "sessions" },
              },
            },
            formula: "A / B",
            format: { kind: "percent", decimals: 1 },
            polarity: "higher-better",
          },
        },
      },
    },
    // A fixed binding filter that ignores the dashboard filter.
    goal("goal.converted", "demo-goal-signup", "sparkline", {
      titleKey: "mobileSignups",
      slots: {
        value: {
          definitionId: "goal.converted",
          shape: "scalar",
          semanticParams: { basis: "sessions" },
          sources: ["primary"],
          sourceParams: { goalId: "demo-goal-signup" },
          context: {
            filterMode: "independent",
            filterDsl: 'client.deviceType eq "mobile"',
          },
        },
      },
    }),
    // The checkout funnel leads; the goal trends sit beside it.
    funnel("demo-funnel-checkout"),
    goalSeries("goal.conversion-rate", "demo-goal-signup", "area", "fat"),
    goalSeries("goal.conversion-rate", "demo-goal-purchase", "line", "fat"),
    goalSeries("goal.converted", "demo-goal-purchase", "bar", "fat"),
    {
      visualization: "time-series",
      size: "fat",
      options: { style: "bar" },
      slots: {
        series: {
          definitionId: "event.count",
          shape: "time-series",
          sources: ["primary"],
        },
      },
    },
    {
      visualization: "ranking",
      size: "fat",
      slots: {
        items: {
          definitionId: "event.count",
          shape: "category-series",
          semanticParams: { dimension: "event.name" },
          sources: ["primary"],
        },
      },
    },
    {
      visualization: "donut",
      size: "fat",
      slots: {
        distribution: {
          definitionId: "traffic.sessions",
          shape: "category-series",
          semanticParams: { dimension: "source.channel" },
          sources: ["primary"],
        },
      },
    },
    {
      visualization: "text",
      size: "fat",
      titleKey: "note",
      options: {
        text: "Conversion rates use sessions as the basis. Click any bar or row to filter the whole dashboard; the mobile signups card keeps its own fixed filter.",
      },
      slots: {},
    },
  ],
};

function fromTemplate(
  id: string,
  sources: Readonly<Record<string, DataSource>>,
  template: DashboardTemplate | undefined = findTemplate(id),
): DashboardConfig {
  const config = template
    ? instantiateTemplate(template, sources, TITLES)
    : null;
  if (!config) throw new Error(`demo template ${id} is incomplete`);
  return config;
}

export interface DemoShowcaseDashboard {
  readonly id: string;
  readonly teamId: string | null;
  readonly visibility: "private" | "team";
  readonly name: string;
  readonly description: string;
  /** Another member owns it: the demo user may view, copy and delete only. */
  readonly sharedBy?: { readonly userId: string; readonly name: string };
  readonly config: DashboardConfig;
}

export function demoShowcaseDashboards(): DemoShowcaseDashboard[] {
  const personal = (
    id: string,
    name: string,
    description: string,
    config: DashboardConfig,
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
      fromTemplate("traffic-overview", { primary: site(CORPORATE) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d003",
      "Conversions",
      "Goals, funnels and the events behind them",
      fromTemplate(
        "demo-conversions",
        { primary: site(CORPORATE) },
        CONVERSIONS,
      ),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d004",
      "Store vs. corporate site",
      "Two sites side by side",
      fromTemplate("site-comparison", {
        primary: site(STORE),
        secondary: site(CORPORATE),
      }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d005",
      "Web Vitals",
      "E-Commerce Store page experience",
      fromTemplate("web-vitals", { primary: site(STORE) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d006",
      "Engagement",
      "",
      fromTemplate("engagement", { primary: site(CORPORATE) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d007",
      "Newsroom content",
      "What News Portal readers open and leave from",
      fromTemplate("content", { primary: site(NEWS) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d010",
      "Newsroom readers by place",
      "Where News Portal readers live and which languages they read in",
      fromTemplate("geography", { primary: site(NEWS) }),
    ),
    personal(
      "00000000-0000-4000-8000-00000000d011",
      "Store today",
      "E-Commerce Store visitors right now and what brought them today",
      fromTemplate("today", { primary: site(STORE) }),
    ),
    {
      id: "00000000-0000-4000-8000-00000000d002",
      teamId: DEMO_TEAM_ID,
      visibility: "team",
      name: "Team overview",
      description: "Every team site combined",
      config: fromTemplate("team-overview", {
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
      config: fromTemplate("acquisition", { primary: site(STORE) }),
    },
    {
      id: "00000000-0000-4000-8000-00000000d009",
      teamId: DEMO_TEAM_ID,
      visibility: "private",
      name: "Audience & devices",
      description: "",
      config: fromTemplate("audience", { primary: site(CORPORATE) }),
    },
  ];
}
