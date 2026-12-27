import type { DescribedRule } from "./rule-description";

/** Always the rule of the example sentence. The demo never calls a model. */
export function demoDescribedRule(): DescribedRule {
  return {
    settings: {
      type: "change",
      combinator: "all",
      conditions: [
        {
          metric: "visitors",
          eventKey: "",
          filterDsl: 'traffic.channel in ["organic_search"]',
          window: "last_24h",
          compare: "same_period_last_week",
          changeMode: "percent",
          operator: "<=",
          value: -30,
        },
      ],
    },
    siteId: null,
    unsupported: null,
    cautions: [],
    missing: [],
    unseen: [],
  };
}
