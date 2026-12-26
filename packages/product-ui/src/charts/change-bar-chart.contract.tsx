import {
  type ComponentFixture,
  defineComponentContract,
} from "@insightflare/ui/contracts";

import { ChangeBarChart, type ChangeBarChartProps } from "./change-bar-chart";
import {
  fixtureDay,
  fixtureWave,
  formatFixtureCount,
} from "./chart-fixture-data";

/** 30 days, of which the last ones have a value of their own. */
function days(changed: readonly number[]): ChangeBarChartProps["points"] {
  return Array.from({ length: 30 }, (_, index) => {
    const value = changed[index - 30 + changed.length];
    return {
      timestampMs: fixtureDay(index),
      value: value ?? fixtureWave(index % 7, 1900, 260),
      changed: value !== undefined,
    };
  });
}

const baseProps = {
  expected: 2050,
  color: "var(--color-metric-positive)",
  label: "Visitors",
  expectedLabel: "Usual",
  locale: "en-US",
  timeZone: "UTC",
  formatValue: formatFixtureCount,
} as const satisfies Partial<ChangeBarChartProps>;

export const changeBarChartFixtures = [
  {
    id: "change-bar-chart.state.rise",
    title: "Rise",
    presentation: { kind: "scenario", scenario: "rise" },
    props: {
      ...baseProps,
      points: days([3900, 5330]),
      range: [fixtureDay(28), fixtureDay(29)],
    } satisfies ChangeBarChartProps,
  },
  {
    id: "change-bar-chart.state.no-data",
    title: "Days without data",
    presentation: { kind: "scenario", scenario: "no-data" },
    props: {
      ...baseProps,
      color: "var(--color-metric-negative)",
      points: days([0, 0, 0]),
      range: [fixtureDay(27), fixtureDay(29)],
    } satisfies ChangeBarChartProps,
  },
  {
    id: "change-bar-chart.state.hours",
    title: "Hours without a usual level",
    presentation: { kind: "scenario", scenario: "hours" },
    props: {
      color: "var(--color-metric-negative)",
      label: "Views",
      locale: "en-US",
      timeZone: "UTC",
      formatValue: formatFixtureCount,
      interval: "hour",
      points: Array.from({ length: 24 }, (_, index) => ({
        timestampMs: fixtureDay(0) + index * 3_600_000,
        value: index < 18 ? fixtureWave(index, 300, 60) : 0,
        changed: false,
      })),
      range: [fixtureDay(0) + 18 * 3_600_000, fixtureDay(0) + 23 * 3_600_000],
    } satisfies ChangeBarChartProps,
  },
  {
    id: "change-bar-chart.showcase",
    title: "Showcase",
    description: "A month of visitors that ends with a clear fall.",
    presentation: { kind: "scenario", scenario: "showcase" },
    props: {
      ...baseProps,
      color: "var(--color-metric-negative)",
      points: days([1050, 820, 760, 790]),
      range: [fixtureDay(26), fixtureDay(29)],
    } satisfies ChangeBarChartProps,
  },
] as const satisfies readonly ComponentFixture<ChangeBarChartProps>[];

export const changeBarChartContract =
  defineComponentContract<ChangeBarChartProps>({
    id: "change-bar-chart",
    title: "Change bar chart",
    category: "Product UI / Analytics",
    categoryId: "product-analytics",
    description:
      "Daily values as bars that set the days of a change apart from the usual level.",
    fixtures: changeBarChartFixtures,
    render: (props) => (
      <div className="h-28 w-full max-w-lg">
        <ChangeBarChart {...props} />
      </div>
    ),
  });
