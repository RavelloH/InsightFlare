import {
  type ComponentFixture,
  defineComponentContract,
} from "@insightflare/ui/contracts";

import { fixtureDay, fixtureWave } from "./chart-fixture-data";
import {
  RevenueTrendChart,
  type RevenueTrendChartProps,
} from "./revenue-trend-chart";

const points = (days: number, scale: number) =>
  Array.from({ length: days }, (_, day) => ({
    timestampMs: fixtureDay(day),
    grossMinor: String(Math.round(fixtureWave(day, 90_000, 24_000) * scale)),
    refundsMinor: String(
      day % 3 === 0 ? Math.round(fixtureWave(day, 14_000, 5_000) * scale) : 0,
    ),
  }));

const baseProps = {
  exponent: 2,
  formatAmount: (minor) =>
    new Intl.NumberFormat("en-US", { minimumFractionDigits: 2 }).format(
      Number(minor) / 100,
    ),
  labels: {
    gross: "Gross",
    refunds: "Refunds",
    net: "Net",
    cumulative: "Cumulative revenue",
    empty: "No orders in this period.",
    currentPeriod: "Current period",
    comparison: "Previous period",
  },
  locale: "en-US",
  interval: "day",
  timeZone: "UTC",
} as const satisfies Partial<RevenueTrendChartProps>;

export const revenueTrendChartFixtures = [
  {
    id: "revenue-trend-chart.state.ready",
    title: "Ready",
    presentation: { kind: "scenario", scenario: "ready" },
    props: {
      ...baseProps,
      data: points(14, 1),
    } satisfies RevenueTrendChartProps,
  },
  {
    id: "revenue-trend-chart.state.loading",
    title: "Loading",
    presentation: { kind: "scenario", scenario: "loading" },
    props: {
      ...baseProps,
      data: points(14, 1),
      loading: true,
    } satisfies RevenueTrendChartProps,
  },
  {
    id: "revenue-trend-chart.state.empty",
    title: "No orders",
    presentation: { kind: "scenario", scenario: "empty" },
    props: { ...baseProps, data: [] } satisfies RevenueTrendChartProps,
  },
  {
    id: "revenue-trend-chart.state.comparison",
    title: "With comparison",
    presentation: { kind: "scenario", scenario: "comparison" },
    props: {
      ...baseProps,
      data: points(14, 1),
      comparisonData: points(14, 0.85),
    } satisfies RevenueTrendChartProps,
  },
  {
    id: "revenue-trend-chart.showcase",
    title: "Showcase",
    description: "Thirty days of revenue compared with the previous period.",
    presentation: { kind: "scenario", scenario: "showcase" },
    props: {
      ...baseProps,
      data: points(30, 1),
      comparisonData: points(30, 0.85),
    } satisfies RevenueTrendChartProps,
  },
] as const satisfies readonly ComponentFixture<RevenueTrendChartProps>[];

export const revenueTrendChartContract =
  defineComponentContract<RevenueTrendChartProps>({
    id: "revenue-trend-chart",
    title: "Revenue trend chart",
    category: "Product UI / Analytics",
    categoryId: "product-analytics",
    description:
      "A props-only chart of purchases, refunds and net revenue in one currency.",
    fixtures: revenueTrendChartFixtures,
    render: (props) => (
      <div className="w-full">
        <RevenueTrendChart {...props} />
      </div>
    ),
  });
