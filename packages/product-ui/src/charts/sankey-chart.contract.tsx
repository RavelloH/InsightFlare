import { createElement } from "react";
import {
  type ComponentFixture,
  defineComponentContract,
} from "@insightflare/ui/contracts";

import { numberFormat } from "./chart-format";
import { categoryColorAt, OTHER_COLOR } from "./chart-palette";
import { SankeyChart } from "./sankey-chart";

export interface SankeyChartContractProps {
  locale: string;
  scenario?: "default" | "showcase" | "empty";
}

const ITEMS = ["Organic search", "Email", "Direct", "Referral"];
const COLUMNS = ["3rd last", "2nd last", "Last session", "Conversion"];

/** `[column, from, to, value]`; the last column only has the end. */
const FLOWS = [
  [0, 0, 1, 34],
  [0, 0, 2, 21],
  [0, 3, 2, 12],
  [0, 1, 1, 6],
  [1, 0, 2, 58],
  [1, 1, 2, 47],
  [1, 2, 2, 30],
  [1, 3, 0, 9],
  [2, 0, 0, 88],
  [2, 1, 0, 41],
  [2, 2, 0, 164],
  [2, 3, 0, 27],
] as const;

export const sankeyChartFixtures = [
  {
    id: "sankey-chart.default",
    title: "Sankey chart",
    props: { locale: "en-US" },
  },
  {
    id: "sankey-chart.showcase",
    title: "Showcase",
    description: "Four sources over three sessions before a conversion.",
    props: { locale: "en-US", scenario: "showcase" },
  },
  {
    id: "sankey-chart.empty",
    title: "Empty",
    props: { locale: "en-US", scenario: "empty" },
  },
] as const satisfies readonly ComponentFixture<SankeyChartContractProps>[];

export const sankeyChartContract =
  defineComponentContract<SankeyChartContractProps>({
    id: "sankey-chart",
    title: "Sankey chart",
    category: "Product UI / Analytics",
    categoryId: "product-analytics",
    fixtures: sankeyChartFixtures,
    render: ({ locale, scenario = "default" }) => {
      const first = scenario === "showcase" ? 0 : 1;
      const id = (column: number, item: number) =>
        column === 3 ? "end" : `${column}:${item}`;
      const flows =
        scenario === "empty" ? [] : FLOWS.filter(([column]) => column >= first);
      return createElement(
        "div",
        { className: "w-full" },
        createElement(SankeyChart, {
          nodes: [
            ...COLUMNS.slice(first, 3).flatMap((_, column) =>
              ITEMS.map((label, item) => ({
                id: id(column + first, item),
                column,
                label,
                color: categoryColorAt(item, ITEMS.length),
              })),
            ),
            {
              id: "end",
              column: 3 - first,
              label: "Conversion",
              color: OTHER_COLOR,
            },
          ],
          links: flows.map(([column, from, to, value]) => ({
            source: id(column, from),
            target: id(column + 1, to),
            value,
          })),
          columnLabels: COLUMNS.slice(first),
          ariaLabel: "Sources of the sessions before a conversion",
          valueLabel: "Conversions",
          formatValue: (value: number) => numberFormat(locale, value),
          emptyLabel: "No data for this period",
        }),
      );
    },
  });
