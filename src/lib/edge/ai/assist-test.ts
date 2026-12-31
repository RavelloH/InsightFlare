/** Made-up data for trying a model service before it takes over these tasks. */
import type { ChartExplainInput } from "@/lib/ai/chart-explanation";

import type { AssistAsk } from "./assist";
import { draftRule } from "./describe-rule";
import { writeFindings } from "./explain-chart";
import type { KnownNames } from "./known-names";

const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 0, 5);

const CHART: ChartExplainInput = {
  locale: "en",
  title: "Pages",
  dimension: "Path",
  timeZone: "UTC",
  period: { from: START, to: START + 7 * DAY_MS - 1 },
  comparison: { from: START - 7 * DAY_MS, to: START - 1 },
  filtered: false,
  metrics: [{ label: "Views", additive: true }],
  rows: [
    { label: "/docs", values: [{ value: 1200, previous: 800 }] },
    { label: "/pricing", values: [{ value: 450, previous: 600 }] },
    { label: "/blog", values: [{ value: 300, previous: 310 }] },
  ],
  truncated: false,
};

const SITES = [{ id: "test", name: "Example Shop", domain: "shop.example" }];
const NAMES: KnownNames = {
  page: ["/", "/pricing"],
  source: ["google.com"],
  country: ["US"],
  city: [],
  browser: ["Chrome"],
  os: ["Windows"],
  language: ["en-US"],
  campaign: [],
  utm_source: [],
  utm_medium: [],
  events: ["custom:signup"],
};
const SENTENCE =
  "Tell me when visitors of Example Shop drop by 30% compared with last week";

export const testChartExplanation = async (ask: AssistAsk): Promise<boolean> =>
  (await writeFindings(CHART, ask)).status === "ok";

export async function testRuleFilling(ask: AssistAsk): Promise<boolean> {
  const result = await draftRule(
    { locale: "en", sentence: SENTENCE },
    SITES,
    new Map([["test", NAMES]]),
    false,
    ask,
  );
  // An answer of the right form can still say that there is no such rule.
  return result.status === "ok" && result.rule.settings !== null;
}
